"""AI-DLC 2.12+ 互換性拡張の匿名回帰テスト。

- Markdown テーブル形式の仕様定義抽出と参照テーブルの非抽出
- Question <n> / Question Q-<n> / Question R-<n> / Q-<n> 記法の取り込み
- Question L1/L2（振り返り学び）および Question Plan Approval（承認ゲート）の除外
- review-iteration-*.md の仕様対象外除外
"""

from pathlib import Path

from sdd_ui import adopt, aidlc, records, spec_parser
from sdd_ui.init_store import init_store
from sdd_ui.provenance import Provenance
from sdd_ui.sync import sync_documents
from sdd_ui.vocab import KIND_ANSWER, KIND_SPEC, OBSERVED, ROLE_PREMISE, STATUS_ACTIVE, STATUS_DISCARDED


def test_spec_parser_extracts_definition_table_and_skips_reference_table():
    md = """# Requirements

### FR-1 エクスポート画面

| ID | 要件 | 合否の基準 |
|---|---|---|
| FR-1.1 | 期間指定に「日次」「月次」の切替ラジオを追加する。初期値は「月次」。 | 初期表示で「月次」が選択されている |
| FR-1.2 | 日次モードでは最大 31 日まで選択できる。 | 32 日指定時にエラー表示される |

## Non-Functional Requirements

| ID | 要件 | 合否の基準 |
|---|---|---|
| NFR-1 | 最大規模テナントの 31 日分を既存メモリ上限内で生成できる | タイムアウトせず完了する |

## Traceability

| 要件 | 担当ユニット |
|---|---|
| FR-1.1 | ui-unit |
| FR-1.2 | ui-unit |
"""
    items = spec_parser.parse_spec_items(md)
    ids = [item.id for item in items]
    # FR-1 は本文なし見出しラベルなので非ノード化され、定義テーブル行のみ抽出される
    assert ids == ["FR-1.1", "FR-1.2", "NFR-1"]
    fr11 = items[0]
    assert "日次" in fr11.title
    assert "**合否の基準**: 初期表示で「月次」が選択されている" in fr11.body


def test_parse_questions_supports_212_headings_and_skips_meta_questions():
    md = """# Requirements Questions

## Question 1
逐次処理とメモリ増強のどちらを採用しますか？

A. メモリ増強
B. 逐次処理

[Answer]: B

## Question 2（Q1 の補足）
エラー時の挙動はどうしますか？

A. 途中で中断して失敗通知
B. リトライする

[Answer]: A

## Question Q-3
ログに出力する項目は？

A. 集計単位を追加

[Answer]: A

### Question R-1
未確定文言を定数化して進めますか？

A. 定数化してマージ条件に置く

[Answer]: A

## Q-4 リリース前確認をゲートに含めるか

A. 含める

[Answer]: A

## Question L1
次回のために残す学びを選んでください。

A. 教訓 A
B. どれも残さない

[Answer]: A

## Question L2
ほかに足すことはありますか？

A. Nothing to add

[Answer]: A

### Question Plan Approval
計画どおり生成に進んでよいですか？

A. Approve Plan

[Answer]: A

## Consolidated Summary Confirmation
- Q1: B

A. Looks correct

[Answer]: A
"""
    qs = aidlc.parse_questions(md)
    tags = [q["tag"] for q in qs]
    assert tags == ["Q1", "Q2", "Q3", "R1", "Q4"]
    assert qs[0]["title"] == "逐次処理とメモリ増強のどちらを採用しますか？"
    assert qs[1]["title"] == "エラー時の挙動はどうしますか？ （Q1 の補足）"
    assert qs[3]["title"] == "未確定文言を定数化して進めますか？"
    assert qs[4]["title"] == "リリース前確認をゲートに含めるか"


