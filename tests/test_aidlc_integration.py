import json
from pathlib import Path

from conftest import parse_json


def test_aidlc_full_integration_traceability_br_intent_and_questions(init_repo, run_ledger):
    record = init_repo / "aidlc/spaces/main/intents/search"
    # 1. Intent Capture
    ic_dir = record / "ideation/intent-capture"
    ic_dir.mkdir(parents=True)
    (ic_dir / "intent-capture-questions.md").write_text(
        "## Q1. 対象ユーザーは誰ですか？\nA. 一般利用者\nB. 管理者のみ\n[Answer]: A\n",
        encoding="utf-8",
    )
    (ic_dir / "intent-statement.md").write_text(
        "# Intent\n\n"
        "- タスクをプロジェクト単位で検索する [desc]\n"
        "- 一般利用者が対象である [Q1]\n"
        "- 1日1万クエリを想定する [assumption]\n",
        encoding="utf-8",
    )

    # 2. Requirements Analysis + traceability.json
    req_dir = record / "inception/requirements-analysis"
    req_dir.mkdir(parents=True)
    (req_dir / "requirements.md").write_text(
        "# Requirements\n\n"
        "### FR1: 検索の単位はタスクグループとする\n"
        "グループ単位で結果を返す。\n\n"
        "### FR1.1: 2文字以上で検索できる\n"
        "最小文字数制約。\n",
        encoding="utf-8",
    )
    (req_dir / "traceability.json").write_text(
        json.dumps({
            "stage": "requirements-analysis",
            "ids": [
                {"id": "FR1", "kind": "functional"},
                {"id": "FR1.1", "kind": "functional", "of": "FR1"},
            ],
        }),
        encoding="utf-8",
    )

    # 3. Functional Design + traceability.json + rules.md (yaml source-of-truth)
    fd_dir = record / "construction/functional-design"
    fd_dir.mkdir(parents=True)
    (fd_dir / "rules.md").write_text(
        "# Rules\n\n"
        "```yaml source-of-truth\n"
        "rules:\n"
        "  - id: BR1.1\n"
        "    statement: グループID昇順カーソルでページネーションする\n"
        "    source: FR1\n"
        "```\n",
        encoding="utf-8",
    )
    (fd_dir / "traceability.json").write_text(
        json.dumps({
            "stage": "functional-design",
            "coverage": [{"id": "FR1", "status": "OK", "target": "BR1.1"}],
        }),
        encoding="utf-8",
    )

    # 4. Audit log
    audit_dir = record / "audit"
    audit_dir.mkdir(parents=True)
    (audit_dir / "host-clone.md").write_text(
        "**Timestamp**: 2026-12-05T10:00:00Z\n"
        "**Event**: QUESTION_ANSWERED\n"
        "**Stage**: intent-capture\n"
        "**Details**: Q1: A\n"
        "**Person Reply**: 一般利用者向けで進めます\n"
        "---\n",
        encoding="utf-8",
    )

    # Single command aidlc sync
    run_ledger(init_repo, "aidlc", "sync", "--record", str(record))

    # Verify FR1, FR1.1, BR1.1 exist directly under their permanent AI-DLC IDs (no duplicate ST-xxx!)
    nodes_dir = init_repo / ".sdd-ui/nodes"
    assert (nodes_dir / "FR1.yml").is_file()
    assert (nodes_dir / "FR1.1.yml").is_file()
    assert (nodes_dir / "BR1.1.yml").is_file()

    # Revising FR1 in requirements.md invalidates FR1.1 and BR1.1!
    req_md = req_dir / "requirements.md"
    req_md.write_text(req_md.read_text(encoding="utf-8").replace("タスクグループとする", "単一タスクとする"), encoding="utf-8")

    # aidlc check --mode gate blocks (exit code 2)
    gate_res = run_ledger(init_repo, "aidlc", "check", "--record", str(record), "--mode", "gate", "--json", check=False)
    assert gate_res.returncode == 2
    payload = parse_json(gate_res)
    assert payload["gate_blocked"] is True
    invalidated_uids = {m["uid"] for m in payload["marks"]}
    assert {"FR1.1", "BR1.1"} <= invalidated_uids

    # aidlc check --mode write returns exit code 0 (non-blocking)
    write_res = run_ledger(init_repo, "aidlc", "check", "--record", str(record), "--mode", "write", "--json")
    assert write_res.returncode == 0


def test_aidlc_plugin_structure_is_deduplicated_and_clean():
    plugin = Path(__file__).resolve().parents[1] / "aidlc-plugin/sdd-ui"
    manifest = json.loads((plugin / ".aidlc-plugin/plugin.json").read_text(encoding="utf-8"))
    assert manifest["version"] == "0.3.0"
    # Single unified sensor worker (no duplicate write/gate ts files)
    ts_files = list((plugin / "tools").glob("*.ts"))
    assert [f.name for f in ts_files] == ["aidlc-sensor-sdd-ui.ts"]
    # Gate sensor is blocking, write sensor is advisory
    assert "default_severity: advisory" in (plugin / "sensors/aidlc-sdd-ui-write.md").read_text(encoding="utf-8")
    assert "default_severity: blocking" in (plugin / "sensors/aidlc-sdd-ui-gate.md").read_text(encoding="utf-8")
    # Rules & contributions must NOT mention parents_approved or 親の指定の承認
    rules_text = (plugin / "memory/rules.md").read_text(encoding="utf-8")
    assert "parents_approved" not in rules_text
    assert "親の指定の承認" not in rules_text
    assert not (plugin / "contributions/operation").exists()


def test_aidlc_compatibility_fallback_and_writeback_boundary(init_repo, run_ledger):
    # 1. Malformed / unknown traceability.json must NOT crash aidlc check; it emits a fallback report
    record = init_repo / "aidlc/spaces/main/intents/compat-test"
    req_dir = record / "inception/requirements"
    req_dir.mkdir(parents=True)
    req_md = req_dir / "requirements.md"
    req_md.write_text("### FR1: 検索機能\n<!-- ledger: origin=観測 -->\n現行の検索要件。\n", encoding="utf-8")
    (req_dir / "traceability.json").write_text("{broken json", encoding="utf-8")

    stage_def = init_repo / ".claude/aidlc-common/stages/inception/requirements.md"
    stage_def.parent.mkdir(parents=True, exist_ok=True)
    stage_def.write_text("# requirements\n", encoding="utf-8")

    check_res = run_ledger(init_repo, "aidlc", "check", "--record", str(record), "--mode", "write", "--json")
    assert check_res.returncode == 0
    payload = parse_json(check_res)
    assert any("互換性フォールバック" in line for line in payload["import_reports"])

    # 2. Replacing a node under aidlc/spaces/... must NOT directly mutate AI-DLC managed Markdown
    before_md = req_md.read_text(encoding="utf-8")
    repl_res = run_ledger(
        init_repo,
        "replace",
        "FR1",
        "--new-uid",
        "FR1-v2",
        "--text",
        "新しい検索要件。",
        "--reason",
        "AI-DLC境界テスト",
    )
    assert repl_res.returncode == 0
    repl_json = parse_json(repl_res)
    assert repl_json["created"] == ["FR1-v2"]
    assert repl_json["markdown_written"] is False
    assert repl_json["markdown_skipped_reason"] == "aidlc_managed"
    assert req_md.read_text(encoding="utf-8") == before_md

