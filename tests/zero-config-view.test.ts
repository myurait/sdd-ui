import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { discoverSddTargets } from "../src/auto-view.js";
import { initTempRepo, runCli, withTempDir } from "./helpers.js";

function extractEmbeddedState(htmlPath: string): {
  nodes: Array<{ uid: string; proposal?: { suggested_parents?: string[] } | null }>;
} {
  const html = readFileSync(htmlPath, "utf8");
  const m = /<script>window\.SDD_UI_EMBEDDED = (.*?);<\/script>/s.exec(html);
  assert.ok(m, "Embedded state payload not found");
  return JSON.parse(m[1]);
}

test("zero-config view renders AI-DLC repo without creating .sdd-ui/", async () => {
  await withTempDir((dir) => {
    const intent = path.join(dir, "aidlc", "spaces", "default", "intents", "01-sample");
    mkdirSync(path.join(intent, "inception", "requirements-analysis"), { recursive: true });
    mkdirSync(path.join(intent, "inception", "application-design"), { recursive: true });
    writeFileSync(
      path.join(intent, "inception", "requirements-analysis", "requirements.md"),
      "# Requirements\n\n### FR-1: Core Auth\nUsers sign in with passkeys.\n",
      "utf8",
    );
    writeFileSync(
      path.join(intent, "inception", "application-design", "decisions.md"),
      "# Design\n\n### ADR-001: WebAuthn Provider\nImplements FR-1 using WebAuthn.\n",
      "utf8",
    );

    const outHtml = path.join(dir, "preview.html");
    const res = runCli(dir, ["view", "-o", outHtml]);
    assert.ok(res.stdout.includes(outHtml));
    assert.ok(!existsSync(path.join(dir, ".sdd-ui")), "must not create .sdd-ui/ in target repo");
    assert.ok(!existsSync(path.join(dir, ".gitignore")), "must not write .gitignore in target repo");

    const state = extractEmbeddedState(outHtml);
    const uids = new Set(state.nodes.map((n) => n.uid));
    assert.ok(uids.has("FR-1"));
    assert.ok(uids.has("ADR-001"));
    const adr = state.nodes.find((n) => n.uid === "ADR-001");
    assert.deepEqual(adr?.proposal?.suggested_parents, ["FR-1"]);
  });
});

test("zero-config view auto-discovers Spec Kit and Kiro specs", async () => {
  await withTempDir((dir) => {
    const sk = path.join(dir, "specs", "001-demo");
    mkdirSync(sk, { recursive: true });
    writeFileSync(
      path.join(sk, "spec.md"),
      "# Spec\n\n### User Story 1 - Basic Flow\nUser submits form.\n\n- **FR-001**: Validate payload.\n",
      "utf8",
    );
    writeFileSync(
      path.join(sk, "tasks.md"),
      "# Tasks\n\n- [x] T001 [US1] Implement form validation (FR-001)\n",
      "utf8",
    );

    const kiro = path.join(dir, ".kiro", "specs", "billing");
    mkdirSync(kiro, { recursive: true });
    writeFileSync(
      path.join(kiro, "requirements.md"),
      "# Requirements\n\n### Requirement 1: Invoice Export\nGenerate PDF invoices.\n",
      "utf8",
    );

    const discovered = discoverSddTargets(dir);
    assert.equal(discovered.aidlc.length, 0);
    assert.equal(discovered.sdd.length, 2);

    const outHtml = path.join(dir, "sdd-preview.html");
    runCli(dir, ["view", "-o", outHtml]);
    assert.ok(!existsSync(path.join(dir, ".sdd-ui")));

    const state = extractEmbeddedState(outHtml);
    const uids = new Set(state.nodes.map((n) => n.uid));
    assert.ok(uids.has("US-1"));
    assert.ok(uids.has("FR-001"));
    assert.ok(uids.has("T001"));
    assert.ok(uids.has("REQ-1"));
  });
});

test("zero-config view fails clearly when neither .sdd-ui/ nor SDD dirs exist", async () => {
  await withTempDir((dir) => {
    const res = runCli(dir, ["view"], { check: false });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes(".sdd-ui/"), res.stderr);
  });
});

test("view uses existing .sdd-ui/ store when initialized", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    mkdirSync(path.join(dir, "docs"), { recursive: true });
    writeFileSync(path.join(dir, "docs", "spec.md"), "### [SPEC-1] Initialized\nTracked in store.\n", "utf8");
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["sync"]);

    const outHtml = path.join(dir, "from-store.html");
    runCli(dir, ["view", "-o", outHtml]);
    const state = extractEmbeddedState(outHtml);
    assert.ok(state.nodes.some((n) => n.uid === "SPEC-1"));
  });
});
