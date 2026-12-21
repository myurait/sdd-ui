import json
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from sdd_ui import context as ctx_mod
from sdd_ui import journal, records
from sdd_ui.errors import LedgerError
from sdd_ui.marks import effective_status, run_check
from sdd_ui.provenance import open_provenance
from sdd_ui.spec_parser import parse_spec_items
from sdd_ui.sync import sync_documents
from sdd_ui.views import _children_map
from sdd_ui.vocab import STATUS_DISCARDED

UI_ASSETS_DIR = Path(__file__).resolve().parent / "ui_assets"
UI_HTML_FILE = "canvas.html"


def build_ui_state(prov):
    """Web UI 3案すべてが共通で利用する状態 JSON ペイロードを構築する。"""
    nodes = prov.nodes()
    check = run_check(prov)
    marks_by_uid = {m["uid"]: m for m in check.marks}
    invalidated = set(marks_by_uid)
    children_map = _children_map(nodes)
    proposals = prov.load_proposals()
    rows = journal.read_all(prov.store)

    discards = {}
    journal_by_uid = {}
    for row in rows:
        uid = row.get("uid")
        if uid:
            journal_by_uid.setdefault(uid, []).append(
                {
                    "ts": row["ts"],
                    "op": row["op"],
                    "actor": row.get("actor", ""),
                    "reason": row.get("reason", ""),
                }
            )
            if row.get("op") == "discard":
                discards[uid] = row

    # 文書ごとの行番号・タイトルマップ
    doc_lines = {}
    doc_titles = {}
    for entry in prov.config()["documents"]:
        path = entry["path"]
        text = prov.document_text(path)
        if text is None:
            continue
        parsed_items = parse_spec_items(text)
        lines_map = {}
        titles_map = {}
        for item in parsed_items:
            lines_map.setdefault(item.id, item.line)
            titles_map.setdefault(item.id, item.title)
        doc_lines[path] = lines_map
        doc_titles[path] = titles_map

    def _split_title_body(node, full_text, parsed_title):
        raw = str(full_text or "").strip()
        if "【論点】" in raw and "【決定・回答】" in raw:
            before, after = raw.split("【決定・回答】", 1)
            q_lines = [ln.strip() for ln in before.splitlines() if ln.strip()]
            first_q = q_lines[0].replace("【論点】", "", 1).strip() if q_lines else node.id
            extra_q = "\n".join(q_lines[1:]).strip()
            ans_body = after.strip()
            body = f"{ans_body}\n\n---\n（問い・選択肢）\n{extra_q}" if extra_q else ans_body
            return first_q, body
        if parsed_title and parsed_title != raw:
            body = raw
            if body.startswith(parsed_title + "\n"):
                body = body[len(parsed_title) + 1 :].strip()
            return parsed_title, body or raw
        lines = raw.splitlines()
        if len(lines) >= 2:
            return lines[0].strip(), "\n".join(lines[1:]).strip()
        return (parsed_title or node.id), raw

    ui_nodes = []
    for uid in sorted(nodes):
        node = nodes[uid]
        eff = effective_status(node, invalidated)
        line_no = doc_lines.get(node.path, {}).get(node.anchor, 0)
        parsed_title = doc_titles.get(node.path, {}).get(node.anchor, "")
        full_text = prov.body_of(node)
        node_title, node_body = _split_title_body(node, full_text, parsed_title)
        parent_entries = []
        for link in node.parents:
            p = nodes.get(link.id)
            parent_entries.append(
                {
                    "uid": link.id,
                    "role": link.role,
                    "origin": p.origin if p else "",
                    "status": effective_status(p, invalidated) if p else "missing",
                    "text": prov.body_of(p) if p else "",
                    "replaced_by": list(p.replaced_by) if p else [],
                }
            )
        entry = {
            "uid": node.id,
            "kind": node.kind,
            "origin": node.origin,
            "status": node.status,
            "effective_status": eff,
            "title": node_title,
            "body": node_body,
            "text": full_text,
            "path": node.path,
            "anchor": node.anchor,
            "line": line_no,
            "verbatim_ref": node.verbatim_ref,
            "recorded_at": node.recorded_at,
            "parents": parent_entries,
            "children": sorted(children_map.get(node.id, ())),
            "mark": marks_by_uid.get(node.id),
            "proposal": proposals.get(node.id),
            "journal": journal_by_uid.get(node.id, [])[-10:],
        }
        if node.status == STATUS_DISCARDED:
            drow = discards.get(node.id, {})
            repls = list(node.replaced_by)
            entry["discard"] = {
                "reason": drow.get("reason", ""),
                "at": drow.get("ts", ""),
                "replaced_by": repls,
                "discarded_by": list(node.discarded_by),
                "replacements": [
                    {"uid": rid, "text": prov.body_of(nodes[rid])}
                    for rid in repls
                    if rid in nodes
                ],
                "replaced_text": prov.body_of(nodes[repls[0]]) if repls and repls[0] in nodes else "",
            }
        ui_nodes.append(entry)

    # ドキュメント一覧（文書フロー表示用）
    documents = []
    for doc_entry in prov.config()["documents"]:
        path = doc_entry["path"]
        doc_nodes = [n for n in ui_nodes if n["path"] == path]
        doc_nodes.sort(key=lambda item: (item["line"] or 10**9, item["uid"]))
        documents.append(
            {
                "path": path,
                "node_uids": [n["uid"] for n in doc_nodes],
                "content": prov.document_text(path) or "",
            }
        )

    ctx_data = ctx_mod.build_context(prov)
    return {
        "name": prov.repo.name,
        "gate_blocked": check.gate_blocked,
        "counts": ctx_data["counts"],
        "nodes": ui_nodes,
        "reports": check.reports,
        "documents": documents,
        "overrides": ctx_data["overrides"],
        "context_markdown": ctx_mod.format_context_markdown(ctx_data),
    }


