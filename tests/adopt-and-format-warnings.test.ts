import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { adoptUnparented } from "../src/adopt.js";
import { importRecord, parseQuestions } from "../src/aidlc.js";
import { runCheck } from "../src/marks.js";
import { answer, approve, ask, docAdd, register, replace } from "../src/records.js";
import { REPORT_FORMAT_WARNING, REPORT_LINK, REPORT_NOT_SYNCED } from "../src/reports.js";
import { findUntaggedSections, parseSpecItems } from "../src/spec-parser.js";
import { syncDocuments } from "../src/sync.js";
import { applyUiActions } from "../src/ui-server.js";
import { ORGANIZED, PRIMARY, STATUS_ACTIVE, STATUS_PROPOSED } from "../src/vocab.js";
import { initTempRepo, withTempDir } from "./helpers.js";

test("answer to proposed question does not self-invalidate", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const qUid = ask(prov, "認証方式はどれを採用しますか？\nA. JWT\nB. セッション");
    const aUid = answer(prov, { origin: PRIMARY, text: "A — JWT を採用する", to: [qUid] });

    assert.equal(prov.node(qUid).status, STATUS_ACTIVE);
    assert.equal(prov.node(aUid).status, STATUS_ACTIVE);
    const check = runCheck(prov);
    assert.deepEqual(check.marks, []);
    assert.equal(check.gateBlocked, false);
  });
});

test("parseQuestions supports H2 and H3 headings", () => {
  const md = [
    "# 確認質問",
    "",
    "## Q1. API の形式",
    "- A. REST",
    "- B. GraphQL",
    "",
    "[Answer]: A",
    "",
    "## 補足セクション",
    "",
    "### Q2. リトライ上限",
    "- A. 3回",
    "- B. 5回",
    "",
    "[Answer]: B — 上限は5回とする",
    "",
    "### 補足メモ",
    "ここは回答に含めない。",
    "",
  ].join("\n");
  const qs = parseQuestions(md);
  assert.deepEqual(
    qs.map((q) => q.number),
    [1, 2],
  );
  assert.equal(qs[0].answer, "A");
  assert.equal(qs[1].answer, "B — 上限は5回とする");
});

test("hyphenated IDs, ADR, and cross-file overwrite guard", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const base = path.join(dir, "aidlc/spaces/default/intents/demo");
    const req = path.join(base, "inception/requirements-analysis/requirements.md");
    mkdirSync(path.dirname(req), { recursive: true });
    writeFileSync(
      req,
      "# 要件定義\n\n## 1. 意図\n概要説明。\n\n## 2. 機能要件\n\n### FR-1 通知配信\n\n- FR-1.1: 通知はキュー経由で非同期配信する。\n\n## 3. 非機能要件\n\n- NFR-1: 1,000 件を 5 分以内に完了する。\n",
      "utf8",
    );
    const dec = path.join(base, "inception/application-design/decisions.md");
    mkdirSync(path.dirname(dec), { recursive: true });
    writeFileSync(
      dec,
      "# 設計判断\n\n## ADR-001: メッセージキューに非同期ブローカーを採用する\nFR-1.1 の非同期通知を実現するためメッセージキューを使う。\n",
      "utf8",
    );
    const downstream = path.join(base, "inception/units-generation/story-map.md");
    mkdirSync(path.dirname(downstream), { recursive: true });
    writeFileSync(
      downstream,
      "# マップ\n\n### FR-1 通知配信の要約\n- FR-1.1（要約参照であり正本ではない）\n",
      "utf8",
    );

    const items = parseSpecItems(readFileSync(req, "utf8"));
    assert.deepEqual(
      items.map((it) => it.id),
      ["FR-1.1", "NFR-1"],
    );
    assert.equal(items[0].title, "FR-1 通知配信");
    assert.deepEqual(
      parseSpecItems(readFileSync(dec, "utf8")).map((it) => it.id),
      ["ADR-001"],
    );
    assert.deepEqual(
      parseSpecItems(readFileSync(downstream, "utf8")).map((it) => it.id),
      ["FR-1"],
    );

    importRecord(prov, base);
    syncDocuments(prov);

    assert.ok(prov.node("FR-1.1").path.endsWith("requirements.md"));
    assert.equal(prov.node("FR-1.1").text, "通知はキュー経由で非同期配信する。");
    assert.ok(prov.node("ADR-001").path.endsWith("decisions.md"));
  });
});

test("format warnings report each untagged section without blocking gate", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const br = path.join(
      dir,
      "aidlc/spaces/default/intents/demo/construction/unit-a/functional-design/business-rules.md",
    );
    mkdirSync(path.dirname(br), { recursive: true });
    writeFileSync(
      br,
      "# 業務ルール\n\n## 入力検証\n最大長は 200 文字とする。\n\n## リトライ規則\n### 最大回数\n指数バックオフで最大 3 回再試行する。\n",
      "utf8",
    );
    docAdd(prov, br);

    const untagged = findUntaggedSections(readFileSync(br, "utf8"));
    assert.deepEqual(
      untagged.map((u) => u.heading),
      ["入力検証", "最大回数"],
    );

    const check = runCheck(prov);
    const fmtReports = check.reports.filter((r) => r.kind === REPORT_FORMAT_WARNING);
    assert.equal(fmtReports.length, 2);
    assert.ok(fmtReports[0].detail.includes("入力検証"));
    assert.ok(fmtReports[1].detail.includes("最大回数"));
    assert.equal(check.gateBlocked, false);
  });
});

