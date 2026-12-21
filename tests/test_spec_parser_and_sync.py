from conftest import parse_json
from sdd_ui.spec_parser import parse_spec_items


def test_parser_ignores_prose_and_extracts_declarative_specs():
    md = """---
title: Architecture
---
# 設計書

このセクションでは背景を説明します。通常の段落は無視されるべきです。

- ただの補足箇条書きも無視されます
- もう一つの補足

| 列1 | 列2 |
|---|---|
| 説明表の行 | これも無視 |

### [SPEC-auth-01] JWT認証を採用する
<!-- ledger: origin=整理 parents=REQ-1,Q1 -->
アクセストークンの有効期限は15分とする。

### FR1: 検索機能
<!-- ledger: origin=整理 parents=REQ-1 -->
タスクグループ単位で検索する。

- [SPEC-rate-01] レート制限は60req/minとする <!-- ledger: origin=補完 parents=FR1 -->

```markdown
### [SPEC-fake] コードブロック内は無視
```
"""
    items = parse_spec_items(md)
    assert [i.id for i in items] == ["SPEC-auth-01", "FR1", "SPEC-rate-01"]
    assert items[0].origin == "整理"
    assert items[0].parents == ("REQ-1", "Q1")
    assert "15分" in items[0].body
    assert items[1].id == "FR1"
    assert items[2].origin == "補完"
    assert items[2].parents == ("FR1",)


def test_sync_detects_updates_and_removed_anchors_without_prose_noise(init_repo, run_ledger):
    doc = init_repo / "docs/design.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "# 設計書\n\n多数の説明段落。\n\nつなぎ文その2。\n\n"
        "### [SPEC-1] 初期仕様\n<!-- ledger: origin=整理 parents=REQ-1 -->\n内容A\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/design.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "要件", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Zero reports despite prose paragraphs!
    chk = parse_json(run_ledger(init_repo, "check", "--json"))
    assert chk["reports"] == []

    # Remove SPEC-1 from doc -> reported as removed spec
    doc.write_text("# 設計書\n\n説明だけになった。\n", encoding="utf-8")
    chk2 = parse_json(run_ledger(init_repo, "check", "--json"))
    assert any(r["kind"] == "文書から削除された仕様" and r["uid"] == "SPEC-1" for r in chk2["reports"])


def test_parser_extracts_nested_heading_spec_items():
    md = (
        "## [OPS-01] 親セクション\n<!-- ledger: origin=整理 parents=REQ-1 -->\n親の本文。\n\n"
        "### [OPS-02] 子セクション\n<!-- ledger: origin=整理 parents=OPS-01 -->\n子の本文。\n"
    )
    items = parse_spec_items(md)
    assert [i.id for i in items] == ["OPS-01", "OPS-02"]
    assert "子の本文" not in items[0].body
    assert "子の本文" in items[1].body

