import assert from "node:assert/strict";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { httpJson, initTempRepo, parseJson, runCli, withTempDir, withUiServer } from "./helpers.js";

test("replace and rebind force child verification without modifying source Markdown", async () => {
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
        "### [BR1.1] ページネーション",
        "<!-- sdd-ui: origin=整理 parents=FR1 -->",
        "task_id昇順カーソル（既定20件・最大100件）。",
        "",
        "### [PLAN-01] 境界値テスト",
        "<!-- sdd-ui: origin=整理 parents=BR1.1 -->",
        "20件/100件の境界値テスト。",
        "",
        "### [PLAN-03] task_id負荷テスト",
        "<!-- sdd-ui: origin=整理 parents=BR1.1 -->",
        "task_idインデックス性能テスト。",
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

    const prop = runCli(dir, [
      "propose",
      "BR1.1",
      "--action",
      "差し替え",
      "--text",
      "project_id基準のBR1.2へ差し替えを推奨",
      "--suggested-uid",
      "BR1.2",
      "--suggested-text",
      "project_id昇順カーソル（既定20件・最大100件）。",
    ]);
    assert.equal(prop.status, 0);
    assert.ok(statSync(path.join(dir, ".sdd-ui/proposals/BR1.1.json")).isFile());

    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (base) => {
      const { status, data: res } = await httpJson<{
        applied: Array<{ created?: string[] }>;
        state: {
          gate_blocked: boolean;
          nodes: Array<{
            uid: string;
            effective_status: string;
            discard?: { replaced_by: string[] };
            mark?: {
              reasons: Array<{
                cause: string;
                replaced_by?: string[];
                replacement_texts?: Record<string, string>;
              }>;
            };
          }>;
        };
      }>(`${base}/api/actions`, {
        method: "POST",
        body: {
          actions: [
            {
              uid: "BR1.1",
              action: "replace",
              new_uid: "BR1.2",
              text: "project_id昇順カーソル（既定20件・最大100件）。",
              reason: "タスクグループ単位に合わせて差し替え",
            },
          ],
        },
      });
      assert.equal(status, 200);
      assert.deepEqual(res.applied[0].created, ["BR1.2"]);
      assert.equal(res.state.gate_blocked, true);

      const byUid = new Map(res.state.nodes.map((n) => [n.uid, n]));
      assert.equal(byUid.get("BR1.1")!.effective_status, "discarded");
      assert.deepEqual(byUid.get("BR1.1")!.discard!.replaced_by, ["BR1.2"]);
      assert.equal(byUid.get("BR1.2")!.effective_status, "active");
      for (const childUid of ["PLAN-01", "PLAN-03"]) {
        assert.equal(byUid.get(childUid)!.effective_status, "invalidated");
        const reason = byUid.get(childUid)!.mark!.reasons[0];
        assert.equal(reason.cause, "parent_discarded");
        assert.deepEqual(reason.replaced_by, ["BR1.2"]);
        assert.ok(reason.replacement_texts!["BR1.2"].includes("project_id"));
      }

      const mdAfter = readFileSync(doc, "utf8");
      assert.ok(!mdAfter.includes("status=discarded"));
      assert.ok(!mdAfter.includes("### [BR1.2]"));

      const { status: st2, data: res2 } = await httpJson<{
        state: { gate_blocked: boolean };
      }>(`${base}/api/actions`, {
        method: "POST",
        body: {
          actions: [
            {
              uid: "PLAN-01",
              action: "rebind",
              parents: ["BR1.2"],
              reason: "件数境界値はそのまま有効",
            },
            {
              uid: "PLAN-03",
              action: "discard",
              reason: "task_id前提のため破棄",
            },
          ],
        },
      });
      assert.equal(st2, 200);
      assert.equal(res2.state.gate_blocked, false);
    });

    runCli(dir, ["sync"]);
    const gate = runCli(dir, ["check", "--strict", "--json"]);
    assert.equal(gate.status, 0);
    assert.equal(parseJson<{ gate_blocked: boolean }>(gate).gate_blocked, false);
  });
});

