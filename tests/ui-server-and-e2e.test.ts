import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { SddUiError } from "../src/errors.js";
import { createUiServer } from "../src/ui-server.js";
import { httpJson, initTempRepo, parseJson, runCli, withTempDir, withUiServer } from "./helpers.js";

test("UI server rejects non-localhost bindings", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    assert.throws(
      () => createUiServer({ store: path.join(dir, ".sdd-ui"), repo: dir, host: "0.0.0.0" }),
      SddUiError,
    );
  });
});

test("UI server serves Canvas Inspector and commits batch E2E decisions", async () => {
  await withTempDir(async (dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "### [FR1] 検索はタスク単位",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "単一タスク。",
        "",
        "### [AC1] 500ms以内応答",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "500ms以内。",
        "",
        "### [SPEC-old] 旧連番キー",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "連番。",
        "",
        "### [SPEC-new] 新UUIDキー",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "ULID。",
        "",
        "### [SPEC-url] URLにキーを使う",
        "<!-- sdd-ui: origin=整理 parents=SPEC-old -->",
        "URLパス。",
        "",
        "- [SPEC-hyp] 夜間バッチは3時 <!-- sdd-ui: origin=補完 -->",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "検索機能", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace("単一タスク。", "タスクグループ単位。"),
      "utf8",
    );
    runCli(dir, ["sync"]);
    runCli(dir, ["discard", "SPEC-old", "--replaced-by", "SPEC-new", "--reason", "ULIDへ変更"]);
    runCli(dir, ["propose", "AC1", "--action", "再有効化", "--text", "そのまま成立"]);
    runCli(dir, [
      "propose",
      "SPEC-url",
      "--action",
      "親付け替え",
      "--text",
      "SPEC-newへ付け替え",
      "--suggest-parent",
      "SPEC-new",
    ]);

    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (base) => {
      const htmlResp = await fetch(`${base}/`);
      assert.equal(htmlResp.status, 200);
      const html = await htmlResp.text();
      for (const marker of ["sdd-ui", "d-sticky-top", "previewRibbon", "gh-diff"]) {
        assert.ok(html.includes(marker), `Missing marker ${marker}`);
      }

      const { status: projStatus, data: projData } = await httpJson<{
        default: string;
        projects: Array<{ id: string }>;
      }>(`${base}/api/projects`);
      assert.equal(projStatus, 200);
      assert.equal(projData.projects.length, 1);

      const { status, data: state } = await httpJson<{
        gate_blocked: boolean;
        documents: Array<{ content: string }>;
        nodes: Array<{
          uid: string;
          effective_status: string;
          proposal?: { action: string } | null;
        }>;
      }>(`${base}/api/state`);
      assert.equal(status, 200);
      assert.equal(state.gate_blocked, true);
      assert.ok(state.documents[0].content.includes("FR1"));

      const byUid = new Map(state.nodes.map((n) => [n.uid, n]));
      assert.equal(byUid.get("AC1")!.effective_status, "invalidated");
      assert.equal(byUid.get("SPEC-url")!.effective_status, "invalidated");
      assert.equal(byUid.get("SPEC-hyp")!.effective_status, "proposed");
      assert.equal(byUid.get("AC1")!.proposal!.action, "再有効化");

      const { status: st2, data: res } = await httpJson<{
        state: {
          gate_blocked: boolean;
          counts: { invalidated: number; proposed: number };
        };
      }>(`${base}/api/actions`, {
        method: "POST",
        body: {
          actions: [
            { uid: "AC1", action: "revalidate", reason: "UI確認済" },
            { uid: "SPEC-url", action: "rebind", parents: ["SPEC-new"], reason: "後継へ付け替え" },
            { uid: "SPEC-hyp", action: "approve", reason: "3時でOK" },
          ],
        },
      });
      assert.equal(st2, 200);
      assert.equal(res.state.gate_blocked, false);
      assert.equal(res.state.counts.invalidated, 0);
      assert.equal(res.state.counts.proposed, 0);

      // Verify empty-body POST /api/sync works as canvas.html sends it
      const syncResp = await fetch(`${base}/api/sync`, { method: "POST" });
      assert.equal(syncResp.status, 200);
    });

    const gateAfter = runCli(dir, ["check", "--strict", "--json"]);
    assert.equal(gateAfter.status, 0);
    assert.equal(parseJson<{ gate_blocked: boolean }>(gateAfter).gate_blocked, false);
  });
});

