import json
from pathlib import Path

import yaml

from conftest import parse_json


def test_init_creates_doorstop_free_v3_layout(tmp_path, run_ledger):
    repo = tmp_path / "fresh"
    repo.mkdir()
    run_ledger(repo, "init")
    store = repo / ".sdd-ui"
    assert (store / "config.yml").is_file()
    assert (store / "nodes").is_dir()
    assert (store / "log").is_dir()
    assert (store / "proposals").is_dir()
    # Doorstop artifacts must NOT exist
    assert not (store / "QA").exists()
    assert not (store / "ST").exists()
    cfg = yaml.safe_load((store / "config.yml").read_text(encoding="utf-8"))
    assert cfg["schema"] == 3
    assert ".sdd-ui/** linguist-generated=true" in (repo / ".gitattributes").read_text(encoding="utf-8")


def test_four_state_lifecycle_and_no_parents_approved(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text("# Spec\n", encoding="utf-8")
    run_ledger(init_repo, "doc", "add", "docs/spec.md")

    # 1. Primary answer starts active immediately (no parents_approved needed)
    req_uid = run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "検索はタスク単位とする").stdout.strip()
    # 2. Organized spec with parent starts active immediately
    fr_uid = run_ledger(
        init_repo, "register", "--doc", "docs/spec.md", "--origin", "整理",
        "--text", "FR1: 検索はタスク単位", "--parent", req_uid, "--uid", "FR1",
    ).stdout.strip()
    assert fr_uid == "FR1"

    # 3. Supplement starts proposed
    hyp_uid = run_ledger(
        init_repo, "register", "--doc", "docs/spec.md", "--origin", "補完",
        "--text", "レート制限は60req/minとする", "--parent", "FR1", "--uid", "SPEC-rate",
    ).stdout.strip()

    node_yaml = yaml.safe_load((init_repo / ".sdd-ui/nodes/FR1.yml").read_text(encoding="utf-8"))
    assert "parents_approved" not in node_yaml
    assert node_yaml["status"] == "active"

    hyp_yaml = yaml.safe_load((init_repo / ".sdd-ui/nodes/SPEC-rate.yml").read_text(encoding="utf-8"))
    assert hyp_yaml["status"] == "proposed"

    # Strict check blocks due to proposed node
    res = run_ledger(init_repo, "check", "--strict", "--json", check=False)
    assert res.returncode == 2
    assert parse_json(res)["gate_blocked"] is True

    # Approve proposed node -> becomes active, gate clears
    run_ledger(init_repo, "approve", hyp_uid, "--reason", "妥当なため採用")
    res2 = run_ledger(init_repo, "check", "--strict", "--json")
    assert res2.returncode == 0
    assert parse_json(res2)["gate_blocked"] is False


def test_rebind_replaces_discarded_parent_without_uid_cascade(init_repo, run_ledger):
    root = run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "主キー方針").stdout.strip()
    doc = init_repo / "docs/rules.md"
    doc.parent.mkdir(parents=True)
    doc.write_text("# Rules\n", encoding="utf-8")
    run_ledger(init_repo, "doc", "add", "docs/rules.md")

    old_p = run_ledger(init_repo, "register", "--doc", "docs/rules.md", "--origin", "整理", "--text", "連番キー", "--parent", root, "--uid", "SPEC-seq").stdout.strip()
    new_p = run_ledger(init_repo, "register", "--doc", "docs/rules.md", "--origin", "整理", "--text", "ULIDキー", "--parent", root, "--uid", "SPEC-uuid").stdout.strip()
    child = run_ledger(init_repo, "register", "--doc", "docs/rules.md", "--origin", "整理", "--text", "API URLに主キーを使う", "--parent", old_p, "--uid", "SPEC-url").stdout.strip()

    # Discard old parent -> child becomes invalidated with parent_discarded
    run_ledger(init_repo, "discard", old_p, "--replaced-by", new_p, "--reason", "ULIDへ移行")
    chk = parse_json(run_ledger(init_repo, "check", "--json"))
    assert len(chk["marks"]) == 1
    assert chk["marks"][0]["uid"] == child
    assert chk["marks"][0]["reasons"][0]["cause"] == "parent_discarded"

    # Revalidate fails because parent is discarded
    bad = run_ledger(init_repo, "revalidate", child, check=False)
    assert bad.returncode == 1

    # Rebind to new_p succeeds while keeping child UID intact!
    run_ledger(init_repo, "rebind", child, "--parent", new_p, "--reason", "ULIDでも成立")
    chk2 = parse_json(run_ledger(init_repo, "check", "--json"))
    assert chk2["marks"] == []

    # Cycle prevention on rebind
    grand = run_ledger(init_repo, "register", "--doc", "docs/rules.md", "--origin", "整理", "--text", "下位仕様", "--parent", child, "--uid", "SPEC-grand").stdout.strip()
    cyc = run_ledger(init_repo, "rebind", child, "--parent", grand, check=False)
    assert cyc.returncode == 1


def test_answer_replaces_discards_old_and_invalidates_children(init_repo, run_ledger):
    q = run_ledger(init_repo, "ask", "--text", "表示形式は？").stdout.strip()
    a1 = run_ledger(init_repo, "answer", "--origin", "承認", "--to", q, "--text", "A").stdout.strip()
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text("# Spec\n", encoding="utf-8")
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    br = run_ledger(init_repo, "register", "--doc", "docs/spec.md", "--origin", "整理", "--text", "Aに基づくルール", "--parent", a1, "--uid", "BR1").stdout.strip()

    # Question auto-promoted to active when answered
    q_data = yaml.safe_load((init_repo / f".sdd-ui/nodes/{q}.yml").read_text(encoding="utf-8"))
    assert q_data["status"] == "active"

    # Re-answer replaces a1
    a2 = run_ledger(init_repo, "answer", "--origin", "承認", "--to", q, "--text", "B", "--replaces", a1).stdout.strip()
    chk = parse_json(run_ledger(init_repo, "check", "--json"))
    assert [m["uid"] for m in chk["marks"]] == [br]
    assert chk["marks"][0]["reasons"][0]["cause"] == "parent_discarded"

    # Rebind BR1 to new answer a2
    run_ledger(init_repo, "rebind", br, "--parent", a2)
    assert parse_json(run_ledger(init_repo, "check", "--json"))["marks"] == []
