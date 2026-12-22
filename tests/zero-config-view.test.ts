import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  detectDirectoryFormat,
  discoverSddTargets,
  exportZeroConfigHtml,
  resolveZeroConfigTarget,
} from "../src/auto-view.js";
import { SddUiError } from "../src/errors.js";
import { initTempRepo, runCli, withTempDir } from "./helpers.js";

function extractEmbeddedState(htmlPath: string): {
  nodes: Array<{ uid: string; proposal?: { suggested_parents?: string[] } | null }>;
} {
  const html = readFileSync(htmlPath, "utf8");
  const m = /<script>window\.SDD_UI_EMBEDDED = (.*?);<\/script>/s.exec(html);
  assert.ok(m, "Embedded state payload not found");
  return JSON.parse(m[1]);
}

function setupAidlcIntent(dir: string, name = "01-sample"): string {
  const intent = path.join(dir, "aidlc", "spaces", "default", "intents", name);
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
  return intent;
}

function setupSpecKitFeature(dir: string, name = "001-demo"): string {
  const sk = path.join(dir, "specs", name);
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
  return sk;
}

test("zero-config view renders single AI-DLC repo without creating .sdd-ui/", async () => {
  await withTempDir((dir) => {
    setupAidlcIntent(dir);

    const outHtml = path.join(dir, "preview.html");
    const res = runCli(dir, ["view", "--no-open", "-o", outHtml]);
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

test("zero-config view on mixed repo errors in English when non-TTY and allows explicit dir", async () => {
  await withTempDir(async (dir) => {
    setupAidlcIntent(dir, "01-renewal");
    const skDir = setupSpecKitFeature(dir, "001-legacy");

    const discovered = discoverSddTargets(dir);
    assert.equal(discovered.length, 2);
    assert.equal(discovered[0].format, "aidlc");
    assert.equal(discovered[1].format, "speckit");

    // Non-TTY CLI must NOT silently mix formats
    const failRes = runCli(dir, ["view", "--no-open"], { check: false });
    assert.equal(failRes.status, 1);
    assert.ok(failRes.stderr.includes("Multiple specification directories found"), failRes.stderr);
    assert.ok(failRes.stderr.includes("1) [AI-DLC]"), failRes.stderr);
    assert.ok(failRes.stderr.includes("2) [Spec Kit]"), failRes.stderr);
    assert.ok(failRes.stderr.includes("sdd-ui view <dir>"), failRes.stderr);
    assert.ok(!existsSync(path.join(dir, ".sdd-ui")));

    // Explicit directory targets only the chosen Spec Kit feature
    const outHtml = path.join(dir, "speckit-only.html");
    runCli(dir, ["view", skDir, "--no-open", "-o", outHtml]);
    const state = extractEmbeddedState(outHtml);
    const uids = new Set(state.nodes.map((n) => n.uid));
    assert.ok(uids.has("US-1"));
    assert.ok(uids.has("FR-001"));
    assert.ok(uids.has("T001"));
    assert.ok(!uids.has("ADR-001"), "must not mix AI-DLC nodes into Spec Kit view");

    // Interactive prompt choice selects the requested target cleanly
    const chosen = await resolveZeroConfigTarget(dir, {
      interactive: true,
      promptChoice: async (targets) => {
        assert.equal(targets.length, 2);
        return 0;
      },
    });
    assert.equal(chosen.format, "aidlc");
    assert.ok(chosen.rel.endsWith("01-renewal"));

    // Cancelled / invalid choice throws English error
    await assert.rejects(
      () => resolveZeroConfigTarget(dir, { interactive: true, promptChoice: async () => null }),
      (err: unknown) =>
        err instanceof SddUiError && err.message.includes("Selection cancelled or invalid"),
    );

    // exportZeroConfigHtml with promptChoice succeeds cleanly
    const outPicked = path.join(dir, "picked.html");
    const exported = await exportZeroConfigHtml(dir, {
      outPath: outPicked,
      openBrowser: false,
      interactive: true,
      promptChoice: async () => 1,
    });
    assert.equal(exported.target.format, "speckit");
    assert.ok(existsSync(outPicked));
  });
});

test("unified sync <dir> imports AI-DLC, Kiro, and Spec Kit and rejects ambiguous dirs without --format", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const intent = setupAidlcIntent(dir, "01-core");
    runCli(dir, ["sync", intent]);
    assert.ok(existsSync(path.join(dir, ".sdd-ui/nodes/FR-1.yml")));
    assert.ok(existsSync(path.join(dir, ".sdd-ui/nodes/ADR-001.yml")));

    // Ambiguous directory containing both spec.md and requirements.md must fail without --format
    const ambig = path.join(dir, "mixed-spec");
    mkdirSync(ambig, { recursive: true });
    writeFileSync(path.join(ambig, "spec.md"), "# Spec\n\n- **FR-10**: Spec Kit rule.\n", "utf8");
    writeFileSync(
      path.join(ambig, "requirements.md"),
      "# Requirements\n\n### Requirement 1: Kiro rule\nBody.\n",
      "utf8",
    );
    assert.throws(
      () => detectDirectoryFormat(ambig),
      (err: unknown) => err instanceof SddUiError && err.message.includes("Ambiguous"),
    );
    const failRes = runCli(dir, ["sync", ambig], { check: false });
    assert.equal(failRes.status, 1);
    assert.ok(failRes.stderr.includes("Ambiguous"), failRes.stderr);
    assert.ok(failRes.stderr.includes("--format"), failRes.stderr);

    // Explicit --format resolves ambiguity deterministically
    runCli(dir, ["sync", ambig, "--format", "speckit"]);
    assert.ok(existsSync(path.join(dir, ".sdd-ui/nodes/FR-10.yml")));
  });
});

test("zero-config view fails clearly in English when neither .sdd-ui/ nor SDD dirs exist", async () => {
  await withTempDir((dir) => {
    const res = runCli(dir, ["view", "--no-open"], { check: false });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes("No .sdd-ui/ store"), res.stderr);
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
    runCli(dir, ["view", "--no-open", "-o", outHtml]);
    const state = extractEmbeddedState(outHtml);
    assert.ok(state.nodes.some((n) => n.uid === "SPEC-1"));
  });
});

