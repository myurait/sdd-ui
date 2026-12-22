import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import { normalizeAction, normalizeOrigin } from "../src/i18n.js";
import { APPROVAL, OBSERVED, ORGANIZED, PRIMARY, SUPPLEMENT } from "../src/vocab.js";
import { initTempRepo, REPO_ROOT, runCli, withTempDir } from "./helpers.js";

test("multilingual action and origin aliases (en / ja / zh)", () => {
  assert.equal(normalizeAction("approve"), "承認");
  assert.equal(normalizeAction("revalidate"), "再有効化");
  assert.equal(normalizeAction("rebind"), "親付け替え");
  assert.equal(normalizeAction("replace"), "差し替え");
  assert.equal(normalizeAction("discard"), "破棄");

  assert.equal(normalizeAction("批准"), "承認");
  assert.equal(normalizeAction("重新生效"), "再有効化");
  assert.equal(normalizeAction("重绑父节点"), "親付け替え");
  assert.equal(normalizeAction("替换"), "差し替え");
  assert.equal(normalizeAction("废弃"), "破棄");

  assert.equal(normalizeOrigin("primary"), PRIMARY);
  assert.equal(normalizeOrigin("organized"), ORGANIZED);
  assert.equal(normalizeOrigin("supplement"), SUPPLEMENT);
  assert.equal(normalizeOrigin("approval"), APPROVAL);
  assert.equal(normalizeOrigin("observed"), OBSERVED);
  assert.equal(normalizeOrigin("原始回答"), PRIMARY);
  assert.equal(normalizeOrigin("补充"), SUPPLEMENT);
  assert.equal(normalizeOrigin("观测"), OBSERVED);
});

test("CLI accepts EN and ZH propose actions and origins", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    runCli(dir, ["answer", "--origin", "primary", "--text", "Root decision", "--uid", "REQ-1"]);
    runCli(dir, ["register", "--origin", "supplement", "--text", "Draft child", "--uid", "SPEC-1"]);
    runCli(dir, [
      "propose",
      "SPEC-1",
      "--action",
      "rebind",
      "--suggest-parent",
      "REQ-1",
      "--text",
      "Link to REQ-1",
    ]);
    runCli(dir, [
      "propose",
      "SPEC-1",
      "--action",
      "替换",
      "--suggested-text",
      "Revised child",
      "--text",
      "Updated wording",
    ]);
    const prop = JSON.parse(
      readFileSync(path.join(dir, ".sdd-ui/proposals/SPEC-1.json"), "utf8"),
    ) as { action: string; suggested_text: string };
    assert.equal(prop.action, "差し替え");
    assert.equal(prop.suggested_text, "Revised child");
  });
});

test("canvas.html I18N key parity across EN / JA / ZH", () => {
  const html = readFileSync(path.join(REPO_ROOT, "src/ui_assets/canvas.html"), "utf8");
  const m = /const I18N = (\{[\s\S]*?\n\});/.exec(html);
  assert.ok(m, "I18N object not found in canvas.html");
  const i18n = vm.runInNewContext(`(${m[1]})`) as Record<string, Record<string, unknown>>;
  const enKeys = Object.keys(i18n.en).sort();
  const jaKeys = Object.keys(i18n.ja).sort();
  const zhKeys = Object.keys(i18n.zh).sort();
  assert.deepEqual(enKeys, jaKeys);
  assert.deepEqual(enKeys, zhKeys);
  assert.ok(enKeys.length >= 120);
});

test("canvas.html browser language autodetect", () => {
  const html = readFileSync(path.join(REPO_ROOT, "src/ui_assets/canvas.html"), "utf8");
  const m = /const I18N = \{[\s\S]*?\n\};[\s\S]*?function detectInitialLang\(\) \{[\s\S]*?\n\}/.exec(
    html,
  );
  assert.ok(m, "detectInitialLang not found in canvas.html");
  const snippet = m[0];

  const cases = [
    { search: "", saved: null, langs: ["ja-JP", "en-US"], expect: "ja" },
    { search: "", saved: null, langs: ["zh-CN", "en"], expect: "zh" },
    { search: "", saved: null, langs: ["zh-TW"], expect: "zh" },
    { search: "", saved: null, langs: ["en-US"], expect: "en" },
    { search: "", saved: null, langs: ["fr-FR"], expect: "en" },
    { search: "", saved: "zh", langs: ["ja-JP"], expect: "zh" },
    { search: "?lang=en", saved: "ja", langs: ["zh-CN"], expect: "en" },
  ];

  for (const c of cases) {
    const got = vm.runInNewContext(`(() => { ${snippet}; return detectInitialLang(); })()`, {
      location: { search: c.search },
      localStorage: { getItem: () => c.saved },
      navigator: { languages: c.langs, language: c.langs[0] },
      URLSearchParams,
    });
    assert.equal(got, c.expect);
  }
});