_AI_ACTION_MAP = {
    "承認": "approve",
    "再有効化": "revalidate",
    "親付け替え": "rebind",
    "差し替え": "replace",
    "破棄": "discard",
}


def apply_ui_actions(prov, actions):
    """Web UI から送信された一連の確定操作（approve / revalidate / rebind / replace / discard）を順次適用する。"""
    if not isinstance(actions, list) or not actions:
        raise LedgerError("確定する操作が空です")

    proposals = prov.load_proposals()
    # 上位から安全に処理するため、種別ごとに適切な順序で実行
    approves = [a for a in actions if a.get("action") == "approve"]
    revalidates = [a for a in actions if a.get("action") == "revalidate"]
    replaces = [a for a in actions if a.get("action") == "replace"]
    rebinds = [a for a in actions if a.get("action") == "rebind"]
    discards = [a for a in actions if a.get("action") == "discard"]
    dismissals = [a for a in actions if a.get("action") == "dismiss_proposal"]

    applied = []

    if revalidates:
        uids = [a["uid"] for a in revalidates]
        reasons = {a["uid"]: a.get("reason", "") for a in revalidates}
        ordered = records.revalidate(
            prov,
            uids,
            reason="; ".join(filter(None, dict.fromkeys(reasons.values()))) or "Web UI で再有効化",
            ref="ledger-ui",
            actor="human",
        )
        applied.extend({"uid": uid, "action": "revalidate"} for uid in ordered)

    for item in replaces:
        uid = item["uid"]
        new_items = item.get("new_items")
        if not new_items:
            new_items = [
                {
                    "uid": item.get("new_uid") or None,
                    "text": item.get("text") or "",
                    "parents": item.get("parents") or [],
                }
            ]
        res = records.replace(
            prov,
            uid,
            new_items,
            reason=item.get("reason") or "Web UI で後継案へ差し替え",
            ref="ledger-ui",
            actor="human",
            write_markdown=item.get("write_markdown", True),
        )
        applied.append({"uid": uid, "action": "replace", "created": res["created"]})

    # 親を先に付け替え・有効化してから子を付け替える（一括 adopt 時の自己失効を防止）
    rebind_by_uid = {item["uid"]: item for item in rebinds}
    ordered_rebinds = []
    visited_rb = set()

    def _visit_rb(uid):
        if uid in visited_rb or uid not in rebind_by_uid:
            return
        visited_rb.add(uid)
        for pid in rebind_by_uid[uid].get("parents") or []:
            _visit_rb(pid)
        ordered_rebinds.append(rebind_by_uid[uid])

    for item in rebinds:
        _visit_rb(item["uid"])

    for item in ordered_rebinds:
        uid = item["uid"]
        new_parents = item.get("parents") or []
        records.rebind(
            prov,
            uid,
            new_parents,
            reason=item.get("reason") or "Web UI で親を付け替えて再有効化",
            ref="ledger-ui",
            actor="human",
        )
        applied.append({"uid": uid, "action": "rebind", "parents": new_parents})

    if approves:
        uids = [a["uid"] for a in approves]
        ordered = records.approve(
            prov,
            uids,
            reason=approves[0].get("reason") or "Web UI で承認",
            ref="ledger-ui",
            actor="human",
        )
        applied.extend({"uid": uid, "action": "approve"} for uid in ordered)

    for item in discards:
        uid = item["uid"]
        records.discard(
            prov,
            [uid],
            reason=item.get("reason") or "Web UI で破棄",
            ref="ledger-ui",
            replaced_by=item.get("replaced_by") or (),
            discarded_by=item.get("discarded_by") or (),
            actor="human",
        )
        applied.append({"uid": uid, "action": "discard"})

    for item in dismissals:
        uid = item["uid"]
        prov.node(uid)
        prov.clear_proposal(uid)
        journal.append(
            prov.store,
            "dismiss_proposal",
            uid,
            None,
            None,
            reason=item.get("reason") or "Web UI でAI提案を却下（現行維持）",
            ref="ledger-ui",
            actor="human",
        )
        applied.append({"uid": uid, "action": "dismiss_proposal"})

    # 解決済みのノードに残っていた AI 提案ファイルをクリーンアップする
    for item in applied:
        if item.get("uid"):
            prov.clear_proposal(item["uid"])

    # AI推奨と異なるユーザー判断（オーバーライド）があれば、後続AIへの引き継ぎ用に記録する
    action_by_uid = {a["uid"]: a for a in actions if a.get("uid")}
    for item in applied:
        uid = item["uid"]
        prop = proposals.get(uid)
        if not prop:
            continue
        expected = _AI_ACTION_MAP.get(prop.get("action", ""))
        if expected and expected != item["action"]:
            item["override"] = True
            item["ai_recommended"] = prop.get("action")
            journal.append(
                prov.store,
                "override",
                uid,
                {"ai_recommended": prop.get("action")},
                {"human_action": item["action"]},
                reason=action_by_uid.get(uid, {}).get("reason") or None,
                ref="ledger-ui",
                actor="human",
                ai_recommended=prop.get("action"),
            )

    return applied


