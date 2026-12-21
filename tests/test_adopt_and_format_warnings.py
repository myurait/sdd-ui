from pathlib import Path

from sdd_ui import adopt, records, reports, ui_server
from sdd_ui.aidlc import import_record, parse_questions
from sdd_ui.init_store import init_store
from sdd_ui.marks import run_check
from sdd_ui.provenance import Provenance
from sdd_ui.spec_parser import find_untagged_sections, parse_spec_items
from sdd_ui.sync import sync_documents
from sdd_ui.vocab import ORGANIZED, PRIMARY, STATUS_ACTIVE, STATUS_PROPOSED


def _init_repo(tmp_path: Path):
    store = tmp_path / ".sdd-ui"
    init_store(store)
    return Provenance(store, tmp_path)


def test_answer_to_proposed_question_does_not_self_invalidate(tmp_path):
    prov = _init_repo(tmp_path)
    q_uid = records.ask(prov, "認証方式はどれを採用しますか？\nA. JWT\nB. セッション")
    a_uid = records.answer(prov, PRIMARY, "A — JWT を採用する", to=[q_uid])

    assert prov.node(q_uid).status == STATUS_ACTIVE
    assert prov.node(a_uid).status == STATUS_ACTIVE
    check = run_check(prov)
    assert check.marks == []
    assert not check.gate_blocked


def test_parse_questions_supports_h2_and_h3_headings():
    md = (
        "# 確認質問\n\n"
        "## Q1. API の形式\n"
        "- A. REST\n"
        "- B. GraphQL\n\n"
        "[Answer]: A\n\n"
        "## 補足セクション\n\n"
        "### Q2. リトライ上限\n"
        "- A. 3回\n"
        "- B. 5回\n\n"
        "[Answer]: B — 上限は5回とする\n\n"
        "### 補足メモ\n"
        "ここは回答に含めない。\n"
    )
    qs = parse_questions(md)
    assert [q["number"] for q in qs] == [1, 2]
    assert qs[0]["answer"] == "A"
    assert qs[1]["answer"] == "B — 上限は5回とする"


