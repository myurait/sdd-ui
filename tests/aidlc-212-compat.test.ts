import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { adoptUnparented } from "../src/adopt.js";
import { importRecord, parseQuestions } from "../src/aidlc.js";
import { discard } from "../src/records.js";
import { parseSpecItems } from "../src/spec-parser.js";
import { syncDocuments } from "../src/sync.js";
import {
  KIND_ANSWER,
  KIND_SPEC,
  OBSERVED,
  ROLE_PREMISE,
  STATUS_ACTIVE,
  STATUS_DISCARDED,
} from "../src/vocab.js";
import { initTempRepo, withTempDir } from "./helpers.js";

test("spec parser extracts definition table and skips reference table", () => {
  const md = `# Requirements

### FR-1 エクスポート画面

| ID | 要件 | 合否の基準 |
|---|---|---|
| FR-1.1 | 期間指定に「日次」「月次」の切替ラジオを追加する。初期値は「月次」。 | 初期表示で「月次」が選択されている |
| FR-1.2 | 日次モードでは最大 31 日まで選択できる。 | 32 日指定時にエラー表示される |

## Non-Functional Requirements

| ID | 要件 | 合否の基準 |
|---|---|---|
| NFR-1 | 最大規模テナントの 31 日分を既存メモリ上限内で生成できる | タイムアウトせず完了する |

## Traceability

| 要件 | 担当ユニット |
|---|---|
| FR-1.1 | ui-unit |
| FR-1.2 | ui-unit |
`;
  const items = parseSpecItems(md);
  assert.deepEqual(
    items.map((it) => it.id),
    ["FR-1.1", "FR-1.2", "NFR-1"],
  );
  assert.ok(items[0].title.includes("日次"));
  assert.ok(items[0].body.includes("**合否の基準**: 初期表示で「月次」が選択されている"));
});

test("parseQuestions supports AI-DLC 2.12+ headings and skips meta questions", () => {
  const md = `# Requirements Questions

## Question 1
逐次処理とメモリ増強のどちらを採用しますか？

A. メモリ増強
B. 逐次処理

[Answer]: B

## Question 2（Q1 の補足）
エラー時の挙動はどうしますか？

A. 途中で中断して失敗通知
B. リトライする

[Answer]: A

## Question Q-3
ログに出力する項目は？

A. 集計単位を追加

[Answer]: A

### Question R-1
未確定文言を定数化して進めますか？

A. 定数化してマージ条件に置く

[Answer]: A

## Q-4 リリース前確認をゲートに含めるか

A. 含める

[Answer]: A

## Question L1
次回のために残す学びを選んでください。

A. 教訓 A
B. どれも残さない

[Answer]: A

## Question L2
ほかに足すことはありますか？

A. Nothing to add

[Answer]: A

### Question Plan Approval
計画どおり生成に進んでよいですか？

A. Approve Plan

[Answer]: A

## Consolidated Summary Confirmation
- Q1: B

A. Looks correct

[Answer]: A
`;
  const qs = parseQuestions(md);
  assert.deepEqual(
    qs.map((q) => q.tag),
    ["Q1", "Q2", "Q3", "R1", "Q4"],
  );
  assert.equal(qs[0].title, "逐次処理とメモリ増強のどちらを採用しますか？");
  assert.equal(qs[1].title, "エラー時の挙動はどうしますか？ （Q1 の補足）");
  assert.equal(qs[3].title, "未確定文言を定数化して進めますか？");
  assert.equal(qs[4].title, "リリース前確認をゲートに含めるか");
});

