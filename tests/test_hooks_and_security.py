import json

import yaml

from sdd_ui.hooks import run_hook


def test_hooks_install_only_post_tool_use_and_stop(init_repo, run_ledger):
    run_ledger(init_repo, "init", "--hooks")
    settings = json.loads((init_repo / ".claude/settings.json").read_text(encoding="utf-8"))
    assert "PostToolUse" in settings["hooks"]
    assert "Stop" in settings["hooks"]
    assert "UserPromptSubmit" not in settings["hooks"]


def test_post_tool_use_and_stop_hooks_report_invalidation(init_repo, run_ledger):
    doc = init_repo / "docs/spec.md"
    doc.parent.mkdir(parents=True)
    doc.write_text(
        "### [FR1] 要件A\n<!-- ledger: origin=整理 parents=REQ-1 -->\n本文A\n\n"
        "### [BR1] ルール1\n<!-- ledger: origin=整理 parents=FR1 -->\n本文1\n",
        encoding="utf-8",
    )
    run_ledger(init_repo, "doc", "add", "docs/spec.md")
    run_ledger(init_repo, "answer", "--origin", "一次回答", "--text", "初期", "--uid", "REQ-1")
    run_ledger(init_repo, "sync")

    # Edit FR1 and trigger post-tool-use hook
    doc.write_text(doc.read_text(encoding="utf-8").replace("本文A", "改定後A"), encoding="utf-8")
    out = run_hook("post-tool-use", json.dumps({"cwd": str(init_repo), "tool_input": {"file_path": str(doc)}}))
    payload = json.loads(out)
    assert "BR1" in payload["hookSpecificOutput"]["additionalContext"]

    # Stop hook summarizes invalidated count
    stop_out = json.loads(run_hook("stop", json.dumps({"cwd": str(init_repo)})))
    assert "BR1" in stop_out["systemMessage"]


def test_security_rejects_outside_repo_and_old_schema(init_repo, run_ledger):
    # Path traversal rejected
    bad = run_ledger(init_repo, "doc", "add", "../outside.md", check=False)
    assert bad.returncode == 1

    # Old schema v2 rejected cleanly
    cfg_path = init_repo / ".sdd-ui/config.yml"
    cfg = yaml.safe_load(cfg_path.read_text(encoding="utf-8"))
    cfg["schema"] = 2
    cfg_path.write_text(yaml.safe_dump(cfg), encoding="utf-8")
    old = run_ledger(init_repo, "check", check=False)
    assert old.returncode == 1
    assert "スキーマが古い" in old.stderr