def test_hyphenated_ids_adr_and_cross_file_overwrite_guard(tmp_path):
    prov = _init_repo(tmp_path)
    req = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo" / "inception" / "requirements-analysis" / "requirements.md"
    req.parent.mkdir(parents=True, exist_ok=True)
    req.write_text(
        "# 要件定義\n\n"
        "## 1. 意図\n"
        "概要説明。\n\n"
        "## 2. 機能要件\n\n"
        "### FR-1 通知配信\n\n"
        "- FR-1.1: 通知はキュー経由で非同期配信する。\n\n"
        "## 3. 非機能要件\n\n"
        "- NFR-1: 1,000 件を 5 分以内に完了する。\n",
        encoding="utf-8",
    )
    dec = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo" / "inception" / "application-design" / "decisions.md"
    dec.parent.mkdir(parents=True, exist_ok=True)
    dec.write_text(
        "# 設計判断\n\n"
        "## ADR-001: メッセージキューに非同期ブローカーを採用する\n"
        "FR-1.1 の非同期通知を実現するためメッセージキューを使う。\n",
        encoding="utf-8",
    )
    downstream = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo" / "inception" / "units-generation" / "story-map.md"
    downstream.parent.mkdir(parents=True, exist_ok=True)
    downstream.write_text(
        "# マップ\n\n"
        "### FR-1 通知配信の要約\n"
        "- FR-1.1（要約参照であり正本ではない）\n",
        encoding="utf-8",
    )

    items = parse_spec_items(req.read_text(encoding="utf-8"))
    # 本文を持たない見出しラベル（### FR-1 通知配信）は独立ノードにせず、FR-1.1 のグループタイトルへ引き継ぐ
    assert [it.id for it in items] == ["FR-1.1", "NFR-1"]
    assert items[0].title == "FR-1 通知配信"
    assert [it.id for it in parse_spec_items(dec.read_text(encoding="utf-8"))] == ["ADR-001"]
    # 全角括弧による参照箇条書き（- FR-1.1（...））は個別仕様として誤認しない
    assert [it.id for it in parse_spec_items(downstream.read_text(encoding="utf-8"))] == ["FR-1"]

    import_record(prov, tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo")
    sync_documents(prov)

    assert prov.node("FR-1.1").path.endswith("requirements.md")
    assert prov.node("FR-1.1").text == "通知はキュー経由で非同期配信する。"
    assert prov.node("ADR-001").path.endswith("decisions.md")


def test_format_warnings_report_each_untagged_section(tmp_path):
    prov = _init_repo(tmp_path)
    br = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo" / "construction" / "unit-a" / "functional-design" / "business-rules.md"
    br.parent.mkdir(parents=True, exist_ok=True)
    br.write_text(
        "# 業務ルール\n\n"
        "## 入力検証\n"
        "最大長は 200 文字とする。\n\n"
        "## リトライ規則\n"
        "### 最大回数\n"
        "指数バックオフで最大 3 回再試行する。\n",
        encoding="utf-8",
    )
    records.doc_add(prov, str(br))

    untagged = find_untagged_sections(br.read_text(encoding="utf-8"))
    assert [u.heading for u in untagged] == ["入力検証", "最大回数"]

    check = run_check(prov)
    fmt_reports = [r for r in check.reports if r["kind"] == reports.REPORT_FORMAT_WARNING]
    assert len(fmt_reports) == 2
    assert "入力検証" in fmt_reports[0]["detail"]
    assert "最大回数" in fmt_reports[1]["detail"]
    # 書式警告は advisory であり、それ単体ではゲートをブロックしない
    assert not check.gate_blocked


def test_adopt_infers_parents_as_proposals_and_ui_apply_converges_to_greenfield_state(tmp_path):
    prov = _init_repo(tmp_path)
    intent = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo"
    req_dir = intent / "inception" / "requirements-analysis"
    req_dir.mkdir(parents=True, exist_ok=True)
    (req_dir / "requirements-analysis-questions.md").write_text(
        "# 質問\n\n"
        "## Q1. 通知配信の非同期化方針は？\n"
        "- A. キュー経由で非同期配信する\n"
        "- B. 同期配信のままにする\n\n"
        "[Answer]: A — 通知配信はキュー経由で非同期配信する\n",
        encoding="utf-8",
    )
    (req_dir / "requirements.md").write_text(
        "# 要件定義\n\n"
        "### FR-1 通知配信\n"
        "通知配信はキュー経由で非同期配信する（Q1）。\n\n"
        "- FR-1.1: 失敗時は退避キューへ送る。\n",
        encoding="utf-8",
    )
    dec_dir = intent / "inception" / "application-design"
    dec_dir.mkdir(parents=True, exist_ok=True)
    (dec_dir / "decisions.md").write_text(
        "# 設計判断\n\n"
        "## ADR-001: 退避キューを標準構成にする\n"
        "FR-1.1 の退避要件を満たすため退避キューを用意する。\n",
        encoding="utf-8",
    )

    import_record(prov, intent)
    sync_documents(prov)

    # 回答済み Q&A は 1 ノード統合され、親なしの別 question カードは作られない
    qa_nodes = [n for n in prov.nodes().values() if n.kind in ("question", "answer")]
    assert len(qa_nodes) == 1
    assert qa_nodes[0].kind == "answer"
    assert "【論点】" in qa_nodes[0].text and "【決定・回答】" in qa_nodes[0].text

    # 途中導入直後は親未設定のため proposed
    assert prov.node("FR-1").status == STATUS_PROPOSED
    assert prov.node("FR-1.1").status == STATUS_PROPOSED
    assert prov.node("ADR-001").status == STATUS_PROPOSED

    # adopt は自動確定せず、提案のみ生成する
    res = adopt.adopt_unparented(prov)
    assert res["total_targets"] == 3
    assert res["proposed_count"] == 3
    assert prov.node("FR-1").status == STATUS_PROPOSED

    proposals = prov.load_proposals()
    assert proposals["FR-1.1"]["suggested_parents"] == ["FR-1"]
    assert proposals["ADR-001"]["suggested_parents"] == ["FR-1.1"]
    assert proposals["FR-1"]["suggested_parents"] == [qa_nodes[0].id]

    # UI から一括確定（親→子のトポロジカル順で適用）すると新規導入と同一状態に収束
    actions = [
        {"uid": uid, "action": "rebind", "parents": proposals[uid]["suggested_parents"], "reason": "adopt承認"}
        for uid in ("ADR-001", "FR-1.1", "FR-1")  # あえて逆順で渡してトポロジカルソートを検証
    ]
    ui_server.apply_ui_actions(prov, actions)

    for uid in ("FR-1", "FR-1.1", "ADR-001"):
        node = prov.node(uid)
        assert node.status == STATUS_ACTIVE
        assert node.origin == ORGANIZED
        assert len(node.parents) >= 1

    check = run_check(prov)
    assert check.marks == []
    assert not check.gate_blocked


def test_aidlc_rework_uses_generation_uid_without_touching_markdown_id(tmp_path):
    """要件→設計→論点Q&A→要件手戻り修正を、AI-DLC文書側の ID (FR-1.2) を変えずに
    sdd-ui 内部の世代ID (FR-1.2@2) で非巡回DAGとして記録できることを検証する。"""
    prov = _init_repo(tmp_path)
    intent = tmp_path / "aidlc" / "spaces" / "default" / "intents" / "demo"
    req_dir = intent / "inception" / "requirements-analysis"
    req_dir.mkdir(parents=True, exist_ok=True)
    req_file = req_dir / "requirements.md"
    req_file.write_text(
        "# 要件定義\n\n"
        "- FR-1.2: レポート集計は毎時バッチで実行する。\n",
        encoding="utf-8",
    )
    records.doc_add(prov, str(req_file))
    sync_documents(prov)

    # 初期承認
    records.approve(prov, ["FR-1.2"])
    # 下流設計 → 論点質問 → 手戻り回答
    adr_uid = records.register(prov, None, ORGANIZED, "ADR-001: 集計ジョブの実行方式", parents=["FR-1.2"], uid="ADR-001")
    q_uid = records.ask(prov, "バッチの間隔を見直して要件を改定すべきか？", premises=[adr_uid])
    a_uid = records.answer(prov, PRIMARY, "はい、15分間隔へ要件を改定する", to=[q_uid])

    # AI-DLC 文書は FR-1.2 のまま本文を書き換える（ID は一切変えない）
    req_file.write_text(
        "# 要件定義\n\n"
        "- FR-1.2: レポート集計は 15 分間隔のバッチで実行する。\n",
        encoding="utf-8",
    )

    # ledger replace で手戻り回答 a_uid を親に持つ次世代ノード（FR-1.2@2）を発行
    res = records.replace(
        prov,
        "FR-1.2",
        [{"text": "レポート集計は 15 分間隔のバッチで実行する。", "parents": [a_uid]}],
        reason="手戻り回答に基づく要件改定",
    )
    assert res["created"] == ["FR-1.2@2"]
    assert res["markdown_written"] is False
    assert res["markdown_skipped_reason"] == "aidlc_managed"
    # 文書側の ID は FR-1.2 のまま汚れていない
    assert "FR-1.2@2" not in req_file.read_text(encoding="utf-8")

    # 次世代ノードは anchor=FR-1.2 を継承し、循環なしで手戻り回答を親に持つ
    gen2 = prov.node("FR-1.2@2")
    assert gen2.status == STATUS_ACTIVE
    assert gen2.anchor == "FR-1.2"
    assert [l.id for l in gen2.parents] == [a_uid]

    # sync_documents を再実行しても FR-1.2@2 に紐づき、二重作成や誤検知が起きない
    sync_documents(prov)
    assert "FR-1.2@2" in prov.nodes()
    assert prov.node("FR-1.2").status == "discarded"
    check = run_check(prov)
    assert not any(r["kind"] == reports.REPORT_NOT_SYNCED for r in check.reports)
    assert not any(r["kind"] == reports.REPORT_LINK for r in check.reports)

