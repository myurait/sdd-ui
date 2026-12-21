import json
import re
import subprocess
from pathlib import Path

from sdd_ui import i18n
from sdd_ui.vocab import APPROVAL, OBSERVED, ORGANIZED, PRIMARY, SUPPLEMENT


def test_multilingual_action_and_origin_aliases():
    assert i18n.normalize_action("approve") == "承認"
    assert i18n.normalize_action("revalidate") == "再有効化"
    assert i18n.normalize_action("rebind") == "親付け替え"
    assert i18n.normalize_action("replace") == "差し替え"
    assert i18n.normalize_action("discard") == "破棄"

    assert i18n.normalize_action("批准") == "承認"
    assert i18n.normalize_action("重新生效") == "再有効化"
    assert i18n.normalize_action("重绑父节点") == "親付け替え"
    assert i18n.normalize_action("替换") == "差し替え"
    assert i18n.normalize_action("废弃") == "破棄"

    assert i18n.normalize_origin("primary") == PRIMARY
    assert i18n.normalize_origin("organized") == ORGANIZED
    assert i18n.normalize_origin("supplement") == SUPPLEMENT
    assert i18n.normalize_origin("approval") == APPROVAL
    assert i18n.normalize_origin("observed") == OBSERVED
    assert i18n.normalize_origin("原始回答") == PRIMARY
    assert i18n.normalize_origin("补充") == SUPPLEMENT
    assert i18n.normalize_origin("观测") == OBSERVED


def test_cli_accepts_en_and_zh_propose_actions(init_repo, run_ledger):
    run_ledger(init_repo, "answer", "--origin", "primary", "--text", "Root decision", "--uid", "REQ-1")
    run_ledger(init_repo, "register", "--origin", "supplement", "--text", "Draft child", "--uid", "SPEC-1")
    run_ledger(init_repo, "propose", "SPEC-1", "--action", "rebind", "--suggest-parent", "REQ-1", "--text", "Link to REQ-1")
    run_ledger(init_repo, "propose", "SPEC-1", "--action", "替换", "--suggested-text", "Revised child", "--text", "Updated wording")
    prop = json.loads((init_repo / ".sdd-ui/proposals/SPEC-1.json").read_text(encoding="utf-8"))
    assert prop["action"] == "差し替え"
    assert prop["suggested_text"] == "Revised child"


def test_canvas_ui_i18n_key_parity_en_ja_zh():
    html = (Path(__file__).resolve().parents[1] / "src/sdd_ui/ui_assets/canvas.html").read_text(encoding="utf-8")
    m = re.search(r"const I18N = (\{.*?\n\});", html, re.S)
    assert m, "I18N object not found in canvas.html"
    script = f"const I18N = {m.group(1)}; console.log(JSON.stringify({{en: Object.keys(I18N.en).sort(), ja: Object.keys(I18N.ja).sort(), zh: Object.keys(I18N.zh).sort()}}));"
    res = subprocess.run(["node", "-e", script], capture_output=True, text=True, check=True)
    keys = json.loads(res.stdout)
    assert keys["en"] == keys["ja"], f"EN/JA mismatch: {set(keys['en']) ^ set(keys['ja'])}"
    assert keys["en"] == keys["zh"], f"EN/ZH mismatch: {set(keys['en']) ^ set(keys['zh'])}"
    assert len(keys["en"]) >= 120