test("--help shows 2-tier grouped Daily and Agent commands", async () => {
  await withTempDir((dir) => {
    const res = runCli(dir, ["--help"]);
    assert.ok(res.stdout.includes("Daily Commands:"));
    assert.ok(res.stdout.includes("Agent / Automation Commands:"));
    assert.ok(res.stdout.includes("sdd-ui                         Auto-launch"));
    assert.ok(res.stdout.includes("serve "));
    assert.ok(res.stdout.includes("view [dir]"));
  });
});

test("view <dir> prints a 1-line note when .sdd-ui/ already exists", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const skDir = setupSpecKitFeature(dir, "001-demo");
    runCli(dir, ["sync", skDir]);
    runCli(dir, ["approve", "US-1", "FR-001"]);

    const outDirView = path.join(dir, "dir-preview.html");
    const res = runCli(dir, ["view", "specs/001-demo", "--no-open", "-o", outDirView]);
    assert.ok(
      res.stderr.includes("does not reflect recorded approvals") &&
        res.stderr.includes("sdd-ui view"),
      res.stderr,
    );
  });
});

test("sync reports missing path and repo-relative hint instead of doc-add error", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    setupSpecKitFeature(dir, "001-demo");

    const typo = runCli(dir, ["sync", "specs/001-dmeo"], { check: false });
    assert.equal(typo.status, 1);
    assert.ok(typo.stderr.includes("Path not found: specs/001-dmeo"), typo.stderr);
    assert.ok(typo.stderr.includes("repository root"), typo.stderr);
    assert.ok(!typo.stderr.includes("doc add"), typo.stderr);

    const fromSub = runCli(path.join(dir, "specs"), ["sync", "001-demo"], { check: false });
    assert.equal(fromSub.status, 1);
    assert.ok(fromSub.stderr.includes("Path not found: 001-demo"), fromSub.stderr);
    assert.ok(fromSub.stderr.includes("repository root"), fromSub.stderr);
  });
});

test("view . inside a spec directory and viewing a directory outside cwd both succeed", async () => {
  await withTempDir((dir) => {
    const skDir = setupSpecKitFeature(dir, "001-one");
    const outDot = path.join(dir, "dot.html");
    runCli(skDir, ["view", ".", "--no-open", "-o", outDot]);
    const dotState = extractEmbeddedState(outDot);
    const dotUids = new Set(dotState.nodes.map((n) => n.uid));
    assert.ok(dotUids.has("US-1"));
    assert.ok(dotUids.has("FR-001"));
    assert.ok(dotUids.has("T001"));
    assert.ok(!existsSync(path.join(skDir, ".sdd-ui")));

    const otherCwd = path.join(dir, "other");
    mkdirSync(otherCwd, { recursive: true });
    const outOutside = path.join(dir, "outside.html");
    runCli(otherCwd, ["view", skDir, "--no-open", "-o", outOutside]);
    const outsideState = extractEmbeddedState(outOutside);
    assert.ok(outsideState.nodes.some((n) => n.uid === "FR-001"));
  });
});

test("no-arg sdd-ui fails when SDD_UI_STORE points to a nonexistent directory", async () => {
  await withTempDir((dir) => {
    setupSpecKitFeature(dir, "001-demo");
    const badStore = path.join(dir, "missing-store");
    const res = runCli(dir, [], { check: false, env: { SDD_UI_STORE: badStore } });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes("SDD_UI_STORE"), res.stderr);
  });
});
