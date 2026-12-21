from conftest import parse_json


def test_direct_and_transitive_invalidation_without_redundant_grandchild_reasons(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "# 仕様書\n\n"
        "ここは単なる背景説明です。ノードにはなりません。\n\n"
        "### [FR1] 検索の単位は単一のタスクとする\n"
        "<!-- ledger: origin=整理 parents=REQ-1 -->\n"
        "1件ずつ返す。\n\n"
        "### [BR1.1] ページネーション\n"
        "<!-- ledger: origin=整理 parents=FR1 -->\n"
        "タスクIDカーソルを使う。\n\n"
        "### [PLAN-1] インデックス追加\n"
        "<!-- ledger: origin=整理 parents=BR1.1 -->\n"
        "posts(task_id) を貼る。\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "検索を作る", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Initially clean
    assert parse_json(run_ledger(init_repo, "check", "--strict", "--json"))["marks"] == []

    # Revise FR1 in Markdown directly (even before sync, check detects it!)
    doc.write_text(doc.read_text(encoding="utf-8").replace("単一のタスクとする", "タスクグループとする"), encoding="utf-8")

    res = run_ledger(init_repo, "check", "--strict", "--json", check=False)
    assert res.returncode == 2
    chk = parse_json(res)
    marks = {m["uid"]: m for m in chk["marks"]}
    assert set(marks) == {"BR1.1", "PLAN-1"}
    # Direct child has reason + recorded/current text diff
    assert marks["BR1.1"]["direct"] is True
    assert len(marks["BR1.1"]["reasons"]) == 1
    assert marks["BR1.1"]["reasons"][0]["cause"] == "parent_revised"
    assert "単一のタスクとする" in marks["BR1.1"]["reasons"][0]["recorded_text"]
    assert "タスクグループとする" in marks["BR1.1"]["reasons"][0]["current_text"]
    # Grandchild is invalidated with empty reasons (owner requirement: self-evident)
    assert marks["PLAN-1"]["direct"] is False
    assert marks["PLAN-1"]["reasons"] == []

    # ledger context separates active vs forbidden invalidated specs
    ctx = parse_json(run_ledger(init_repo, "context", "--json"))
    assert ctx["gate_blocked"] is True
    assert {n["id"] for n in ctx["active"]} == {"REQ-1", "FR1"}
    assert {n["id"] for n in ctx["invalidated"]} == {"BR1.1", "PLAN-1"}
    ctx_md = run_ledger(init_repo, "context").stdout
    assert "参照禁止：失効済みノード" in ctx_md
    assert "BR1.1" in ctx_md

    # Revalidating only BR1.1 keeps PLAN-1 invalidated (with cause=parent_revalidated)
    run_ledger(init_repo, "sync")
    run_ledger(init_repo, "revalidate", "BR1.1", "--reason", "確認済")
    chk2 = parse_json(run_ledger(init_repo, "check", "--json"))
    assert len(chk2["marks"]) == 1
    assert chk2["marks"][0]["uid"] == "PLAN-1"
    assert chk2["marks"][0]["reasons"][0]["cause"] == "parent_revalidated"

    # Revalidate PLAN-1 -> gate clears
    run_ledger(init_repo, "revalidate", "PLAN-1")
    res_ok = run_ledger(init_repo, "check", "--strict", "--json")
    assert res_ok.returncode == 0
    assert parse_json(res_ok)["gate_blocked"] is False


def test_tree_show_docs_outputs(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [FR1] 要件1\n<!-- ledger: origin=整理 parents=REQ-1 -->\n本文1\n\n"
        "- [SPEC-2] 補完仮説 <!-- ledger: origin=補完 parents=FR1 -->\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "元発言", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    tree_out = run_ledger(init_repo, "tree", "REQ-1").stdout
    assert "FR1" in tree_out and "SPEC-2" in tree_out and "提案中" in tree_out

    show_out = run_ledger(init_repo, "show", "SPEC-2").stdout
    assert "提案中" in show_out and "FR1" in show_out

    docs_data = parse_json(run_ledger(init_repo, "docs", "--json"))
    assert docs_data["documents"][0]["active"] == 1
    assert docs_data["documents"][0]["proposed"] == 1
