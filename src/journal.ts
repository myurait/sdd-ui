import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { LOG_DIR } from "./init-store.js";
import { compareStrings, splitLines } from "./text-utils.js";

export { LOG_DIR };
export const CLONE_ID_FILE = ".clone-id";

export interface JournalParentEntry {
  uid: string;
  role: string;
  text: string;
  fingerprint: string;
}

export interface JournalRow {
  ts: string;
  clone: string;
  op: string;
  uid: string;
  actor: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  parents: JournalParentEntry[];
  ref: unknown;
  reason?: string;
  ai_recommended?: string;
  override?: boolean;
}

export function timestampMs(): string {
  return new Date().toISOString();
}

export function recordedAt(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function cloneLabel(store: string): string {
  const filePath = path.join(store, CLONE_ID_FILE);
  let clone = existsSync(filePath) && statSync(filePath).isFile() ? readFileSync(filePath, "utf8").trim() : "";
  if (!clone) {
    clone = randomBytes(4).toString("hex");
    writeFileSync(filePath, `${clone}\n`, "utf8");
  }
  const host = os.hostname().replace(/[^A-Za-z0-9-]/g, "-").replace(/^-+|-+$/g, "") || "host";
  return `${host}-${clone}`;
}

export interface AppendJournalOptions {
  store: string;
  op: string;
  uid: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  parents?: JournalParentEntry[];
  ref?: unknown;
  reason?: string | null;
  actor?: string;
  aiRecommended?: string | null;
}

export function appendJournal(opts: AppendJournalOptions): void {
  const label = cloneLabel(opts.store);
  const row: JournalRow = {
    ts: timestampMs(),
    clone: label,
    op: opts.op,
    uid: opts.uid,
    actor: opts.actor ?? "tool",
    before: opts.before,
    after: opts.after,
    parents: opts.parents ?? [],
    ref: opts.ref ?? null,
  };
  if (opts.reason !== undefined && opts.reason !== null) {
    row.reason = opts.reason;
  }
  if (opts.aiRecommended) {
    row.ai_recommended = opts.aiRecommended;
    row.override = true;
  }
  const logDir = path.join(opts.store, LOG_DIR);
  mkdirSync(logDir, { recursive: true });
  appendFileSync(path.join(logDir, `${label}.jsonl`), `${JSON.stringify(row)}\n`, "utf8");
}

export function readAllJournal(store: string): JournalRow[] {
  const rows: JournalRow[] = [];
  const logDir = path.join(store, LOG_DIR);
  if (!existsSync(logDir) || !statSync(logDir).isDirectory()) {
    return rows;
  }
  const files = readdirSync(logDir)
    .filter((f) => f.endsWith(".jsonl"))
    .sort(compareStrings);
  for (const name of files) {
    const content = readFileSync(path.join(logDir, name), "utf8");
    for (const line of splitLines(content)) {
      if (line.trim()) {
        rows.push(JSON.parse(line) as JournalRow);
      }
    }
  }
  rows.sort((a, b) => compareStrings(a.ts, b.ts));
  return rows;
}
