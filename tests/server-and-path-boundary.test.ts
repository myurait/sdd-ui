import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import yaml from "yaml";

import { normalizeDocumentPath } from "../src/config.js";
import { SddUiError } from "../src/errors.js";
import { browserOpenCommand, buildUiState, createUiServer } from "../src/ui-server.js";
import { openProvenance } from "../src/provenance.js";
import { initTempRepo, runCli, withTempDir, withUiServer } from "./helpers.js";

function rawRequest(
  baseUrl: string,
  opts: { method?: string; path: string; headers: Record<string, string>; body?: string },
): Promise<{ status: number; body: string }> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: url.hostname,
        port: url.port,
        method: opts.method ?? "GET",
        path: opts.path,
        headers: opts.headers,
        setHost: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function writeSpec(dir: string, rel: string, lines: string[]): string {
  const file = path.join(dir, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, lines.join("\n"), "utf8");
  return file;
}

function setupProposedSpec(dir: string): void {
  initTempRepo(dir);
  writeSpec(dir, "docs/spec.md", ["### [FR-1] 検索", "社外秘の本文", ""]);
  runCli(dir, ["doc", "add", "docs/spec.md"]);
  runCli(dir, ["sync"]);
}

test("UI server rejects requests whose Host header is not the loopback address", async () => {
  await withTempDir(async (dir) => {
    setupProposedSpec(dir);
    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (baseUrl) => {
      const port = new URL(baseUrl).port;
      const evil = `evil.example:${port}`;

      for (const route of ["/", "/api/projects", "/api/state"]) {
        const res = await rawRequest(baseUrl, { path: route, headers: { Host: evil } });
        assert.equal(res.status, 403, `GET ${route} with foreign Host`);
        assert.ok(!res.body.includes("社外秘の本文"));
      }

      const approve = await rawRequest(baseUrl, {
        method: "POST",
        path: "/api/actions",
        headers: { Host: evil, Origin: `http://${evil}`, "Content-Type": "application/json" },
        body: JSON.stringify({ actions: [{ action: "approve", uid: "FR-1" }] }),
      });
      assert.equal(approve.status, 403);

      const sync = await rawRequest(baseUrl, {
        method: "POST",
        path: "/api/sync",
        headers: { Host: evil, Origin: `http://${evil}` },
      });
      assert.equal(sync.status, 403);
    });
    const state = buildUiState(openProvenance(path.join(dir, ".sdd-ui"), dir));
    assert.equal(state.nodes.find((n) => n.uid === "FR-1")?.status, "proposed");
  });
});

test("UI server accepts 127.0.0.1 and localhost Host headers on its own port", async () => {
  await withTempDir(async (dir) => {
    setupProposedSpec(dir);
    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (baseUrl) => {
      const port = new URL(baseUrl).port;
      for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
        const res = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: host } });
        assert.equal(res.status, 200, `Host ${host}`);
      }
      const otherPort = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: "127.0.0.1:1" } });
      assert.equal(otherPort.status, 403);
    });
  });
});

test("UI server answers a malformed Host header with an error and keeps serving", async () => {
  await withTempDir(async (dir) => {
    setupProposedSpec(dir);
    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (baseUrl) => {
      const bad = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: "a b" } });
      assert.ok(bad.status >= 400 && bad.status < 500, `status ${bad.status}`);
      const after = await rawRequest(baseUrl, { path: "/api/projects", headers: { Host: new URL(baseUrl).host } });
      assert.equal(after.status, 200);
    });
  });
});

test("static view escapes line separators and comment openers in embedded state", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    writeSpec(dir, "docs/spec.md", ["### [FR-1] 埋め込み", "行区切り \u2028 段落区切り \u2029 コメント <!--", ""]);
    runCli(dir, ["doc", "add", "docs/spec.md"]);
    runCli(dir, ["sync"]);
    const out = path.join(dir, "view.html");
    runCli(dir, ["view", "--no-open", "-o", out]);
    const html = readFileSync(out, "utf8");
    const start = html.indexOf("window.SDD_UI_EMBEDDED = ");
    const end = html.indexOf("</script>", start);
    const embedded = html.slice(start, end);
    assert.ok(!embedded.includes("<"), "no raw < inside embedded JSON");
    assert.ok(!embedded.includes("\u2028") && !embedded.includes("\u2029"));
  });
});

