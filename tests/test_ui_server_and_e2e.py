import json
import threading
from urllib.request import Request, urlopen

import pytest

from conftest import parse_json
from sdd_ui.errors import LedgerError
from sdd_ui.ui_server import make_server


def _http_json(url, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = Request(url, data=data, headers=headers, method=method)
    with urlopen(req, timeout=5) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def test_ui_server_rejects_non_localhost(init_repo):
    with pytest.raises(LedgerError):
        make_server(init_repo / ".sdd-ui", init_repo, host="0.0.0.0", port=0)


def test_ui_server_serves_three_prototypes_and_e2e_decisions(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [FR1] 検索はタスク単位\n<!-- ledger: origin=整理 parents=REQ-1 -->\n単一タスク。\n\n"
        "### [AC1] 500ms以内応答\n<!-- ledger: origin=整理 parents=FR1 -->\n500ms以内。\n\n"
        "### [SPEC-old] 旧連番キー\n<!-- ledger: origin=整理 parents=REQ-1 -->\n連番。\n\n"
        "### [SPEC-new] 新UUIDキー\n<!-- ledger: origin=整理 parents=REQ-1 -->\nULID。\n\n"
        "### [SPEC-url] URLにキーを使う\n<!-- ledger: origin=整理 parents=SPEC-old -->\nURLパス。\n\n"
        "- [SPEC-hyp] 夜間バッチは3時 <!-- ledger: origin=補完 -->\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "検索機能", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Trigger rollback: revise FR1 & discard SPEC-old with replacement SPEC-new
    doc.write_text(doc.read_text(encoding="utf-8").replace("単一タスク。", "タスクグループ単位。"), encoding="utf-8")
    run_ledger(init_repo, "sync")
    run_ledger(init_repo, "discard", "SPEC-old", "--replaced-by", "SPEC-new", "--reason", "ULIDへ変更")
    run_ledger(init_repo, "propose", "AC1", "--action", "再有効化", "--text", "そのまま成立")
    run_ledger(init_repo, "propose", "SPEC-url", "--action", "親付け替え", "--text", "SPEC-newへ付け替え", "--suggest-parent", "SPEC-new")

    server = make_server(init_repo / ".sdd-ui", init_repo, host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        # Verify default / serves Canvas Inspector UI
        for route, marker in (
            ("/", "sdd-ui"),
            ("/", "d-sticky-top"),
            ("/", "previewRibbon"),
            ("/", "gh-diff"),
        ):
            with urlopen(base + route, timeout=5) as resp:
                html = resp.read().decode("utf-8")
                assert resp.status == 200
                assert marker in html

        # Fetch live state including document content for Document Flow tab
        status, state = _http_json(base + "/api/state")
        assert status == 200
        assert state["gate_blocked"] is True
        assert state["documents"][0]["content"] and "FR1" in state["documents"][0]["content"]
        by_uid = {n["uid"]: n for n in state["nodes"]}
        assert by_uid["AC1"]["effective_status"] == "invalidated"
        assert by_uid["SPEC-url"]["effective_status"] == "invalidated"
        assert by_uid["SPEC-hyp"]["effective_status"] == "proposed"
        assert by_uid["AC1"]["proposal"]["action"] == "再有効化"

        # Commit batch decisions via Web UI API: revalidate AC1, rebind SPEC-url -> SPEC-new, approve SPEC-hyp
        status2, res = _http_json(
            base + "/api/actions",
            method="POST",
            body={
                "actions": [
                    {"uid": "AC1", "action": "revalidate", "reason": "UI確認済"},
                    {"uid": "SPEC-url", "action": "rebind", "parents": ["SPEC-new"], "reason": "後継へ付け替え"},
                    {"uid": "SPEC-hyp", "action": "approve", "reason": "3時でOK"},
                ]
            },
        )
        assert status2 == 200
        assert res["state"]["gate_blocked"] is False
        assert res["state"]["counts"]["invalidated"] == 0
        assert res["state"]["counts"]["proposed"] == 0
    finally:
        server.shutdown()
        server.server_close()

    # CLI strict gate now passes!
    gate_after = run_ledger(init_repo, "check", "--strict", "--json")
    assert gate_after.returncode == 0
    assert parse_json(gate_after)["gate_blocked"] is False


def test_human_override_of_ai_proposal_is_logged_and_surfaced_in_context(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [FR1] 検索単位\n<!-- ledger: origin=整理 parents=REQ-1 -->\n単一タスク。\n\n"
        "### [A5] 一覧表示\n<!-- ledger: origin=整理 parents=FR1 -->\nタスクごとに1件フラット表示。\n\n"
        "### [AC1] 応答性能\n<!-- ledger: origin=整理 parents=FR1 -->\n500ms以内。\n\n"
        "### [PLAN-2] 性能試験\n<!-- ledger: origin=整理 parents=AC1 -->\n500ms負荷試験。\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "検索機能", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Revise FR1 -> A5, AC1, PLAN-2 invalidated
    doc.write_text(doc.read_text(encoding="utf-8").replace("単一タスク。", "タスクグループ単位。"), encoding="utf-8")
    run_ledger(init_repo, "sync")
    # AI proposes: discard A5, revalidate AC1
    run_ledger(init_repo, "propose", "A5", "--action", "破棄", "--text", "単一タスク前提が崩壊")
    run_ledger(init_repo, "propose", "AC1", "--action", "再有効化", "--text", "性能目標はそのまま有効")

    server = make_server(init_repo / ".sdd-ui", init_repo, host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        # Human overrides BOTH: revalidates A5 (contrary to AI discard) and discards AC1 (contrary to AI revalidate)
        status, res = _http_json(
            base + "/api/actions",
            method="POST",
            body={
                "actions": [
                    {"uid": "A5", "action": "revalidate", "reason": "互換表示としてフラット一覧は残す"},
                    {"uid": "AC1", "action": "discard", "reason": "応答目標は別SLAで見直す"},
                ]
            },
        )
        assert status == 200
        by_applied = {a["uid"]: a for a in res["applied"]}
        assert by_applied["A5"]["override"] is True
        assert by_applied["A5"]["ai_recommended"] == "破棄"
        assert by_applied["AC1"]["override"] is True
        assert by_applied["AC1"]["ai_recommended"] == "再有効化"

        # Discarding AC1 leaves its child PLAN-2 invalidated (parent_discarded), keeping gate blocked
        assert res["state"]["gate_blocked"] is True
        by_node = {n["uid"]: n for n in res["state"]["nodes"]}
        assert by_node["PLAN-2"]["effective_status"] == "invalidated"
        assert any(r["cause"] == "parent_discarded" for r in by_node["PLAN-2"]["mark"]["reasons"])
        assert len(res["state"]["overrides"]) == 2
    finally:
        server.shutdown()
        server.server_close()

    # Verify ledger context JSON & Markdown both surface the human overrides for downstream AI
    ctx_json = parse_json(run_ledger(init_repo, "context", "--json"))
    ov_ids = {o["id"]: o for o in ctx_json["overrides"]}
    assert ov_ids["A5"]["ai_recommended"] == "破棄"
    assert ov_ids["A5"]["human_action"] == "revalidate"
    assert "互換表示" in ov_ids["A5"]["reason"]
    assert ov_ids["AC1"]["ai_recommended"] == "再有効化"
    assert ov_ids["AC1"]["human_action"] == "discard"

    ctx_md = run_ledger(init_repo, "context").stdout
    assert "## AI推奨と異なるユーザー確定判断" in ctx_md
    assert "**A5**" in ctx_md
    assert "互換表示" in ctx_md