def test_aidlc_sync_ignores_review_iteration_and_imports_212_artifacts(tmp_path: Path):
    intent = tmp_path / "aidlc" / "spaces" / "sample" / "intents" / "001-export"
    req_dir = intent / "inception" / "requirements-analysis"
    fd_dir = intent / "construction" / "worker" / "functional-design"
    req_dir.mkdir(parents=True)
    fd_dir.mkdir(parents=True)

    (req_dir / "requirements.md").write_text(
        "# Requirements\n\n"
        "### FR-1 ダウンロード機能\n\n"
        "| ID | 要件 | 合否の基準 |\n"
        "|---|---|---|\n"
        "| FR-1.1 | 日次モードで最大 31 日分を出力する（Q1）。 | 31 日分が出力される |\n",
        encoding="utf-8",
    )
    (req_dir / "requirements-analysis-questions.md").write_text(
        "# Questions\n\n"
        "## Question 1\n"
        "最大日数を 31 日に制限しますか？\n\n"
        "A. 31 日にする\n"
        "B. 制限しない\n\n"
        "[Answer]: A\n\n"
        "## Question L1\n"
        "残す学びは？\n\n"
        "A. なし\n\n"
        "[Answer]: A\n",
        encoding="utf-8",
    )
    (req_dir / "review-iteration-1.md").write_text(
        "# Review 1\n\n"
        "- [ids] S-1: 指摘番号のメモ\n"
        "- [refs] foo.py: 参照パス\n"
        "- [dates] 2026-02-30: 異常値サンプル\n",
        encoding="utf-8",
    )
    (fd_dir / "business-rules.md").write_text(
        "# Business Rules\n\n"
        "### BR-1 日次期間上限\n"
        "FR-1.1 に従い、開始日から終了日までが 31 日を超える場合はエラーを返す。\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    aidlc.import_record(prov, intent)
    sync_documents(prov)

    nodes = prov.nodes()
    # review-iteration-1.md の [ids]/[refs]/[dates] は混入しない
    assert "ids" not in nodes
    assert "refs" not in nodes
    assert "dates" not in nodes
    # 仕様定義テーブルから FR-1.1 が取り込まれ、Question 1 のみ Q&A ノード化される（L1 は除外）
    assert "FR-1.1" in nodes
    assert "BR-1" in nodes
    qa_nodes = [n for n in nodes.values() if n.kind == KIND_ANSWER]
    assert len(qa_nodes) == 1
    assert qa_nodes[0].status == STATUS_ACTIVE
    assert qa_nodes[0].anchor == "Q1"

    # adopt で BR-1 -> FR-1.1 の親推論が機能する
    res = adopt.adopt_unparented(prov)
    br_items = [item for item in res["proposed"] if item["uid"] == "BR-1"]
    assert br_items and "FR-1.1" in br_items[0]["suggested_parents"]


def test_adopt_infers_cross_stage_feedback_qa_reference(tmp_path: Path):
    intent = tmp_path / "aidlc" / "spaces" / "sample" / "intents" / "002-feedback"
    req_dir = intent / "inception" / "requirements-analysis"
    fd_dir = intent / "construction" / "ui" / "functional-design"
    req_dir.mkdir(parents=True)
    fd_dir.mkdir(parents=True)

    (req_dir / "requirements.md").write_text(
        "# Requirements\n\n"
        "| ID | 要件 | 合否の基準 |\n"
        "|---|---|---|\n"
        "| FR-1.2 | カレンダー入力は手入力も許可する（`construction/ui/functional-design/functional-design-questions.md` の Q-2 = A） | 手入力できる |\n",
        encoding="utf-8",
    )
    (fd_dir / "functional-design-questions.md").write_text(
        "# Functional Design Questions\n\n"
        "### Question Q-2\n"
        "日付欄はキーボード手入力も許可しますか？\n\n"
        "A. 許可する\n"
        "B. カレンダー選択のみ\n\n"
        "[Answer]: A\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    aidlc.import_record(prov, intent)
    sync_documents(prov)

    res = adopt.adopt_unparented(prov)
    fr_items = [item for item in res["proposed"] if item["uid"] == "FR-1.2"]
    assert fr_items
    qa_nodes = [n for n in prov.nodes().values() if n.kind == KIND_ANSWER and n.anchor == "Q2"]
    assert len(qa_nodes) == 1
    assert qa_nodes[0].id in fr_items[0]["suggested_parents"]


def test_discard_records_discarded_by_evidence_without_cycle(tmp_path: Path):
    """下流の観測ノード（FR-1 を親に持つ）を根拠にして上流 FR-1 を完全破棄しても循環エラーにならず記録できる。"""
    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    fr = prov.create_node(kind=KIND_SPEC, origin=OBSERVED, text="上位要件 FR-1", uid="FR-1", status=STATUS_ACTIVE)
    obs = prov.create_node(
        kind=KIND_SPEC,
        origin=OBSERVED,
        text="下流調査: 外部API制約により実現不可",
        uid="OBS-1",
        parents=[(fr.id, ROLE_PREMISE)],
        status=STATUS_ACTIVE,
    )
    records.discard(prov, [fr.id], reason="外部API制約により取り下げ", discarded_by=[obs.id])
    reloaded = prov.node(fr.id)
    assert reloaded.status == STATUS_DISCARDED
    assert reloaded.discarded_by == [obs.id]
    assert reloaded.replaced_by == []


