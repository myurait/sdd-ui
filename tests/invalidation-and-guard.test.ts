import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { initTempRepo, parseJson, runCli, withTempDir } from "./helpers.js";

test("direct and transitive invalidation without redundant grandchild reasons", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "# 仕様書",
        "",
        "ここは単なる背景説明です。ノードにはなりません。",
        "",
        "### [FR1] 検索の単位は単一のタスクとする",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "1件ずつ返す。",
        "",
        "### [BR1.1] ページネーション",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "タスクIDカーソルを使う。",
        "",
        "### [PLAN-1] インデックス追加",
        "<!-- sdd-ui: origin=整理 parents=BR1.1 -->",
        "posts(task_id) を貼る。",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "検索を作る", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    assert.deepEqual(
      parseJson<{ marks: unknown[] }>(runCli(dir, ["check", "--strict", "--json"])).marks,
      [],
    );

    // Edit FR1 directly in Markdown (check detects even before sync)
    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace("単一のタスクとする", "タスクグループとする"),
      "utf8",
    );

    const res = runCli(dir, ["check", "--strict", "--json"], { check: false });
    assert.equal(res.status, 2);
    const chk = parseJson<{
      marks: Array<{
        uid: string;
        direct: boolean;
        reasons: Array<{ cause: string; recorded_text: string; current_text: string }>;
      }>;
    }>(res);
    const marks = new Map(chk.marks.map((m) => [m.uid, m]));
    assert.deepEqual(new Set(marks.keys()), new Set(["BR1.1", "PLAN-1"]));
    assert.equal(marks.get("BR1.1")!.direct, true);
    assert.equal(marks.get("BR1.1")!.reasons.length, 1);
    assert.equal(marks.get("BR1.1")!.reasons[0].cause, "parent_revised");
    assert.ok(marks.get("BR1.1")!.reasons[0].recorded_text.includes("単一のタスクとする"));
    assert.ok(marks.get("BR1.1")!.reasons[0].current_text.includes("タスクグループとする"));
    assert.equal(marks.get("PLAN-1")!.direct, false);
    assert.deepEqual(marks.get("PLAN-1")!.reasons, []);

    const ctx = parseJson<{
      gate_blocked: boolean;
      active: Array<{ id: string }>;
      invalidated: Array<{ id: string }>;
    }>(runCli(dir, ["context", "--json"]));
    assert.equal(ctx.gate_blocked, true);
    assert.deepEqual(new Set(ctx.active.map((n) => n.id)), new Set(["REQ-1", "FR1"]));
    assert.deepEqual(new Set(ctx.invalidated.map((n) => n.id)), new Set(["BR1.1", "PLAN-1"]));

    const ctxMd = runCli(dir, ["context"]).stdout;
    assert.ok(ctxMd.includes("参照禁止：失効済みノード"));
    assert.ok(ctxMd.includes("BR1.1"));

    runCli(dir, ["sync"]);
    runCli(dir, ["revalidate", "BR1.1", "--reason", "確認済"]);
    const chk2 = parseJson<{ marks: Array<{ uid: string; reasons: Array<{ cause: string }> }> }>(
      runCli(dir, ["check", "--json"]),
    );
    assert.equal(chk2.marks.length, 1);
    assert.equal(chk2.marks[0].uid, "PLAN-1");
    assert.equal(chk2.marks[0].reasons[0].cause, "parent_revalidated");

    runCli(dir, ["revalidate", "PLAN-1"]);
    const ok = runCli(dir, ["check", "--strict", "--json"]);
    assert.equal(ok.status, 0);
    assert.equal(parseJson<{ gate_blocked: boolean }>(ok).gate_blocked, false);
  });
});

test("tree, show, and docs outputs", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "### [FR1] 要件1",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "本文1",
        "",
        "- [SPEC-2] 補完仮説 <!-- sdd-ui: origin=補完 parents=FR1 -->",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "元発言", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    const treeOut = runCli(dir, ["tree", "REQ-1"]).stdout;
    assert.ok(treeOut.includes("FR1") && treeOut.includes("SPEC-2") && treeOut.includes("提案中"));

    const showOut = runCli(dir, ["show", "SPEC-2"]).stdout;
    assert.ok(showOut.includes("提案中") && showOut.includes("FR1"));

    const docsData = parseJson<{ documents: Array<{ active: number; proposed: number }> }>(
      runCli(dir, ["docs", "--json"]),
    );
    assert.equal(docsData.documents[0].active, 1);
    assert.equal(docsData.documents[0].proposed, 1);
  });
});