def make_server(store, repo, host="127.0.0.1", port=8765, default_variant="a", extra_projects=()):
    """127.0.0.1 専用のローカル Web UI サーバーを生成する。複数リポジトリ切替に対応。"""
    if host not in ("127.0.0.1", "localhost"):
        raise LedgerError("セキュリティのため、ledger ui は 127.0.0.1（localhost）のみで起動できます")

    projects = {}
    ordered_projects = []

    def _register_project(st_path, rp_path):
        rp = Path(rp_path).resolve()
        st = Path(st_path).resolve()
        base = rp.name or "project"
        key = base
        idx = 2
        while key in projects:
            key = f"{base}-{idx}"
            idx += 1
        projects[key] = (st, rp)
        ordered_projects.append({"id": key, "name": rp.name, "path": str(rp)})

    _register_project(store, repo)
    for st_path, rp_path in extra_projects or ():
        _register_project(st_path, rp_path)
    default_project_id = ordered_projects[0]["id"]

    def _resolve_project(parsed_url):
        qs = parse_qs(parsed_url.query)
        pid = (qs.get("project") or [default_project_id])[0]
        if pid not in projects:
            raise LedgerError(f"指定されたプロジェクトが見つかりません: {pid}")
        return pid, projects[pid]

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format, *args):
            pass

        def _send_json(self, status, payload):
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _send_html(self, filename):
            path = UI_ASSETS_DIR / filename
            if not path.is_file():
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"UIファイルが見つかりません: {filename}"})
                return
            body = path.read_bytes()
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            parsed = urlparse(self.path)
            route = parsed.path.rstrip("/") or "/"
            if route == "/api/projects":
                self._send_json(HTTPStatus.OK, {"default": default_project_id, "projects": ordered_projects})
                return
            if route == "/api/state":
                try:
                    pid, (st, rp) = _resolve_project(parsed)
                    with open_provenance(st, rp) as prov:
                        payload = build_ui_state(prov)
                        payload["project_id"] = pid
                        self._send_json(HTTPStatus.OK, payload)
                except LedgerError as err:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
                return
            if route == "/":
                self._send_html(UI_HTML_FILE)
                return
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

        def _check_post_origin(self):
            """別オリジンページからの CSRF 承認リクエストを拒否する（Tailscale Serve 経由の同一ホストは許可）。"""
            origin = (self.headers.get("Origin") or "").strip()
            host_hdr = (self.headers.get("Host") or "").strip()
            if origin:
                origin_host = urlparse(origin).netloc
                if not origin_host or (host_hdr and origin_host != host_hdr):
                    self._send_json(
                        HTTPStatus.FORBIDDEN,
                        {"error": f"同一オリジン以外からの承認API呼び出しは拒否されました: {origin}"},
                    )
                    return False
            ctype = (self.headers.get("Content-Type") or "").split(";", 1)[0].strip().lower()
            if ctype and ctype != "application/json":
                self._send_json(
                    HTTPStatus.UNSUPPORTED_MEDIA_TYPE,
                    {"error": "Content-Type は application/json を指定してください"},
                )
                return False
            return True

        def do_POST(self):
            if not self._check_post_origin():
                return
            parsed = urlparse(self.path)
            route = parsed.path.rstrip("/")
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw = self.rfile.read(length).decode("utf-8") if length > 0 else "{}"
            try:
                payload = json.loads(raw) if raw.strip() else {}
            except json.JSONDecodeError as err:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": f"不正なJSONです: {err}"})
                return

            if route == "/api/actions":
                try:
                    pid, (st, rp) = _resolve_project(parsed)
                    with open_provenance(st, rp) as prov:
                        applied = apply_ui_actions(prov, payload.get("actions", []))
                        state = build_ui_state(prov)
                        state["project_id"] = pid
                    self._send_json(HTTPStatus.OK, {"applied": applied, "state": state})
                except LedgerError as err:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
                return

            if route == "/api/sync":
                try:
                    pid, (st, rp) = _resolve_project(parsed)
                    with open_provenance(st, rp) as prov:
                        lines = sync_documents(prov)
                        state = build_ui_state(prov)
                        state["project_id"] = pid
                    self._send_json(HTTPStatus.OK, {"synced": lines, "state": state})
                except LedgerError as err:
                    self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
                return

            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

    return ThreadingHTTPServer((host, port), Handler)


