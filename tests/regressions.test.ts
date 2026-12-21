import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { importRecord } from "../src/aidlc.js";
import { SddUiError } from "../src/errors.js";
import { runCheck } from "../src/marks.js";
import { answer, approve, ask, discard, docAdd, register, replace } from "../src/records.js";
import { syncDocuments } from "../src/sync.js";
import { PRIMARY, STATUS_ACTIVE, STATUS_PROPOSED } from "../src/vocab.js";
import { initTempRepo, withTempDir, withUiServer } from "./helpers.js";

test("replace successor body survives bodyOf and sync without modifying Markdown", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const doc = path.join(dir, "docs", "req.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(doc, "# 要件\n\n### FR-1: 単一タスク単位で検索する。\n詳細説明。\n", "utf8");
    docAdd(prov, doc);
    syncDocuments(prov);
    approve(prov, ["FR-1"]);

    const res = replace(prov, "FR-1", [{ text: "タスクグループ単位で検索する。", parents: [] }], {
      reason: "検索単位の変更",
    });
    assert.deepEqual(res.created, ["FR-1@2"]);
    assert.equal(res.markdown_written, false);

    assert.equal(prov.bodyOf(prov.node("FR-1@2")), "タスクグループ単位で検索する。");
    assert.ok(prov.bodyOf(prov.node("FR-1")).includes("単一タスク単位"));
    syncDocuments(prov);
    assert.equal(prov.node("FR-1@2").text, "タスクグループ単位で検索する。");
    assert.equal(prov.bodyOf(prov.node("FR-1@2")), "タスクグループ単位で検索する。");

    writeFileSync(
      doc,
      "# 要件\n\n### FR-1: ラベルと優先度の両方で検索する。\n詳細説明v3。\n",
      "utf8",
    );
    prov.clearDocumentCache();
    syncDocuments(prov);
    assert.ok(prov.node("FR-1@2").text.includes("ラベルと優先度"));
  });
});

test("unanswered question transitions cleanly when answered later", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const intent = path.join(dir, "aidlc/spaces/default/intents/demo");
    const qDir = path.join(intent, "inception/requirements-analysis");
    mkdirSync(qDir, { recursive: true });
    const qFile = path.join(qDir, "requirements-analysis-questions.md");
    writeFileSync(qFile, "## Q1. 認証方式は？\n- A. JWT\n- B. Session\n\n[Answer]: ___\n", "utf8");

    importRecord(prov, intent);
    assert.equal(runCheck(prov).gateBlocked, true);

    writeFileSync(
      qFile,
      "## Q1. 認証方式は？\n- A. JWT\n- B. Session\n\n[Answer]: A — JWT\n",
      "utf8",
    );
    importRecord(prov, intent);
    const check = runCheck(prov);
    assert.equal(check.gateBlocked, false);
    assert.ok(!Array.from(prov.nodes().values()).some((n) => n.status === STATUS_PROPOSED));
  });
});

test("core mutations clear stale proposals automatically", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const uid = register(prov, { origin: "補完", text: "仮説仕様", uid: "SPEC-P1" });
    prov.saveProposal(uid, "承認", "承認推奨");
    assert.ok(existsSync(path.join(prov.proposalsDir, `${uid}.json`)));

    approve(prov, [uid]);
    assert.ok(!existsSync(path.join(prov.proposalsDir, `${uid}.json`)));

    prov.saveProposal(uid, "破棄", "破棄推奨");
    discard(prov, [uid], { reason: "不要" });
    assert.ok(!existsSync(path.join(prov.proposalsDir, `${uid}.json`)));
  });
});

test("answer validates before mutating and promotes parents first", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const qParent = ask(prov, "親質問");
    const qChild = ask(prov, "子質問", [qParent]);

    assert.throws(
      () =>
        answer(prov, {
          origin: PRIMARY,
          text: "回答",
          to: [qParent],
          premises: ["NON-EXISTENT"],
        }),
      SddUiError,
    );
    assert.equal(prov.node(qParent).status, STATUS_PROPOSED);

    const aUid = answer(prov, {
      origin: PRIMARY,
      text: "両方承認して進める",
      to: [qChild, qParent],
    });
    assert.equal(prov.node(qParent).status, STATUS_ACTIVE);
    assert.equal(prov.node(qChild).status, STATUS_ACTIVE);
    assert.equal(prov.node(aUid).status, STATUS_ACTIVE);
    assert.deepEqual(runCheck(prov).marks, []);
  });
});

test("malformed traceability coverage falls back without crashing", async () => {
  await withTempDir((dir) => {
    const prov = initTempRepo(dir);
    const intent = path.join(dir, "aidlc/spaces/default/intents/demo");
    const reqDir = path.join(intent, "inception/requirements-analysis");
    mkdirSync(reqDir, { recursive: true });
    writeFileSync(
      path.join(reqDir, "traceability.json"),
      JSON.stringify({ ids: [], coverage: ["not-a-dict"] }),
      "utf8",
    );
    const lines = importRecord(prov, intent);
    assert.ok(lines.some((ln) => ln.includes("互換性フォールバック")));
  });
});

test("UI POST rejects cross-origin CSRF (403) and non-JSON Content-Type (415)", async () => {
  await withTempDir(async (dir) => {
    const prov = initTempRepo(dir);
    await withUiServer(prov.store, dir, async (base) => {
      const csrfResp = await fetch(`${base}/api/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify({ actions: [] }),
      });
      assert.equal(csrfResp.status, 403);

      const ctypeResp = await fetch(`${base}/api/actions`, {
        method: "POST",
        headers: {
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ actions: [] }),
      });
      assert.equal(ctypeResp.status, 415);
    });
  });
});