test("split via replace supports multiple successors", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "auth.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(
      doc,
      [
        "### [BR-AUTH-01] 認証とIP制限",
        "<!-- sdd-ui: origin=整理 parents=REQ-1 -->",
        "セッション30分かつ管理者IP制限。",
        "",
        "### [TEST-SESS] セッション試験",
        "<!-- sdd-ui: origin=整理 parents=BR-AUTH-01 -->",
        "30分タイムアウト試験。",
        "",
        "### [TEST-IP] IP制限試験",
        "<!-- sdd-ui: origin=整理 parents=BR-AUTH-01 -->",
        "許可IP以外の拒否試験。",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/auth.md"]);
    runCli(dir, ["answer", "--origin", "一次回答", "--text", "認証要件", "--uid", "REQ-1"]);
    runCli(dir, ["sync"]);

    const splitRes = runCli(dir, [
      "replace",
      "BR-AUTH-01",
      "--new-uid",
      "BR-AUTH-10",
      "--text",
      "セッション有効期限は60分とする。",
      "--new-uid",
      "BR-AUTH-11",
      "--text",
      "管理画面は許可IPのみ接続可能とする。",
      "--reason",
      "責務分割",
    ]);
    assert.deepEqual(parseJson<{ created: string[] }>(splitRes).created, [
      "BR-AUTH-10",
      "BR-AUTH-11",
    ]);

    const showOld = parseJson<{ replaced_by: string[] }>(
      runCli(dir, ["show", "BR-AUTH-01", "--json"]),
    );
    assert.deepEqual(showOld.replaced_by, ["BR-AUTH-10", "BR-AUTH-11"]);

    runCli(dir, ["rebind", "TEST-SESS", "--parent", "BR-AUTH-10"]);
    runCli(dir, ["rebind", "TEST-IP", "--parent", "BR-AUTH-11"]);
    assert.equal(runCli(dir, ["check", "--strict"]).status, 0);
  });
});

test("observed fact origin and scoped strict gate", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const docA = path.join(dir, "docs", "intent-a.md");
    const docB = path.join(dir, "docs", "intent-b.md");
    mkdirSync(path.dirname(docA), { recursive: true });
    writeFileSync(
      docA,
      [
        "### [OBS-DB-01] 既存DBの主キー制約",
        "<!-- sdd-ui: origin=観測 -->",
        "users.id は legacy INT(11) である。",
        "",
        "### [SPEC-A1] Intent A の移行方針",
        "<!-- sdd-ui: origin=整理 parents=OBS-DB-01 -->",
        "INT互換の中間カラムを使う。",
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      docB,
      [
        "### [OBS-API-01] 既存API上限",
        "<!-- sdd-ui: origin=観測 -->",
        "外部APIは100req/minまで。",
        "",
        "### [SPEC-B1] Intent B のバッチ設計",
        "<!-- sdd-ui: origin=整理 parents=OBS-API-01 -->",
        "毎分80件でスロットリングする。",
        "",
      ].join("\n"),
      "utf8",
    );
    runCli(dir, ["doc", "add", "docs/intent-a.md"]);
    runCli(dir, ["doc", "add", "docs/intent-b.md"]);
    runCli(dir, ["sync"]);

    assert.equal(runCli(dir, ["check", "--strict"]).status, 0);

    writeFileSync(
      docA,
      readFileSync(docA, "utf8").replace("legacy INT(11)", "BIGINT UNSIGNED"),
      "utf8",
    );
    runCli(dir, ["sync"]);

    assert.equal(runCli(dir, ["check", "--strict"], { check: false }).status, 2);
    assert.equal(
      runCli(dir, ["check", "--strict", "--scope", "docs/intent-a.md"], { check: false }).status,
      2,
    );
    assert.equal(runCli(dir, ["check", "--strict", "--scope", "docs/intent-b.md"]).status, 0);
  });
});
