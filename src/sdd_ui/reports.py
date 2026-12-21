import json
import subprocess
from pathlib import Path

from sdd_ui import journal
from sdd_ui.aidlc_version import version_problem
from sdd_ui.spec_parser import find_untagged_sections, parse_spec_items
from sdd_ui.vocab import (
    APPROVAL,
    KIND_SPEC,
    ORGANIZED,
    ORIGINS,
    PRIMARY,
    ROLE_TARGET,
    STATUS_DISCARDED,
    STATUS_PROPOSED,
)

REPORT_PROPOSED = "未承認の提案"
REPORT_REMOVED = "文書から削除された仕様"
REPORT_NOT_SYNCED = "未同期の本文変更"
REPORT_ORIGINAL_CHANGED = "原文の変更"
REPORT_LINK = "リンク異常"
REPORT_NO_TARGET = "承認に対象がない"
REPORT_NO_PARENT = "整理に親がない"
REPORT_BAD_ORIGIN = "出所が不正"
REPORT_JOURNAL_CHANGED = "経緯ログの異常"
REPORT_AIDLC_VERSION = "AI-DLCバージョン範囲外"
REPORT_FORMAT_WARNING = "書式警告（ID未付与）"

SNIPPET_LIMIT = 48


def collect(prov):
    """整合性・未承認提案・同期状態の報告を収集する。ファイルは変更しない。"""
    nodes = prov.nodes()
    rows = journal.read_all(prov.store)
    found = []
    found += _shape_reports(nodes)
    found += _link_reports(prov, nodes)
    found += _proposed_reports(prov, nodes)
    found += _document_sync_reports(prov, nodes)
    found += _format_warning_reports(prov)
    found += _original_text_reports(nodes, rows)
    found += _journal_reports(prov.store)
    found += _aidlc_version_reports(prov)
    return found


def _report(kind, uid, detail):
    return {"kind": kind, "uid": uid, "detail": detail}


def _snippet(text):
    flat = " ".join(str(text).split())
    return flat if len(flat) <= SNIPPET_LIMIT else flat[:SNIPPET_LIMIT] + "…"


def _shape_reports(nodes):
    found = []
    for uid in sorted(nodes):
        node = nodes[uid]
        if node.status == STATUS_DISCARDED:
            continue
        if node.origin not in ORIGINS:
            if node.origin or not node.baseline:
                found.append(
                    _report(
                        REPORT_BAD_ORIGIN,
                        uid,
                        f"出所が一次回答・承認・整理・補完のいずれでもありません: 「{node.origin}」",
                    )
                )
        elif node.origin == APPROVAL:
            self_contained_qa = "【論点】" in (node.text or "")
            if not any(link.role == ROLE_TARGET for link in node.parents) and not node.baseline and not self_contained_qa:
                found.append(_report(REPORT_NO_TARGET, uid, "承認ノードに対象（role=対象）が指定されていません"))
        elif node.origin == ORGANIZED and not node.parents:
            found.append(_report(REPORT_NO_PARENT, uid, "整理ノードに親ノードが指定されていません"))
    return found


def _link_reports(prov, nodes):
    found = []
    for uid in sorted(nodes):
        node = nodes[uid]
        for link in node.parents:
            if link.id not in nodes:
                found.append(_report(REPORT_LINK, uid, f"親ノードが存在しません: {link.id}"))
            if not link.hash:
                found.append(_report(REPORT_LINK, uid, f"親リンクのハッシュが空です: {link.id}"))
        if node.path and not prov.inside_repo(node.path):
            found.append(_report(REPORT_LINK, uid, f"文書パスがリポジトリ外を指しています: {node.path}"))
    found += _cycle_reports(nodes)
    return found


def _cycle_reports(nodes):
    found = []
    for start in sorted(nodes):
        route = _route_back(nodes, start)
        if route:
            found.append(_report(REPORT_LINK, start, f"親リンクが循環しています: {' → '.join(route)}"))
    return found


def _route_back(nodes, start):
    came_from = {}
    queue = [start]
    while queue:
        uid = queue.pop(0)
        for link in nodes[uid].parents:
            if link.id == start:
                route = [uid]
                while route[-1] != start:
                    route.append(came_from[route[-1]])
                return [*reversed(route), start]
            if link.id in nodes and link.id not in came_from:
                came_from[link.id] = uid
                queue.append(link.id)
    return None


def proposed_nodes(prov):
    """ユーザー承認待ち（status == proposed）のノード一覧。"""
    nodes = prov.nodes()
    return [nodes[uid] for uid in sorted(nodes) if nodes[uid].status == STATUS_PROPOSED]


def _proposed_reports(prov, nodes):
    return [
        _report(REPORT_PROPOSED, node.id, _snippet(prov.body_of(node)))
        for node in proposed_nodes(prov)
    ]


