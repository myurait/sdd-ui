import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import yaml from "yaml";

import { initTempRepo, parseJson, runCli, withTempDir } from "./helpers.js";

test("init creates clean v3 sidecar layout without Doorstop artifacts", async () => {
  await withTempDir((dir) => {
    const repo = path.join(dir, "fresh");
    mkdirSync(repo);
    runCli(repo, ["init"]);
    const store = path.join(repo, ".sdd-ui");
    assert.ok(statSync(path.join(store, "config.yml")).isFile());
    assert.ok(statSync(path.join(store, "nodes")).isDirectory());
    assert.ok(statSync(path.join(store, "log")).isDirectory());
    assert.ok(statSync(path.join(store, "proposals")).isDirectory());
    assert.ok(!existsSync(path.join(store, "QA")));
    assert.ok(!existsSync(path.join(store, "ST")));
    const cfg = yaml.parse(readFileSync(path.join(store, "config.yml"), "utf8")) as {
      schema: number;
    };
    assert.equal(cfg.schema, 3);
    assert.ok(
      readFileSync(path.join(repo, ".gitattributes"), "utf8").includes(
        ".sdd-ui/** linguist-generated=true",
      ),
    );
  });
});

test("four-state lifecycle and strict check gating", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(doc, "# Spec\n", "utf8");
    runCli(dir, ["doc", "add", "docs/spec.md"]);

    const reqUid = runCli(dir, [
      "answer",
      "--origin",
      "一次回答",
      "--text",
      "検索はタスク単位とする",
    ]).stdout.trim();

    const frUid = runCli(dir, [
      "register",
      "--doc",
      "docs/spec.md",
      "--origin",
      "整理",
      "--text",
      "FR1: 検索はタスク単位",
      "--parent",
      reqUid,
      "--uid",
      "FR1",
    ]).stdout.trim();
    assert.equal(frUid, "FR1");

    const hypUid = runCli(dir, [
      "register",
      "--doc",
      "docs/spec.md",
      "--origin",
      "補完",
      "--text",
      "レート制限は60req/minとする",
      "--parent",
      "FR1",
      "--uid",
      "SPEC-rate",
    ]).stdout.trim();

    const nodeYaml = yaml.parse(
      readFileSync(path.join(dir, ".sdd-ui/nodes/FR1.yml"), "utf8"),
    ) as Record<string, unknown>;
    assert.ok(!("parents_approved" in nodeYaml));
    assert.equal(nodeYaml.status, "active");

    const hypYaml = yaml.parse(
      readFileSync(path.join(dir, ".sdd-ui/nodes/SPEC-rate.yml"), "utf8"),
    ) as Record<string, unknown>;
    assert.equal(hypYaml.status, "proposed");

    const res = runCli(dir, ["check", "--strict", "--json"], { check: false });
    assert.equal(res.status, 2);
    assert.equal(parseJson<{ gate_blocked: boolean }>(res).gate_blocked, true);

    runCli(dir, ["approve", hypUid, "--reason", "妥当なため採用"]);
    const res2 = runCli(dir, ["check", "--strict", "--json"]);
    assert.equal(res2.status, 0);
    assert.equal(parseJson<{ gate_blocked: boolean }>(res2).gate_blocked, false);
  });
});

test("rebind replaces discarded parent without UID cascade and prevents cycles", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const root = runCli(dir, ["answer", "--origin", "一次回答", "--text", "主キー方針"]).stdout.trim();
    const doc = path.join(dir, "docs", "rules.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(doc, "# Rules\n", "utf8");
    runCli(dir, ["doc", "add", "docs/rules.md"]);

    const oldP = runCli(dir, [
      "register",
      "--doc",
      "docs/rules.md",
      "--origin",
      "整理",
      "--text",
      "連番キー",
      "--parent",
      root,
      "--uid",
      "SPEC-seq",
    ]).stdout.trim();
    const newP = runCli(dir, [
      "register",
      "--doc",
      "docs/rules.md",
      "--origin",
      "整理",
      "--text",
      "ULIDキー",
      "--parent",
      root,
      "--uid",
      "SPEC-uuid",
    ]).stdout.trim();
    const child = runCli(dir, [
      "register",
      "--doc",
      "docs/rules.md",
      "--origin",
      "整理",
      "--text",
      "API URLに主キーを使う",
      "--parent",
      oldP,
      "--uid",
      "SPEC-url",
    ]).stdout.trim();

    runCli(dir, ["discard", oldP, "--replaced-by", newP, "--reason", "ULIDへ移行"]);
    const chk = parseJson<{ marks: Array<{ uid: string; reasons: Array<{ cause: string }> }> }>(
      runCli(dir, ["check", "--json"]),
    );
    assert.equal(chk.marks.length, 1);
    assert.equal(chk.marks[0].uid, child);
    assert.equal(chk.marks[0].reasons[0].cause, "parent_discarded");

    const bad = runCli(dir, ["revalidate", child], { check: false });
    assert.equal(bad.status, 1);

    runCli(dir, ["rebind", child, "--parent", newP, "--reason", "ULIDでも成立"]);
    const chk2 = parseJson<{ marks: unknown[] }>(runCli(dir, ["check", "--json"]));
    assert.deepEqual(chk2.marks, []);

    const grand = runCli(dir, [
      "register",
      "--doc",
      "docs/rules.md",
      "--origin",
      "整理",
      "--text",
      "下位仕様",
      "--parent",
      child,
      "--uid",
      "SPEC-grand",
    ]).stdout.trim();
    const cyc = runCli(dir, ["rebind", child, "--parent", grand], { check: false });
    assert.equal(cyc.status, 1);
  });
});

test("answer --replaces discards old answer and invalidates children", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    const q = runCli(dir, ["ask", "--text", "表示形式は？"]).stdout.trim();
    const a1 = runCli(dir, ["answer", "--origin", "承認", "--to", q, "--text", "A"]).stdout.trim();
    const doc = path.join(dir, "docs", "spec.md");
    mkdirSync(path.dirname(doc), { recursive: true });
    writeFileSync(doc, "# Spec\n", "utf8");
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    const br = runCli(dir, [
      "register",
      "--doc",
      "docs/spec.md",
      "--origin",
      "整理",
      "--text",
      "Aに基づくルール",
      "--parent",
      a1,
      "--uid",
      "BR1",
    ]).stdout.trim();

    const qData = yaml.parse(
      readFileSync(path.join(dir, `.sdd-ui/nodes/${q}.yml`), "utf8"),
    ) as { status: string };
    assert.equal(qData.status, "active");

    const a2 = runCli(dir, [
      "answer",
      "--origin",
      "承認",
      "--to",
      q,
      "--text",
      "B",
      "--replaces",
      a1,
    ]).stdout.trim();
    const chk = parseJson<{ marks: Array<{ uid: string; reasons: Array<{ cause: string }> }> }>(
      runCli(dir, ["check", "--json"]),
    );
    assert.deepEqual(
      chk.marks.map((m) => m.uid),
      [br],
    );
    assert.equal(chk.marks[0].reasons[0].cause, "parent_discarded");

    runCli(dir, ["rebind", br, "--parent", a2]);
    assert.deepEqual(parseJson<{ marks: unknown[] }>(runCli(dir, ["check", "--json"])).marks, []);
  });
});
