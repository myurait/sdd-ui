import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { initTempRepo, parseJson, REPO_ROOT, runCli, withTempDir } from "./helpers.js";

test("aidlc full integration: traceability, BR, intent capture, and questions", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const record = path.join(dir, "aidlc/spaces/main/intents/search");

    const icDir = path.join(record, "ideation/intent-capture");
    mkdirSync(icDir, { recursive: true });
    writeFileSync(
      path.join(icDir, "intent-capture-questions.md"),
      "## Q1. 対象ユーザーは誰ですか？\nA. 一般利用者\nB. 管理者のみ\n[Answer]: A\n",
      "utf8",
    );
    writeFileSync(
      path.join(icDir, "intent-statement.md"),
      "# Intent\n\n- タスクをプロジェクト単位で検索する [desc]\n- 一般利用者が対象である [Q1]\n- 1日1万クエリを想定する [assumption]\n",
      "utf8",
    );

    const reqDir = path.join(record, "inception/requirements-analysis");
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(
      path.join(reqDir, "requirements.md"),
      "# Requirements\n\n### FR1: 検索の単位はタスクグループとする\nグループ単位で結果を返す。\n\n### FR1.1: 2文字以上で検索できる\n最小文字数制約。\n",
      "utf8",
    );
    writeFileSync(
      path.join(reqDir, "traceability.json"),
      JSON.stringify({
        stage: "requirements-analysis",
        ids: [
          { id: "FR1", kind: "functional" },
          { id: "FR1.1", kind: "functional", of: "FR1" },
        ],
      }),
      "utf8",
    );

    const fdDir = path.join(record, "construction/functional-design");
    mkdirSync(fdDir, { recursive: true });
    writeFileSync(
      path.join(fdDir, "rules.md"),
      "# Rules\n\n```yaml source-of-truth\nrules:\n  - id: BR1.1\n    statement: グループID昇順カーソルでページネーションする\n    source: FR1\n```\n",
      "utf8",
    );
    writeFileSync(
      path.join(fdDir, "traceability.json"),
      JSON.stringify({
        stage: "functional-design",
        coverage: [{ id: "FR1", status: "OK", target: "BR1.1" }],
      }),
      "utf8",
    );

    const auditDir = path.join(record, "audit");
    mkdirSync(auditDir, { recursive: true });
    writeFileSync(
      path.join(auditDir, "host-clone.md"),
      "**Timestamp**: 2026-12-05T10:00:00Z\n**Event**: QUESTION_ANSWERED\n**Stage**: intent-capture\n**Details**: Q1: A\n**Person Reply**: 一般利用者向けで進めます\n---\n",
      "utf8",
    );

    runCli(dir, ["aidlc", "sync", "--record", record]);

    const nodesDir = path.join(dir, ".sdd-ui/nodes");
    assert.ok(statSync(path.join(nodesDir, "FR1.yml")).isFile());
    assert.ok(statSync(path.join(nodesDir, "FR1.1.yml")).isFile());
    assert.ok(statSync(path.join(nodesDir, "BR1.1.yml")).isFile());

    const reqMd = path.join(reqDir, "requirements.md");
    writeFileSync(
      reqMd,
      readFileSync(reqMd, "utf8").replace("タスクグループとする", "単一タスクとする"),
      "utf8",
    );

    const gateRes = runCli(
      dir,
      ["aidlc", "check", "--record", record, "--mode", "gate", "--json"],
      { check: false },
    );
    assert.equal(gateRes.status, 2);
    const payload = parseJson<{ gate_blocked: boolean; marks: Array<{ uid: string }> }>(gateRes);
    assert.equal(payload.gate_blocked, true);
    const invalidatedUids = new Set(payload.marks.map((m) => m.uid));
    assert.ok(invalidatedUids.has("FR1.1"));
    assert.ok(invalidatedUids.has("BR1.1"));

    const writeRes = runCli(dir, [
      "aidlc",
      "check",
      "--record",
      record,
      "--mode",
      "write",
      "--json",
    ]);
    assert.equal(writeRes.status, 0);
  });
});

test("aidlc plugin structure is deduplicated and clean", () => {
  const plugin = path.join(REPO_ROOT, "aidlc-plugin/sdd-ui");
  const manifest = JSON.parse(
    readFileSync(path.join(plugin, ".aidlc-plugin/plugin.json"), "utf8"),
  ) as { version: string };
  assert.equal(manifest.version, "0.3.0");
  const tsFiles = readdirSync(path.join(plugin, "tools")).filter((f) => f.endsWith(".ts"));
  assert.deepEqual(tsFiles, ["aidlc-sensor-sdd-ui.ts"]);
  assert.ok(
    readFileSync(path.join(plugin, "sensors/aidlc-sdd-ui-write.md"), "utf8").includes(
      "default_severity: advisory",
    ),
  );
  assert.ok(
    readFileSync(path.join(plugin, "sensors/aidlc-sdd-ui-gate.md"), "utf8").includes(
      "default_severity: blocking",
    ),
  );
  const rulesText = readFileSync(path.join(plugin, "memory/rules.md"), "utf8");
  assert.ok(!rulesText.includes("parents_approved"));
  assert.ok(!rulesText.includes("親の指定の承認"));
  assert.ok(!existsSync(path.join(plugin, "contributions/operation")));
});

test("aidlc compatibility fallback and non-invasive replace boundary", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const record = path.join(dir, "aidlc/spaces/main/intents/compat-test");
    const reqDir = path.join(record, "inception/requirements");
    mkdirSync(reqDir, { recursive: true });
    const reqMd = path.join(reqDir, "requirements.md");
    writeFileSync(
      reqMd,
      "### FR1: 検索機能\n<!-- sdd-ui: origin=観測 -->\n現行の検索要件。\n",
      "utf8",
    );
    writeFileSync(path.join(reqDir, "traceability.json"), "{broken json", "utf8");

    const stageDef = path.join(dir, ".claude/aidlc-common/stages/inception/requirements.md");
    mkdirSync(path.dirname(stageDef), { recursive: true });
    writeFileSync(stageDef, "# requirements\n", "utf8");

    const checkRes = runCli(dir, [
      "aidlc",
      "check",
      "--record",
      record,
      "--mode",
      "write",
      "--json",
    ]);
    assert.equal(checkRes.status, 0);
    const payload = parseJson<{ import_reports: string[] }>(checkRes);
    assert.ok(payload.import_reports.some((line) => line.includes("互換性フォールバック")));

    const beforeMd = readFileSync(reqMd, "utf8");
    const replRes = runCli(dir, [
      "replace",
      "FR1",
      "--new-uid",
      "FR1-v2",
      "--text",
      "新しい検索要件。",
      "--reason",
      "AI-DLC境界テスト",
    ]);
    assert.equal(replRes.status, 0);
    const replJson = parseJson<{
      created: string[];
      markdown_written: boolean;
      markdown_skipped_reason: string;
    }>(replRes);
    assert.deepEqual(replJson.created, ["FR1-v2"]);
    assert.equal(replJson.markdown_written, false);
    assert.equal(replJson.markdown_skipped_reason, "aidlc_managed");
    assert.equal(readFileSync(reqMd, "utf8"), beforeMd);
  });
});
