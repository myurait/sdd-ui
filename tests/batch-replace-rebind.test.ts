import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { runCheck } from "../src/marks.js";
import { openProvenance } from "../src/provenance.js";
import { httpJson, initTempRepo, runCli, withTempDir, withUiServer } from "./helpers.js";

function setupParentChildSpec(dir: string): void {
  initTempRepo(dir);
  mkdirSync(path.join(dir, "docs"), { recursive: true });
  writeFileSync(
    path.join(dir, "docs", "spec.md"),
    [
      "### FR-1: Root Requirement",
      "Root requirement text.",
      "",
      "### ADR-1: Adapter Design",
      "Implements FR-1 with old CLI commands.",
      "",
      "### BR-1: Child Business Rule",
      "Derived from FR-1 and ADR-1. Excludes operational meta-questions.",
      "",
    ].join("\n"),
    "utf8",
  );
  runCli(dir, ["doc", "add", "docs/spec.md"]);
  runCli(dir, ["sync"]);
  runCli(dir, ["approve", "FR-1"]);
  runCli(dir, ["rebind", "ADR-1", "--parent", "FR-1"]);
  runCli(dir, ["rebind", "BR-1", "--parent", "FR-1", "ADR-1"]);
}

test("batch replace + upfront child rebind to planned successor succeeds in one UI commit", async () => {
  await withTempDir(async (dir) => {
    setupParentChildSpec(dir);

    // Upfront batch proposals: replace ADR-1 -> ADR-1@2 AND rebind BR-1 -> FR-1, ADR-1@2
    runCli(dir, [
      "propose",
      "ADR-1",
      "--action",
      "replace",
      "--text",
      "Update ADR-1 to unified sync CLI",
      "--suggested-text",
      "Adapter Design\nImplements FR-1 with unified sdd-ui sync <dir>.",
    ]);
    runCli(dir, [
      "propose",
      "BR-1",
      "--action",
      "rebind",
      "--suggest-parent",
      "FR-1",
      "ADR-1@2",
      "--text",
      "BR-1 stays valid under ADR-1@2; rebind upfront in same batch.",
    ]);

    const store = path.join(dir, ".sdd-ui");
    await withUiServer(store, dir, async (baseUrl) => {
      // Submit child rebind BEFORE parent replace in array order to verify backend ordering
      const res = await httpJson<{
        applied: Array<{ uid: string; action: string }>;
        state: { gate_blocked: boolean; nodes: Array<{ uid: string; effective_status: string; parents: Array<{ uid: string }> }> };
      }>(`${baseUrl}/api/actions`, {
        method: "POST",
        headers: { Origin: baseUrl },
        body: {
          actions: [
            { uid: "BR-1", action: "rebind", parents: ["FR-1", "ADR-1@2"], reason: "Batch upfront rebind" },
            {
              uid: "ADR-1",
              action: "replace",
              new_uid: "ADR-1@2",
              text: "Adapter Design\nImplements FR-1 with unified sdd-ui sync <dir>.",
              reason: "Batch replace",
            },
          ],
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.state.gate_blocked, false);

      const adrOld = res.data.state.nodes.find((n) => n.uid === "ADR-1");
      const adrNew = res.data.state.nodes.find((n) => n.uid === "ADR-1@2");
      const br = res.data.state.nodes.find((n) => n.uid === "BR-1");
      assert.equal(adrOld?.effective_status, "discarded");
      assert.equal(adrNew?.effective_status, "active");
      assert.equal(br?.effective_status, "active");
      assert.deepEqual(
        br?.parents.map((p) => p.uid),
        ["FR-1", "ADR-1@2"],
      );
    });

    const prov = openProvenance(store, dir);
    const check = runCheck(prov);
    assert.equal(check.marks.length, 0);
    assert.equal(check.gateBlocked, false);
  });
});

test("multi-level batch replace (parent + child) orders topologically and rewires child successor parent", async () => {
  await withTempDir(async (dir) => {
    setupParentChildSpec(dir);

    const store = path.join(dir, ".sdd-ui");
    await withUiServer(store, dir, async (baseUrl) => {
      // Child BR-1 replace is listed BEFORE parent ADR-1 replace, with no explicit parents on BR-1
      const res = await httpJson<{
        state: { gate_blocked: boolean; nodes: Array<{ uid: string; effective_status: string; parents: Array<{ uid: string }> }> };
      }>(`${baseUrl}/api/actions`, {
        method: "POST",
        headers: { Origin: baseUrl },
        body: {
          actions: [
            {
              uid: "BR-1",
              action: "replace",
              new_uid: "BR-1@2",
              text: "Child Business Rule\nUpdated wording for ADR-1@2.",
            },
            {
              uid: "ADR-1",
              action: "replace",
              new_uid: "ADR-1@2",
              text: "Adapter Design\nUpdated adapter design.",
            },
          ],
        },
      });
      assert.equal(res.status, 200);
      assert.equal(res.data.state.gate_blocked, false);

      const brNew = res.data.state.nodes.find((n) => n.uid === "BR-1@2");
      assert.equal(brNew?.effective_status, "active");
      assert.deepEqual(
        brNew?.parents.map((p) => p.uid),
        ["FR-1", "ADR-1@2"],
      );
    });
  });
});

test("committing upfront rebind to planned successor without parent replace fails cleanly with 400", async () => {
  await withTempDir(async (dir) => {
    setupParentChildSpec(dir);
    const store = path.join(dir, ".sdd-ui");
    await withUiServer(store, dir, async (baseUrl) => {
      const res = await httpJson<{ error: string }>(`${baseUrl}/api/actions`, {
        method: "POST",
        headers: { Origin: baseUrl },
        body: {
          actions: [{ uid: "BR-1", action: "rebind", parents: ["FR-1", "ADR-1@2"] }],
        },
      });
      assert.equal(res.status, 400);
      assert.ok(res.data.error.includes("ADR-1@2"), res.data.error);
    });
  });
});