test("doc add rejects a symlink inside the repo that points outside it", async () => {
  await withTempDir((dir) => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    initTempRepo(repo);
    writeSpec(dir, "outside-secret.md", ["### [FR-9] 外部", "リポジトリ外の本文", ""]);
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    symlinkSync(path.join(dir, "outside-secret.md"), path.join(repo, "docs", "leak.md"));

    const rel = runCli(repo, ["doc", "add", "docs/leak.md"], { check: false });
    assert.equal(rel.status, 1);
    const abs = runCli(repo, ["doc", "add", path.join(repo, "docs", "leak.md")], { check: false });
    assert.equal(abs.status, 1);
  });
});

test("documents registered through an outside-pointing symlink are not read", async () => {
  await withTempDir((dir) => {
    const repo = path.join(dir, "repo");
    mkdirSync(repo);
    initTempRepo(repo);
    writeSpec(dir, "outside-secret.md", ["### [FR-9] 外部", "リポジトリ外の本文", ""]);
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    symlinkSync(path.join(dir, "outside-secret.md"), path.join(repo, "docs", "leak.md"));
    const cfgPath = path.join(repo, ".sdd-ui", "config.yml");
    const cfg = yaml.parse(readFileSync(cfgPath, "utf8")) as { documents: Array<{ path: string }> };
    cfg.documents.push({ path: "docs/leak.md" });
    writeFileSync(cfgPath, yaml.stringify(cfg), "utf8");

    const prov = openProvenance(path.join(repo, ".sdd-ui"), repo);
    assert.equal(prov.documentText("docs/leak.md"), null);
    const state = buildUiState(prov);
    assert.ok(!JSON.stringify(state).includes("リポジトリ外の本文"));
  });
});

test("symlinks that stay inside the repo remain usable", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    writeSpec(dir, "docs/real.md", ["### [FR-1] 内部", "本文", ""]);
    symlinkSync(path.join(dir, "docs", "real.md"), path.join(dir, "docs", "alias.md"));
    runCli(dir, ["doc", "add", "docs/alias.md"]);
    const prov = openProvenance(path.join(dir, ".sdd-ui"), dir);
    assert.ok(prov.documentText("docs/alias.md")?.includes("本文"));
  });
});

