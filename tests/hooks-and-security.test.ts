import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import yaml from "yaml";

import { runHook } from "../src/hooks.js";
import { initTempRepo, runCli, withTempDir } from "./helpers.js";

test("hooks install only PostToolUse and Stop", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    runCli(dir, ["init", "--hooks"]);
    const settings = JSON.parse(
      readFileSync(path.join(dir, ".claude/settings.json"), "utf8"),
    ) as { hooks: Record<string, unknown> };
    assert.ok("PostToolUse" in settings.hooks);
    assert.ok("Stop" in settings.hooks);
    assert.ok(!("UserPromptSubmit" in settings.hooks));
  });
});

test("PostToolUse and Stop hooks report invalidation", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "### [FR1] 要件A",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "本文A",
        "",
        "### [BR1] ルール1",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "本文1",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "初期", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    writeFileSync(doc, readFileSync(doc, "utf8").replace("本文A", "改定後A"), "utf8");
    const out = runHook("post-tool-use", JSON.stringify({ cwd: dir, tool_input: { file_path: doc } }));
    const payload = JSON.parse(out) as {
      hookSpecificOutput: { additionalContext: string };
    };
    assert.ok(payload.hookSpecificOutput.additionalContext.includes("BR1"));

    const stopOut = JSON.parse(runHook("stop", JSON.stringify({ cwd: dir }))) as {
      systemMessage: string;
    };
    assert.ok(stopOut.systemMessage.includes("BR1"));
  });
});

test("security rejects path traversal outside repo and old schema", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const bad = runCli(dir, ["doc", "add", "../outside.md"], { check: false });
    assert.equal(bad.status, 1);

    const cfgPath = path.join(dir, ".sdd-ui/config.yml");
    const cfg = yaml.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
    cfg.schema = 2;
    writeFileSync(cfgPath, yaml.stringify(cfg), "utf8");
    const old = runCli(dir, ["check"], { check: false });
    assert.equal(old.status, 1);
    assert.ok(old.stderr.includes("スキーマが古い"));
  });
});
