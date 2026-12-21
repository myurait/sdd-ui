import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { parseSpecItems } from "../src/spec-parser.js";
import { initTempRepo, parseJson, runCli, withTempDir } from "./helpers.js";

test("parser ignores prose and extracts declarative specs", () => {
  const md = `---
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
<!-- sdd-ui: origin=整理 parents=REQ-1,Q1 -->
アクセストークンの有効期限は15分とする。

### FR1: 検索機能
<!-- sdd-ui: origin=整理 parents=REQ-1 -->
タスクグループ単位で検索する。

- [SPEC-rate-01] レート制限は60req/minとする <!-- sdd-ui: origin=補完 parents=FR1 -->

\`\`\`markdown
### [SPEC-fake] コードブロック内は無視
\`\`\`
`;
  const items = parseSpecItems(md);
  assert.deepEqual(
    items.map((i) => i.id),
    ["SPEC-auth-01", "FR1", "SPEC-rate-01"],
  );
  assert.equal(items[0].origin, "整理");
  assert.deepEqual(items[0].parents, ["REQ-1", "Q1"]);
  assert.ok(items[0].body.includes("15分"));
  assert.equal(items[1].id, "FR1");
  assert.equal(items[2].origin, "補完");
  assert.deepEqual(items[2].parents, ["FR1"]);
});

test("sync detects updates and removed anchors without prose noise", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "design.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      "# 設計書\n\n多数の説明段落。\n\nつなぎ文その2。\n\n### [SPEC-1] 初期仕様\n<!-- sdd-ui: origin=整理 parents=REQ-1 -->\n内容A\n",
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/design.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "要件", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    const chk = parseJson<{ reports: unknown[] }>(runCli(dir, ["check", "--json"]));
    assert.deepEqual(chk.reports, []);

    writeFileSync(doc, "# 設計書\n\n説明だけになった。\n", "utf8");
    const chk2 = parseJson<{ reports: Array<{ kind: string; uid: string }> }>(
      runCli(dir, ["check", "--json"]),
    );
    assert.ok(
      chk2.reports.some((r) => r.kind === "文書から削除された仕様" && r.uid === "SPEC-1"),
    );
  });
});

test("parser extracts nested heading spec items", () => {
  const md = [
    "## [OPS-01] 親セクション",
    "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
    "親の本文。",
    "",
    "### [OPS-02] 子セクション",
    "<!-- sdd-ui: origin=整理 parents=OPS-01 -->",
    "子の本文。",
    "",
  ].join("\n");
  const items = parseSpecItems(md);
  assert.deepEqual(
    items.map((i) => i.id),
    ["OPS-01", "OPS-02"],
  );
  assert.ok(!items[0].body.includes("子の本文"));
  assert.ok(items[1].body.includes("子の本文"));
});
