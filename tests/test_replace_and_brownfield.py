import json
import threading
from urllib.request import Request, urlopen

from conftest import parse_json
from sdd_ui.ui_server import make_server


def _http_json(url, method="GET", body=None):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if data is not None else {}
    req = Request(url, data=data, headers=headers, method=method)
    with urlopen(req, timeout=5) as resp:
        return resp.status, json.loads(resp.read().decode("utf-8"))


def test_replace_and_rebind_forces_child_verification_and_updates_markdown(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [FR1] 検索単位\n<!-- ledger: origin=整理 parents=REQ-1 -->\n単一タスク。\n\n"
        "### [BR1.1] ページネーション\n<!-- ledger: origin=整理 parents=FR1 -->\ntask_id昇順カーソル（既定20件・最大100件）。\n\n"
        "### [PLAN-01] 境界値テスト\n<!-- ledger: origin=整理 parents=BR1.1 -->\n20件/100件の境界値テスト。\n\n"
        "### [PLAN-03] task_id負荷テスト\n<!-- ledger: origin=整理 parents=BR1.1 -->\ntask_idインデックス性能テスト。\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "検索機能", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Revise FR1 -> BR1.1, PLAN-01, PLAN-03 invalidated
    doc.write_text(doc.read_text(encoding="utf-8").replace("単一タスク。", "タスクグループ単位。"), encoding="utf-8")
    run_ledger(init_repo, "sync")

    # AI saves per-node replace proposal with suggested_text & suggested_uid
    prop = run_ledger(
        init_repo,
        "propose",
        "BR1.1",
        "--action",
        "差し替え",
        "--text",
        "project_id基準のBR1.2へ差し替えを推奨",
        "--suggested-uid",
        "BR1.2",
        "--suggested-text",
        "project_id昇順カーソル（既定20件・最大100件）。",
    )
    assert prop.returncode == 0
    assert (init_repo / ".sdd-ui/proposals/BR1.1.json").is_file()

    # Execute replace via Web UI API
    server = make_server(init_repo / ".sdd-ui", init_repo, host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base = f"http://127.0.0.1:{port}"
    try:
        st, res = _http_json(
            base + "/api/actions",
            method="POST",
            body={
                "actions": [
                    {
                        "uid": "BR1.1",
                        "action": "replace",
                        "new_uid": "BR1.2",
                        "text": "project_id昇順カーソル（既定20件・最大100件）。",
                        "reason": "タスクグループ単位に合わせて差し替え",
                    }
                ]
            },
        )
        assert st == 200
        assert res["applied"][0]["created"] == ["BR1.2"]
        # Both children MUST remain invalidated as parent_discarded with replacement diff
        assert res["state"]["gate_blocked"] is True
        by_uid = {n["uid"]: n for n in res["state"]["nodes"]}
        assert by_uid["BR1.1"]["effective_status"] == "discarded"
        assert by_uid["BR1.1"]["discard"]["replaced_by"] == ["BR1.2"]
        assert by_uid["BR1.2"]["effective_status"] == "active"
        for child_uid in ("PLAN-01", "PLAN-03"):
            assert by_uid[child_uid]["effective_status"] == "invalidated"
            reason = by_uid[child_uid]["mark"]["reasons"][0]
            assert reason["cause"] == "parent_discarded"
            assert reason["replaced_by"] == ["BR1.2"]
            assert "project_id" in reason["replacement_texts"]["BR1.2"]

        # Verify universal non-invasion: origin Markdown is NEVER modified or polluted
        md_after = doc.read_text(encoding="utf-8")
        assert "status=discarded" not in md_after
        assert "### [BR1.2]" not in md_after

        # Now human explicitly verifies each child: rebind PLAN-01 -> BR1.2, discard PLAN-03
        st2, res2 = _http_json(
            base + "/api/actions",
            method="POST",
            body={
                "actions": [
                    {"uid": "PLAN-01", "action": "rebind", "parents": ["BR1.2"], "reason": "件数境界値はそのまま有効"},
                    {"uid": "PLAN-03", "action": "discard", "reason": "task_id前提のため破棄"},
                ]
            },
        )
        assert st2 == 200
        assert res2["state"]["gate_blocked"] is False
    finally:
        server.shutdown()
        server.server_close()

    # Subsequent sync must NOT resurrect discarded BR1.1 from Markdown
    sync_again = run_ledger(init_repo, "sync")
    assert sync_again.returncode == 0
    gate = run_ledger(init_repo, "check", "--strict", "--json")
    assert gate.returncode == 0
    assert parse_json(gate)["gate_blocked"] is False


def test_split_via_replace_supports_multiple_successors(init_repo, run_ledger):
    doc = init_repo / "docs/auth.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [BR-AUTH-01] 認証とIP制限\n<!-- ledger: origin=整理 parents=REQ-1 -->\nセッション30分かつ管理者IP制限。\n\n"
        "### [TEST-SESS] セッション試験\n<!-- ledger: origin=整理 parents=BR-AUTH-01 -->\n30分タイムアウト試験。\n\n"
        "### [TEST-IP] IP制限試験\n<!-- ledger: origin=整理 parents=BR-AUTH-01 -->\n許可IP以外の拒否試験。\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/auth.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "認証要件", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Split BR-AUTH-01 into BR-AUTH-10 and BR-AUTH-11
    split_res = run_ledger(
        init_repo,
        "replace",
        "BR-AUTH-01",
        "--new-uid",
        "BR-AUTH-10",
        "--text",
        "セッション有効期限は60分とする。",
        "--new-uid",
        "BR-AUTH-11",
        "--text",
        "管理画面は許可IPのみ接続可能とする。",
        "--reason",
        "責務分割",
    )
    assert split_res.returncode == 0
    payload = parse_json(split_res)
    assert payload["created"] == ["BR-AUTH-10", "BR-AUTH-11"]

    show_old = parse_json(run_ledger(init_repo, "show", "BR-AUTH-01", "--json"))
    assert show_old["replaced_by"] == ["BR-AUTH-10", "BR-AUTH-11"]

    # Rebind each child to its exact new parent
    run_ledger(init_repo, "rebind", "TEST-SESS", "--parent", "BR-AUTH-10")
    run_ledger(init_repo, "rebind", "TEST-IP", "--parent", "BR-AUTH-11")
    assert run_ledger(init_repo, "check", "--strict").returncode == 0


def test_observed_fact_origin_and_scoped_gate(init_repo, run_ledger):
    doc_a = init_repo / "docs/intent-a.md"
    doc_b = init_repo / "docs/intent-b.md"
    doc_a.parent.mkdir(parents=True)
    doc_a.write_text(
        "### [OBS-DB-01] 既存DBの主キー制約\n<!-- ledger: origin=観測 -->\nusers.id は legacy INT(11) である。\n\n"
        "### [SPEC-A1] Intent A の移行方針\n<!-- ledger: origin=整理 parents=OBS-DB-01 -->\nINT互換の中間カラムを使う。\n",
        encoding="utf-8",
    )
    doc_b.write_text(
        "### [OBS-API-01] 既存API上限\n<!-- ledger: origin=観測 -->\n外部APIは100req/minまで。\n\n"
        "### [SPEC-B1] Intent B のバッチ設計\n<!-- ledger: origin=整理 parents=OBS-API-01 -->\n毎分80件でスロットリングする。\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/intent-a.md")
    run_ledger(init_repo, "doc", "add", "docs/intent-b.md")
    run_ledger(init_repo, "sync")

    # Observed facts start active without parents -> gate clears
    assert run_ledger(init_repo, "check", "--strict").returncode == 0

    # Discovery during code inspection: OBS-DB-01 was actually BIGINT!
    doc_a.write_text(doc_a.read_text(encoding="utf-8").replace("legacy INT(11)", "BIGINT UNSIGNED"), encoding="utf-8")
    run_ledger(init_repo, "sync")

    # Global strict gate blocks, intent-a scope blocks, but intent-b scope stays clear!
    assert run_ledger(init_repo, "check", "--strict", check=False).returncode == 2
    assert run_ledger(init_repo, "check", "--strict", "--scope", "docs/intent-a.md", check=False).returncode == 2
    assert run_ledger(init_repo, "check", "--strict", "--scope", "docs/intent-b.md").returncode == 0