test("absolute paths through a symlinked directory resolve inside the repo", () => {
  const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), "sdd-ui-alias-")));
  try {
    const repo = path.join(base, "repo");
    mkdirSync(path.join(repo, "docs"), { recursive: true });
    writeFileSync(path.join(repo, "docs", "spec.md"), "### [FR-1] 本文\n", "utf8");
    const alias = path.join(base, "alias");
    symlinkSync(repo, alias, "dir");

    assert.equal(normalizeDocumentPath(path.join(alias, "docs", "spec.md"), repo), "docs/spec.md");
    assert.equal(normalizeDocumentPath(path.join(repo, "docs", "spec.md"), alias), "docs/spec.md");
    assert.equal(normalizeDocumentPath(path.join(alias, "docs", "new.md"), repo), "docs/new.md");
    assert.throws(() => normalizeDocumentPath(path.join(base, "other.md"), alias));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("browser launch on Windows does not go through the cmd shell", () => {
  const url = "file:///C:/work/R&D/^x%20y/.sdd-ui/.view/index.html";
  const [cmd, args] = browserOpenCommand("win32", url);
  assert.notEqual(path.win32.basename(cmd).toLowerCase().replace(/\.exe$/, ""), "cmd");
  assert.ok(path.win32.isAbsolute(cmd), `absolute path expected: ${cmd}`);
  assert.match(cmd, /System32\\rundll32\.exe$/i);
  assert.equal(args[args.length - 1], url);
  assert.deepEqual(browserOpenCommand("darwin", url), ["open", [url]]);
  assert.deepEqual(browserOpenCommand("linux", url), ["xdg-open", [url]]);
});

async function withAllowedHostServer<T>(
  dir: string,
  allowedHosts: string[],
  fn: (baseUrl: string) => Promise<T>,
): Promise<T> {
  const { server, host } = createUiServer({ store: path.join(dir, ".sdd-ui"), repo: dir, host: "127.0.0.1", allowedHosts });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    return await fn(`http://${host}:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("UI server accepts extra Host values given through allowedHosts (reverse proxy / Tailscale Serve)", async () => {
  await withTempDir(async (dir) => {
    setupProposedSpec(dir);
    await withAllowedHostServer(dir, ["Devbox.Example.ts.net", "proxy.local:8443"], async (baseUrl) => {
      const viaServe = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: "devbox.example.ts.net" } });
      assert.equal(viaServe.status, 200);
      const viaProxy = await rawRequest(baseUrl, { path: "/", headers: { Host: "proxy.local:8443" } });
      assert.equal(viaProxy.status, 200);
      const otherPort = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: "proxy.local:9999" } });
      assert.equal(otherPort.status, 403);
      const notListed = await rawRequest(baseUrl, { path: "/api/state", headers: { Host: "evil.example" } });
      assert.equal(notListed.status, 403);

      const approve = await rawRequest(baseUrl, {
        method: "POST",
        path: "/api/actions",
        headers: { Host: "devbox.example.ts.net", Origin: "https://devbox.example.ts.net", "Content-Type": "application/json" },
        body: JSON.stringify({ actions: [{ action: "approve", uid: "FR-1" }] }),
      });
      assert.equal(approve.status, 200);
    });
    const state = buildUiState(openProvenance(path.join(dir, ".sdd-ui"), dir));
    assert.equal(state.nodes.find((n) => n.uid === "FR-1")?.status, "active");
  });
});

test("UI server rejects malformed allowedHosts values and the CLI reports them", async () => {
  await withTempDir((dir) => {
    initTempRepo(dir);
    for (const bad of ["https://devbox.example.ts.net", "devbox/path", "two words", ""]) {
      assert.throws(
        () => createUiServer({ store: path.join(dir, ".sdd-ui"), repo: dir, allowedHosts: [bad] }),
        SddUiError,
        `value ${JSON.stringify(bad)}`,
      );
    }
    const res = runCli(dir, ["serve", "--no-open", "--port", "0", "--allow-host", "https://bad.example"], { check: false });
    assert.equal(res.status, 1);
    assert.ok(res.stderr.includes("--allow-host"), res.stderr);
  });
});

test("UI actions with an unknown action or missing uid are rejected before anything is saved", async () => {
  await withTempDir(async (dir) => {
    setupProposedSpec(dir);
    writeSpec(dir, "docs/second.md", ["### [FR-2] 二つ目", "本文", ""]);
    runCli(dir, ["doc", "add", "docs/second.md"]);
    runCli(dir, ["sync"]);
    await withUiServer(path.join(dir, ".sdd-ui"), dir, async (baseUrl) => {
      const host = new URL(baseUrl).host;
      const post = (actions: unknown) =>
        rawRequest(baseUrl, {
          method: "POST",
          path: "/api/actions",
          headers: { Host: host, Origin: `http://${host}`, "Content-Type": "application/json" },
          body: JSON.stringify({ actions }),
        });
      for (const actions of [
        [{ action: "aprove", uid: "FR-1" }],
        [{ action: "approve" }],
        [{ action: "approve", uid: "" }],
        ["approve"],
        [{ action: "approve", uid: "FR-2" }, { action: "aprove", uid: "FR-1" }],
      ]) {
        const res = await post(actions);
        assert.equal(res.status, 400, JSON.stringify(actions));
      }
    });
    const state = buildUiState(openProvenance(path.join(dir, ".sdd-ui"), dir));
    for (const uid of ["FR-1", "FR-2"]) {
      assert.equal(state.nodes.find((n) => n.uid === uid)?.status, "proposed", uid);
    }
  });
});