test("aidlc sync ignores review-iteration and imports 2.12 artifacts", async () => {
  await withTempDir((dir) => {
    const intent = path.join(dir, "aidlc/spaces/sample/intents/001-export");
    const reqDir = path.join(intent, "inception/requirements-analysis");
    const fdDir = path.join(intent, "construction/worker/functional-design");
    mkdirSync(reqDir, { recursive: true });
    mkdirSync(fdDir, { recursive: true });

    writeFileSync(
      path.join(reqDir, "requirements.md"),
      "# Requirements\n\n### FR-1 ダウンロード機能\n\n| ID | 要件 | 合否の基準 |\n|---|---|---|\n| FR-1.1 | 日次モードで最大 31 日分を出力する（Q1）。 | 31 日分が出力される |\n",
      "utf8",
    );
    writeFileSync(
      path.join(reqDir, "requirements-analysis-questions.md"),
      "# Questions\n\n## Question 1\n最大日数を 31 日に制限しますか？\n\nA. 31 日にする\nB. 制限しない\n\n[Answer]: A\n\n## Question L1\n残す学びは？\n\nA. なし\n\n[Answer]: A\n",
      "utf8",
    );
    writeFileSync(
      path.join(reqDir, "review-iteration-1.md"),
      "# Review 1\n\n- [ids] S-1: 指摘番号のメモ\n- [refs] foo.py: 参照パス\n- [dates] 2026-02-30: 異常値サンプル\n",
      "utf8",
    );
    writeFileSync(
      path.join(fdDir, "business-rules.md"),
      "# Business Rules\n\n### BR-1 日次期間上限\nFR-1.1 に従い、開始日から終了日までが 31 日を超える場合はエラーを返す。\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importRecord(prov, intent);
    syncDocuments(prov);

    const nodes = prov.nodes();
    assert.ok(!nodes.has("ids"));
    assert.ok(!nodes.has("refs"));
    assert.ok(!nodes.has("dates"));
    assert.ok(nodes.has("FR-1.1"));
    assert.ok(nodes.has("BR-1"));

    const qaNodes = Array.from(nodes.values()).filter((n) => n.kind === KIND_ANSWER);
    assert.equal(qaNodes.length, 1);
    assert.equal(qaNodes[0].status, STATUS_ACTIVE);
    assert.equal(qaNodes[0].anchor, "Q1");

    const res = adoptUnparented(prov);
    const brItem = res.proposed.find((i) => i.uid === "BR-1");
    assert.ok(brItem && brItem.suggested_parents.includes("FR-1.1"));
  });
});

test("adopt infers cross-stage feedback Q&A reference", async () => {
  await withTempDir((dir) => {
    const intent = path.join(dir, "aidlc/spaces/sample/intents/002-feedback");
    const reqDir = path.join(intent, "inception/requirements-analysis");
    const fdDir = path.join(intent, "construction/ui/functional-design");
    mkdirSync(reqDir, { recursive: true });
    mkdirSync(fdDir, { recursive: true });

    writeFileSync(
      path.join(reqDir, "requirements.md"),
      "# Requirements\n\n| ID | 要件 | 合否の基準 |\n|---|---|---|\n| FR-1.2 | カレンダー入力は手入力も許可する（`construction/ui/functional-design/functional-design-questions.md` の Q-2 = A） | 手入力できる |\n",
      "utf8",
    );
    writeFileSync(
      path.join(fdDir, "functional-design-questions.md"),
      "# Functional Design Questions\n\n### Question Q-2\n日付欄はキーボード手入力も許可しますか？\n\nA. 許可する\nB. カレンダー選択のみ\n\n[Answer]: A\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importRecord(prov, intent);
    syncDocuments(prov);

    const res = adoptUnparented(prov);
    const frItem = res.proposed.find((i) => i.uid === "FR-1.2");
    assert.ok(frItem);
    const qaNodes = Array.from(prov.nodes().values()).filter(
      (n) => n.kind === KIND_ANSWER && n.anchor === "Q2",
    );
    assert.equal(qaNodes.length, 1);
    assert.ok(frItem.suggested_parents.includes(qaNodes[0].id));
  });
});

test("discard records discarded_by evidence without cycle", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const fr = prov.createNode({
      kind: KIND_SPEC,
      origin: OBSERVED,
      text: "上位要件 FR-1",
      uid: "FR-1",
      status: STATUS_ACTIVE,
    });
    const obs = prov.createNode({
      kind: KIND_SPEC,
      origin: OBSERVED,
      text: "下流調査: 外部API制約により実現不可",
      uid: "OBS-1",
      parents: [[fr.id, ROLE_PREMISE]],
      status: STATUS_ACTIVE,
    });
    discard(prov, [fr.id], { reason: "外部API制約により取り下げ", discardedBy: [obs.id] });
    const reloaded = prov.node(fr.id);
    assert.equal(reloaded.status, STATUS_DISCARDED);
    assert.deepEqual(reloaded.discardedBy, [obs.id]);
    assert.deepEqual(reloaded.replacedBy, []);
  });
});