test("human override of AI proposal is logged and surfaced in context", async () => {
  await withTempDir(async (dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "### [FR1] 検索単位",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "単一タスク。",
        "",
        "### [A5] 一覧表示",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "タスクごとに1件フラット表示。",
        "",
        "### [AC1] 応答性能",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "500ms以内。",
        "",
        "### [PLAN-2] 性能試験",
        "<!-- sdd-ui: origin=整理 parents=AC1 -->",
        "500ms負荷試験。",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "検索機能", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    writeFileSync(
      doc,
      readFileSync(doc, "utf8").replace("単一タスク。", "タスクグループ単位。"),
      "utf8",
    );
    runCli(dir, ["sync"]);
    runCli(dir, ["propose", "A5", "--action", "破棄", "--text", "単一タスク前提が崩壊"]);
    runCli(dir, ["propose", "AC1", "--action", "再有効化", "--text", "性能目標はそのまま有効"]);

    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (base) => {
      const { status, data: res } = await httpJson<{
        applied: Array<{ uid: string; override?: boolean; ai_recommended?: string }>;
        state: {
          gate_blocked: boolean;
          overrides: unknown[];
          nodes: Array<{
            uid: string;
            effective_status: string;
            mark?: { reasons: Array<{ cause: string }> };
          }>;
        };
      }>(`${base}/api/actions`, {
        method: "POST",
        body: {
          actions: [
            { uid: "A5", action: "revalidate", reason: "互換表示としてフラット一覧は残す" },
            { uid: "AC1", action: "discard", reason: "応答目標は別SLAで見直す" },
          ],
        },
      });
      assert.equal(status, 200);
      const byApplied = new Map(res.applied.map((a) => [a.uid, a]));
      assert.equal(byApplied.get("A5")!.override, true);
      assert.equal(byApplied.get("A5")!.ai_recommended, "破棄");
      assert.equal(byApplied.get("AC1")!.override, true);
      assert.equal(byApplied.get("AC1")!.ai_recommended, "再有効化");
      assert.equal(res.state.gate_blocked, true);

      const byNode = new Map(res.state.nodes.map((n) => [n.uid, n]));
      assert.equal(byNode.get("PLAN-2")!.effective_status, "invalidated");
      assert.ok(byNode.get("PLAN-2")!.mark!.reasons.some((r) => r.cause === "parent_discarded"));
      assert.equal(res.state.overrides.length, 2);
    });

    const ctxJson = parseJson<{
      overrides: Array<{ id: string; ai_recommended: string; human_action: string; reason: string }>;
    }>(runCli(dir, ["context", "--json"]));
    const ovById = new Map(ctxJson.overrides.map((o) => [o.id, o]));
    assert.equal(ovById.get("A5")!.ai_recommended, "破棄");
    assert.equal(ovById.get("A5")!.human_action, "revalidate");
    assert.ok(ovById.get("A5")!.reason.includes("互換表示"));
    assert.equal(ovById.get("AC1")!.ai_recommended, "再有効化");
    assert.equal(ovById.get("AC1")!.human_action, "discard");

    const ctxMd = runCli(dir, ["context"]).stdout;
    assert.ok(ctxMd.includes("## AI推奨と異なるユーザー確定判断"));
    assert.ok(ctxMd.includes("**A5**"));
    assert.ok(ctxMd.includes("互換表示"));
  });
});
