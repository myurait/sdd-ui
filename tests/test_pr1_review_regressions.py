import json
import threading
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from sdd_ui import records, ui_server
from sdd_ui.aidlc import import_record
from sdd_ui.errors import LedgerError
from sdd_ui.init_store import init_store
from sdd_ui.marks import run_check
from sdd_ui.provenance import Provenance
from sdd_ui.sync import sync_documents
from sdd_ui.vocab import ORGANIZED, PRIMARY, STATUS_ACTIVE, STATUS_DISCARDED, STATUS_PROPOSED


def _init_repo(tmp_path: Path):
    store = tmp_path / ".sdd-ui"
    init_store(store)
    return Provenance(store, tmp_path)


def test_replace_successor_body_survives_show_and_sync_without_modifying_markdown(tmp_path):
    """#1: 非侵襲 replace 後の後継ノード本文が、旧Markdown本文に巻き戻らず sync 後も維持されること。"""
    prov = _init_repo(tmp_path)
    doc = tmp_path / "docs" / "req.md"
    doc.parent.mkdir(parents=True)
    doc.write_text("# 要件\n\n### FR-1: 単一タスク単位で検索する。\n詳細説明。\n", encoding="utf-8")
    records.doc_add(prov, str(doc))
    sync_documents(prov)
    records.approve(prov, ["FR-1"])

    res = records.replace(
        prov,
        "FR-1",
        [{"text": "タスクグループ単位で検索する。", "parents": []}],
        reason="検索単位の変更",
    )
    assert res["created"] == ["FR-1@2"]
    assert res["markdown_written"] is False

    # body_of / sync / check が旧文書本文（単一タスク単位）へ巻き戻さないこと
    assert prov.body_of(prov.node("FR-1@2")) == "タスクグループ単位で検索する。"
    assert "単一タスク単位" in prov.body_of(prov.node("FR-1"))
    sync_documents(prov)
    assert prov.node("FR-1@2").text == "タスクグループ単位で検索する。"
    assert prov.body_of(prov.node("FR-1@2")) == "タスクグループ単位で検索する。"

    # 後から元文書がさらに新しい内容へ編集されたら正しく検知すること
    doc.write_text("# 要件\n\n### FR-1: ラベルと優先度の両方で検索する。\n詳細説明v3。\n", encoding="utf-8")
    prov._documents.clear()
    sync_documents(prov)
    assert "ラベルと優先度" in prov.node("FR-1@2").text


def test_unanswered_question_transitions_cleanly_when_answered_later(tmp_path):
    """#3: 未回答で取り込んだ質問へ後から回答が追記された際、旧質問ノードが未承認のまま残らないこと。"""
    prov = _init_repo(tmp_path)
    intent = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo"
    q_dir = intent / "inception" / "requirements-analysis"
    q_dir.mkdir(parents=True)
    q_file = q_dir / "requirements-analysis-questions.md"
    q_file.write_text("## Q1. 認証方式は？\n- A. JWT\n- B. Session\n\n[Answer]: ___\n", encoding="utf-8")

    import_record(prov, intent)
    assert run_check(prov).gate_blocked is True

    # 後から回答を追記して再同期
    q_file.write_text("## Q1. 認証方式は？\n- A. JWT\n- B. Session\n\n[Answer]: A — JWT\n", encoding="utf-8")
    import_record(prov, intent)
    check = run_check(prov)
    assert check.gate_blocked is False
    assert not any(n.status == STATUS_PROPOSED for n in prov.nodes().values())


def test_cli_mutations_clear_stale_proposals(tmp_path):
    """#4: CLI（コアメソッド）経由の承認・破棄・再有効化でも proposals/<UID>.json が自動削除されること。"""
    prov = _init_repo(tmp_path)
    uid = records.register(prov, None, "補完", "仮説仕様", uid="SPEC-P1")
    prov.save_proposal(uid, "承認", "承認推奨")
    assert (prov.proposals_dir / f"{uid}.json").is_file()

    records.approve(prov, [uid])
    assert not (prov.proposals_dir / f"{uid}.json").is_file()

    prov.save_proposal(uid, "破棄", "破棄推奨")
    records.discard(prov, [uid], reason="不要")
    assert not (prov.proposals_dir / f"{uid}.json").is_file()


def test_answer_validates_before_mutating_and_promotes_parents_first(tmp_path):
    """#6: answer() は事前検証を行ってから昇格し、複数 --to（子→親順）でも自己失効しないこと。"""
    prov = _init_repo(tmp_path)
    q_parent = records.ask(prov, "親質問")
    q_child = records.ask(prov, "子質問", premises=[q_parent])

    # 存在しない premise で失敗したとき、対象 q_parent が承認されてしまわないこと
    with pytest.raises(LedgerError):
        records.answer(prov, PRIMARY, "回答", to=[q_parent], premises=["NON-EXISTENT"])
    assert prov.node(q_parent).status == STATUS_PROPOSED

    # 子→親の逆順で --to 指定しても、親→子順で昇格し自己失効しないこと
    a_uid = records.answer(prov, PRIMARY, "両方承認して進める", to=[q_child, q_parent])
    assert prov.node(q_parent).status == STATUS_ACTIVE
    assert prov.node(q_child).status == STATUS_ACTIVE
    assert prov.node(a_uid).status == STATUS_ACTIVE
    assert run_check(prov).marks == []


def test_malformed_traceability_coverage_falls_back_without_crash(tmp_path):
    """#7: traceability.json の coverage が想定外の型でもクラッシュせず互換性フォールバック報告を出すこと。"""
    prov = _init_repo(tmp_path)
    intent = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo"
    req_dir = intent / "inception" / "requirements-analysis"
    req_dir.mkdir(parents=True)
    (req_dir / "traceability.json").write_text(
        json.dumps({"ids": [], "coverage": ["not-a-dict"]}),
        encoding="utf-8",
    )
    lines = import_record(prov, intent)
    assert any("互換性フォールバック" in ln for ln in lines)


def test_ui_post_rejects_cross_origin_csrf(tmp_path):
    """#8: 別オリジンからの POST /api/actions（CSRF）を 403 Forbidden で拒否すること。"""
    prov = _init_repo(tmp_path)
    server = ui_server.make_server(prov.store, tmp_path, port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/actions",
            data=json.dumps({"actions": []}).encode("utf-8"),
            headers={
                "Content-Type": "application/json",
                "Origin": "https://evil.example",
            },
            method="POST",
        )
        with pytest.raises(urllib.error.HTTPError) as exc:
            urllib.request.urlopen(req)
        assert exc.value.code == 403
    finally:
        server.shutdown()
        server.server_close()