test("adopt infers parents as proposals and batch UI apply converges to active state", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const intent = path.join(dir, "aidlc/spaces/default/intents/demo");
    const reqDir = path.join(intent, "inception/requirements-analysis");
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(
      path.join(reqDir, "requirements-analysis-questions.md"),
      "# 質問\n\n## Q1. 通知配信の非同期化方針は？\n- A. キュー経由で非同期配信する\n- B. 同期配信のままにする\n\n[Answer]: A — 通知配信はキュー経由で非同期配信する\n",
      "utf8",
    );
    writeFileSync(
      path.join(reqDir, "requirements.md"),
      "# 要件定義\n\n### FR-1 通知配信\n通知配信はキュー経由で非同期配信する（Q1）。\n\n- FR-1.1: 失敗時は退避キューへ送る。\n",
      "utf8",
    );
    const decDir = path.join(intent, "inception/application-design");
    mkdirSync(decDir, { recursive: true });
    writeFileSync(
      path.join(decDir, "decisions.md"),
      "# 設計判断\n\n## ADR-001: 退避キューを標準構成にする\nFR-1.1 の退避要件を満たすため退避キューを用意する。\n",
      "utf8",
    );

    importRecord(prov, intent);
    syncDocuments(prov);

    const qaNodes = Array.from(prov.nodes().values()).filter(
      (n) => n.kind === "question" || n.kind === "answer",
    );
    assert.equal(qaNodes.length, 1);
    assert.equal(qaNodes[0].kind, "answer");
    assert.ok(qaNodes[0].text.includes("【論点】") && qaNodes[0].text.includes("【決定・回答】"));

    assert.equal(prov.node("FR-1").status, STATUS_PROPOSED);
    assert.equal(prov.node("FR-1.1").status, STATUS_PROPOSED);
    assert.equal(prov.node("ADR-001").status, STATUS_PROPOSED);

    const res = adoptUnparented(prov);
    assert.equal(res.total_targets, 3);
    assert.equal(res.proposed_count, 3);
    assert.equal(prov.node("FR-1").status, STATUS_PROPOSED);

    const proposals = prov.loadProposals();
    assert.deepEqual(proposals["FR-1.1"].suggested_parents, ["FR-1"]);
    assert.deepEqual(proposals["ADR-001"].suggested_parents, ["FR-1.1"]);
    assert.deepEqual(proposals["FR-1"].suggested_parents, [qaNodes[0].id]);

    // Apply in reverse order to verify topological sorting
    applyUiActions(prov, [
      {
        uid: "ADR-001",
        action: "rebind",
        parents: proposals["ADR-001"].suggested_parents,
        reason: "adopt承認",
      },
      {
        uid: "FR-1.1",
        action: "rebind",
        parents: proposals["FR-1.1"].suggested_parents,
        reason: "adopt承認",
      },
      {
        uid: "FR-1",
        action: "rebind",
        parents: proposals["FR-1"].suggested_parents,
        reason: "adopt承認",
      },
    ]);

    for (const uid of ["FR-1", "FR-1.1", "ADR-001"]) {
      const node = prov.node(uid);
      assert.equal(node.status, STATUS_ACTIVE);
      assert.equal(node.origin, ORGANIZED);
      assert.ok(node.parents.length >= 1);
    }

    const check = runCheck(prov);
    assert.deepEqual(check.marks, []);
    assert.equal(check.gateBlocked, false);
  });
});

test("AI-DLC rework uses generation UID without mutating Markdown ID", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const reqFile = path.join(
      dir,
      "aidlc/spaces/default/intents/demo/inception/requirements-analysis/requirements.md",
    );
    mkdirSync(path.dirname(reqFile), { recursive: true });
    writeFileSync(
      reqFile,
      "# 要件定義\n\n- FR-1.2: レポート集計は毎時バッチで実行する。\n",
      "utf8",
    );
    docAdd(prov, reqFile);
    syncDocuments(prov);

    approve(prov, ["FR-1.2"]);
    const adrUid = register(prov, {
      origin: ORGANIZED,
      text: "ADR-001: 集計ジョブの実行方式",
      parents: ["FR-1.2"],
      uid: "ADR-001",
    });
    const qUid = ask(prov, "バッチの間隔を見直して要件を改定すべきか？", [adrUid]);
    const aUid = answer(prov, {
      origin: PRIMARY,
      text: "はい、15分間隔へ要件を改定する",
      to: [qUid],
    });

    // Issue generation UID (FR-1.2@2) via replace, then update Markdown keeping ID as FR-1.2
    const res = replace(
      prov,
      "FR-1.2",
      [{ text: "レポート集計は 15 分間隔のバッチで実行する。", parents: [aUid] }],
      { reason: "手戻り回答に基づく要件改定" },
    );
    assert.deepEqual(res.created, ["FR-1.2@2"]);
    assert.equal(res.markdown_written, false);
    assert.equal(res.markdown_skipped_reason, "aidlc_managed");

    writeFileSync(
      reqFile,
      "# 要件定義\n\n- FR-1.2: レポート集計は 15 分間隔のバッチで実行する。\n",
      "utf8",
    );
    prov.clearDocumentCache();
    assert.ok(!readFileSync(reqFile, "utf8").includes("FR-1.2@2"));

    const gen2 = prov.node("FR-1.2@2");
    assert.equal(gen2.status, STATUS_ACTIVE);
    assert.equal(gen2.anchor, "FR-1.2");
    assert.deepEqual(
      gen2.parents.map((l) => l.id),
      [aUid],
    );

    syncDocuments(prov);
    assert.ok(prov.nodes().has("FR-1.2@2"));
    assert.equal(prov.node("FR-1.2").status, "discarded");
    const check = runCheck(prov);
    assert.ok(!check.reports.some((r) => r.kind === REPORT_NOT_SYNCED));
    assert.ok(!check.reports.some((r) => r.kind === REPORT_LINK));
  });
});