def test_canvas_ui_browser_language_autodetect():
    html = (Path(__file__).resolve().parents[1] / "src/sdd_ui/ui_assets/canvas.html").read_text(encoding="utf-8")
    m = re.search(r"const I18N = \{.*?\n\};.*?function detectInitialLang\(\) \{.*?\n\}", html, re.S)
    assert m, "detectInitialLang not found"
    snippet = m.group(0)
    harness = f"""
const cases = [
  {{ search: "", saved: null, langs: ["ja-JP", "en-US"], expect: "ja" }},
  {{ search: "", saved: null, langs: ["zh-CN", "en"], expect: "zh" }},
  {{ search: "", saved: null, langs: ["zh-TW"], expect: "zh" }},
  {{ search: "", saved: null, langs: ["en-US"], expect: "en" }},
  {{ search: "", saved: null, langs: ["fr-FR"], expect: "en" }},
  {{ search: "", saved: "zh", langs: ["ja-JP"], expect: "zh" }},
  {{ search: "?lang=en", saved: "ja", langs: ["zh-CN"], expect: "en" }},
];
for (const c of cases) {{
  const location = {{ search: c.search }};
  const localStorage = {{ getItem: () => c.saved }};
  const navigator = {{ languages: c.langs, language: c.langs[0] }};
  const got = (() => {{ {snippet}; return detectInitialLang(); }})();
  if (got !== c.expect) {{
    console.error("FAIL", c, "got", got);
    process.exit(1);
  }}
}}
console.log("OK", cases.length);
"""
    res = subprocess.run(["node", "-e", harness], capture_output=True, text=True, check=True)
    assert "OK 7" in res.stdout


def test_pages_demo_bundle_valid():
    demo_dir = Path(__file__).resolve().parents[1] / "demo"
    manifest = json.loads((demo_dir / "demo-data" / "projects.json").read_text(encoding="utf-8"))
    projects = manifest["projects"]
    assert manifest["default"] == "sdd-ui-aidlc"
    assert len(projects) == 5
    pids = {p["id"] for p in projects}
    assert pids == {
        "sdd-ui-aidlc",
        "aidlc-walkthrough",
        "aws-aidlc-sample",
        "aws-kiro-sample",
        "speckit-sample",
    }
    # Ensure demo/demo-data/ contains only projects.json and the exact declared bundles
    actual_jsons = {f.name for f in (demo_dir / "demo-data").glob("*.json")}
    expected_jsons = {"projects.json"} | {f"{pid}.json" for pid in pids}
    assert actual_jsons == expected_jsons
    for p in projects:
        data = json.loads((demo_dir / "demo-data" / f"{p['id']}.json").read_text(encoding="utf-8"))
        assert len(data["nodes"]) > 0
        if p["id"] == "aidlc-walkthrough":
            assert any(n.get("effective_status") == "invalidated" for n in data["nodes"])
            assert any(n.get("proposal") for n in data["nodes"])
    assert "window.SDD_UI_DEMO = true;" in (demo_dir / "index.html").read_text(encoding="utf-8")


def test_view_command_exports_single_file_html_and_escapes_script(init_repo, run_ledger):
    run_ledger(init_repo, "answer", "--origin", "primary", "--text", "Handles </script> safely & <tags>", "--uid", "REQ-1")
    out_custom = init_repo / "snapshot.html"
    run_ledger(init_repo, "view", "-o", str(out_custom))
    html = out_custom.read_text(encoding="utf-8")
    assert "window.SDD_UI_EMBEDDED = " in html
    assert "REQ-1" in html
    # Raw </script> inside node text must be escaped so the embedded JSON script tag cannot break
    m = re.search(r"<script>window\.SDD_UI_EMBEDDED = (.*?);</script>", html, re.S)
    assert m, "Embedded payload script tag not found or broken"
    assert "</script>" not in m.group(1)
    payload = json.loads(m.group(1))
    assert any(n["uid"] == "REQ-1" and "</script>" in n["text"] for n in payload["nodes"])

    # Default output writes into .sdd-ui/.view/index.html
    run_ledger(init_repo, "view")
    assert (init_repo / ".sdd-ui" / ".view" / "index.html").is_file()


def test_open_alias_removed(init_repo):
    res = subprocess.run(
        ["uv", "run", "sdd-ui", "open", "--no-open"],
        cwd=init_repo,
        capture_output=True,
        text=True,
    )
    assert res.returncode != 0