def _document_sync_reports(prov, nodes):
    """登録済み文書内の仕様アンカーとノードの同期ズレ・削除を検知する。一般段落は無視する。"""
    found = []
    registered_paths = {entry["path"] for entry in prov.config()["documents"]}
    items_by_doc = {}
    for path in sorted(registered_paths):
        content = prov.document_text(path)
        if content is None:
            continue
        by_id = {}
        for item in parse_spec_items(content):
            by_id.setdefault(item.id, item)
        items_by_doc[path] = by_id

    for uid in sorted(nodes):
        node = nodes[uid]
        if node.kind != KIND_SPEC or node.status == STATUS_DISCARDED or not node.anchor or node.path not in items_by_doc:
            continue
        item = items_by_doc[node.path].get(node.anchor)
        if item is None:
            found.append(
                _report(
                    REPORT_REMOVED,
                    uid,
                    f"{node.path} から仕様アンカー {node.anchor} が削除されています（不要なら破棄してください）",
                )
            )
        elif item.body != node.text and not prov._is_stale_predecessor_text(node, item.body):
            found.append(
                _report(
                    REPORT_NOT_SYNCED,
                    uid,
                    f"{node.path}:{item.line} 文書の本文が変更されています（ledger sync で反映）",
                )
            )
    return found


def _format_warning_reports(prov):
    """管理対象文書内で永続ID・宣言タグが未付与の見出しセクションを1件ずつ報告する。

    - AI-DLC 管理下文書（aidlc/spaces/...）では全未付与セクションを1件ずつ報告する
    - 汎用 Markdown 文書では、宣言済み仕様が0件の文書のみ未付与セクションを報告する
    """
    found = []
    registered_paths = sorted({entry["path"] for entry in prov.config()["documents"]})
    for path in registered_paths:
        content = prov.document_text(path)
        if content is None:
            continue
        items = parse_spec_items(content)
        normalized = str(path or "").replace("\\", "/").lstrip("./")
        is_aidlc = (
            normalized.startswith("aidlc/spaces/")
            or "/aidlc/spaces/" in normalized
            or normalized.startswith(".aidlc-engine/")
        )
        if items and not is_aidlc:
            continue
        for sec in find_untagged_sections(content):
            hashes = "#" * sec.level
            detail = (
                f"{path}:{sec.line} [{hashes} {sec.heading}] "
                f"{sec.reason}（抜粋: {sec.preview}）"
            )
            found.append(
                {
                    "kind": REPORT_FORMAT_WARNING,
                    "uid": "",
                    "path": path,
                    "line": sec.line,
                    "heading": sec.heading,
                    "detail": detail,
                }
            )
    return found


def _original_text_reports(nodes, rows):
    created = {}
    for row in rows:
        if row.get("before") is None and row["uid"] not in created and row.get("after"):
            created[row["uid"]] = row["after"].get("text")
    found = []
    for uid in sorted(nodes):
        node = nodes[uid]
        if node.origin in (PRIMARY, APPROVAL) and uid in created and node.text.strip() != str(created[uid]).strip():
            found.append(
                _report(REPORT_ORIGINAL_CHANGED, uid, f"一次回答・承認の原文が作成時から変更されています: {_snippet(created[uid])}")
            )
    return found


def _journal_reports(store):
    found = []
    log_dir = Path(store) / journal.LOG_DIR
    for path in sorted(log_dir.glob("*.jsonl")) if log_dir.is_dir() else []:
        times = [row["ts"] for row in _rows_of(path)]
        if times != sorted(times):
            found.append(_report(REPORT_JOURNAL_CHANGED, "", f"{path.name} の時刻が昇順になっていません"))

    listed = _git(store, "ls-tree", "--name-only", "HEAD", f"{journal.LOG_DIR}/")
    for name in (listed or b"").decode("utf-8").split():
        file = Path(store) / name
        committed = _git(store, "show", f"HEAD:./{name}")
        if committed is None:
            continue
        if not file.is_file():
            found.append(_report(REPORT_JOURNAL_CHANGED, "", f"{file.name} がコミット済み履歴から消失しています"))
        elif not file.read_bytes().startswith(committed):
            found.append(_report(REPORT_JOURNAL_CHANGED, "", f"{file.name} のコミット済み行が書き換えられています"))
    return found


def _aidlc_version_reports(prov):
    problem = version_problem(prov.repo)
    return [_report(REPORT_AIDLC_VERSION, "", problem)] if problem else []


def _rows_of(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def _git(directory, *args):
    try:
        result = subprocess.run(["git", "-C", str(directory), *args], capture_output=True)
    except OSError:
        return None
    return result.stdout if result.returncode == 0 else None