test("pages demo bundle is valid across all 5 projects", () => {
  const demoDir = path.join(REPO_ROOT, "demo");
  const manifest = JSON.parse(
    readFileSync(path.join(demoDir, "demo-data/projects.json"), "utf8"),
  ) as { default: string; projects: Array<{ id: string; name: string }> };
  assert.equal(manifest.default, "sdd-ui-aidlc");
  assert.equal(manifest.projects.length, 5);
  const pids = new Set(manifest.projects.map((p) => p.id));
  assert.deepEqual(
    pids,
    new Set([
      "sdd-ui-aidlc",
      "aidlc-walkthrough",
      "aws-aidlc-sample",
      "aws-kiro-sample",
      "speckit-sample",
    ]),
  );
  const actualJsons = new Set(
    readdirSync(path.join(demoDir, "demo-data")).filter((f) => f.endsWith(".json")),
  );
  const expectedJsons = new Set(["projects.json", ...Array.from(pids, (pid) => `${pid}.json`)]);
  assert.deepEqual(actualJsons, expectedJsons);

  const canvasHtml = readFileSync(path.join(REPO_ROOT, "src/ui_assets/canvas.html"), "utf8");
  const stageBlock = /const AIDLC_STAGES = \[[\s\S]*?function stageInfo\(path\) \{[\s\S]*?\n\}/.exec(
    canvasHtml,
  )?.[0];
  const layoutFn = /function layout\(nodes\) \{[\s\S]*?\n\}\n\nfunction applyTransform/
    .exec(canvasHtml)?.[0]
    .replace(/\n\nfunction applyTransform$/, "");
  assert.ok(stageBlock && layoutFn, "layout functions not found in canvas.html");

  for (const p of manifest.projects) {
    const data = JSON.parse(
      readFileSync(path.join(demoDir, `demo-data/${p.id}.json`), "utf8"),
    ) as {
      nodes: Array<{ uid: string; effective_status?: string; proposal?: unknown }>;
    };
    assert.ok(data.nodes.length > 0);
    if (p.id === "aidlc-walkthrough") {
      assert.ok(data.nodes.some((n) => n.effective_status === "invalidated"));
      assert.ok(data.nodes.some((n) => Boolean(n.proposal)));
    }
    for (const mode of ["stage", "dag"]) {
      const sandbox: Record<string, unknown> = {
        U: Object.fromEntries(data.nodes.map((n) => [n.uid, n])),
        pos: {},
        graphSize: {},
        stageColsMeta: [],
        stageBoxesMeta: [],
        activeLayoutMode: () => mode,
        t: (k: string) => k,
        nodes: data.nodes,
      };
      vm.runInNewContext(`${stageBlock}\n${layoutFn}\nlayout(nodes);`, sandbox);
      const pos = sandbox.pos as Record<string, { x: number; y: number }>;
      const graphSize = sandbox.graphSize as { NW: number; NH: number };
      const entries = Object.entries(pos);
      assert.equal(entries.length, data.nodes.length);
      for (let i = 0; i < entries.length; i++) {
        const [, a] = entries[i];
        for (let j = i + 1; j < entries.length; j++) {
          const [, b] = entries[j];
          const overlap =
            a.x < b.x + graphSize.NW &&
            b.x < a.x + graphSize.NW &&
            a.y < b.y + graphSize.NH &&
            b.y < a.y + graphSize.NH;
          assert.equal(overlap, false, `Card overlap detected in ${p.id} (${mode})`);
        }
      }
    }
  }
  assert.ok(
    readFileSync(path.join(demoDir, "index.html"), "utf8").includes("window.SDD_UI_DEMO = true;"),
  );
});

test("view command exports single-file HTML and safely escapes </script>", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    runCli(dir, [
      "answer",
      "--origin",
      "primary",
      "--text",
      "Handles </script> safely & <tags>",
      "--uid",
      "REQ-1",
    ]);
    const outCustom = path.join(dir, "snapshot.html");
    runCli(dir, ["view", "--no-open", "-o", outCustom]);
    const html = readFileSync(outCustom, "utf8");
    assert.ok(html.includes("window.SDD_UI_EMBEDDED = "));
    assert.ok(html.includes("REQ-1"));

    const m = /<script>window\.SDD_UI_EMBEDDED = ([\s\S]*?);<\/script>/.exec(html);
    assert.ok(m, "Embedded payload script tag not found or broken");
    assert.ok(!m[1].includes("</script>"));
    const payload = JSON.parse(m[1]) as { nodes: Array<{ uid: string; text: string }> };
    assert.ok(payload.nodes.some((n) => n.uid === "REQ-1" && n.text.includes("</script>")));

    runCli(dir, ["view", "--no-open"]);
    assert.ok(statSync(path.join(dir, ".sdd-ui/.view/index.html")).isFile());
  });
});

test("removed legacy commands and flags are rejected", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    for (const argv of [
      ["open", "--no-open"],
      ["ui", "--no-open"],
      ["sdd", "sync", "."],
      ["aidlc", "sync", "--record", "."],
      ["view", "--open"],
    ]) {
      const res = runCli(dir, argv, { check: false });
      assert.notEqual(res.status, 0, `expected failure for ${argv.join(" ")}`);
    }
  });
});