def export_static_html(store, repo, out_path=None, *, open_browser=False):
    """Export a self-contained single-file HTML view that works directly over file:// without a server."""
    store_path = Path(store).resolve()
    repo_path = Path(repo).resolve()
    with open_provenance(store_path, repo_path) as prov:
        state = build_ui_state(prov)

    target = Path(out_path).resolve() if out_path else (store_path / ".view" / "index.html")
    target.parent.mkdir(parents=True, exist_ok=True)

    raw_json = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
    safe_json = (
        raw_json.replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("&", "\\u0026")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )
    canvas_html = (UI_ASSETS_DIR / "canvas.html").read_text(encoding="utf-8")
    boot = f"<script>window.SDD_UI_EMBEDDED = {safe_json};</script>\n<script>"
    if "<script>" not in canvas_html:
        raise LedgerError("canvas.html のスクリプト挿入位置が見つかりません。")
    target.write_text(canvas_html.replace("<script>", boot, 1), encoding="utf-8")
    if open_browser:
        try:
            webbrowser.open(target.as_uri())
        except Exception:
            pass
    return target


def serve_ui(store, repo, *, host="127.0.0.1", port=8765, variant="a", open_browser=True, extra_projects=()):
    server = make_server(
        store,
        repo,
        host=host,
        port=port,
        default_variant=variant,
        extra_projects=extra_projects,
    )
    actual_port = server.server_address[1]
    url = f"http://{host}:{actual_port}/"
    print(f"sdd-ui started at: {url}")
    print("終了するには Ctrl+C を押してください。")
    if open_browser:
        try:
            webbrowser.open(url)
        except Exception:
            pass
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n終了しました。")
    finally:
        server.server_close()
