import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { initStore } from "../src/init-store.js";
import { Provenance } from "../src/provenance.js";
import { createUiServer } from "../src/ui-server.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, "..", "..");
export const CLI_DIST = path.join(REPO_ROOT, "dist", "cli.js");

export interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

export function withTempDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "sdd-ui-test-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(cleanup);
}

export function initTempRepo(dir: string): Provenance {
  const store = path.join(dir, ".sdd-ui");
  initStore(store, dir);
  return new Provenance(store, dir);
}

export function runCli(
  cwd: string,
  args: string[],
  opts: { check?: boolean; env?: Record<string, string | undefined> } = {},
): CliResult {
  const check = opts.check ?? true;
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.SDD_UI_STORE;
  Object.assign(env, opts.env ?? {});
  const res: SpawnSyncReturns<string> = spawnSync(process.execPath, [CLI_DIST, ...args], {
    cwd,
    env,
    encoding: "utf8",
  });
  const out: CliResult = {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
  if (check && out.status !== 0) {
    assert.fail(
      `sdd-ui ${args.join(" ")} failed (exit ${out.status}):\nSTDOUT:\n${out.stdout}\nSTDERR:\n${out.stderr}`,
    );
  }
  return out;
}

export function parseJson<T = Record<string, unknown>>(res: CliResult): T {
  return JSON.parse(res.stdout) as T;
}

export async function withUiServer<T>(
  store: string,
  repo: string,
  fn: (baseUrl: string, server: http.Server) => Promise<T>,
): Promise<T> {
  const { server, host } = createUiServer({ store, repo, host: "127.0.0.1" });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://${host}:${addr.port}`;
  try {
    return await fn(baseUrl, server);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

export async function httpJson<T = Record<string, unknown>>(
  url: string,
  opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  let body: string | undefined;
  if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    if (!("Content-Type" in headers) && !("content-type" in headers)) {
      headers["Content-Type"] = "application/json";
    }
  }
  const resp = await fetch(url, {
    method: opts.method ?? "GET",
    headers,
    body,
  });
  const data = (await resp.json()) as T;
  return { status: resp.status, data };
}
