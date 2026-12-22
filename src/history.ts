import { spawnSync } from "node:child_process";

import { SddUiError } from "./errors.js";

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/;
const COMMIT_RE = /^[0-9a-f]{7,64}$/;

export function isCommitHash(value: unknown): value is string {
  return typeof value === "string" && COMMIT_RE.test(value);
}

function formatUtcSeconds(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function isValidCalendarDate(y: number, m: number, d: number): boolean {
  const probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

/**
 * Parse an ISO 8601 date (`YYYY-MM-DD`) or datetime into UTC `YYYY-MM-DDTHH:MM:SSZ`.
 */
export function parseSaidAt(value: string): string {
  const text = String(value).trim();
  const dateMatch = DATE_ONLY_RE.exec(text);
  if (dateMatch) {
    const y = Number(dateMatch[1]);
    const m = Number(dateMatch[2]);
    const d = Number(dateMatch[3]);
    if (!isValidCalendarDate(y, m, d)) {
      throw new SddUiError(`--said-at は ISO 8601 の日付か日時で指定してください: ${value}`);
    }
    const localEndOfDay = new Date(y, m - 1, d, 23, 59, 59);
    return formatUtcSeconds(localEndOfDay);
  }

  const dtMatch = ISO_DATETIME_RE.exec(text);
  if (!dtMatch) {
    throw new SddUiError(`--said-at は ISO 8601 の日付か日時で指定してください: ${value}`);
  }
  const y = Number(dtMatch[1]);
  const m = Number(dtMatch[2]);
  const d = Number(dtMatch[3]);
  const hh = Number(dtMatch[4]);
  const mm = Number(dtMatch[5]);
  const ss = dtMatch[6] ? Number(dtMatch[6]) : 0;
  if (!isValidCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) {
    throw new SddUiError(`--said-at は ISO 8601 の日付か日時で指定してください: ${value}`);
  }
  const tz = dtMatch[8];
  let parsed: Date;
  if (tz) {
    const normTz = tz === "Z" ? "Z" : tz.includes(":") ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
    const iso = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}T${dtMatch[4]}:${dtMatch[5]}:${dtMatch[6] ?? "00"}${normTz}`;
    parsed = new Date(iso);
  } else {
    parsed = new Date(y, m - 1, d, hh, mm, ss);
  }
  if (Number.isNaN(parsed.getTime())) {
    throw new SddUiError(`--said-at は ISO 8601 の日付か日時で指定してください: ${value}`);
  }
  return formatUtcSeconds(parsed);
}

/**
 * Run a git command in `repo` and return stdout as UTF-8 text, or `null` on failure.
 */
export function git(repo: string, ...args: string[]): string | null {
  const res = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? "";
}

/**
 * Run a git command in `repo` and return stdout as raw Buffer, or `null` on failure.
 */
export function gitBuffer(repo: string, ...args: string[]): Buffer | null {
  const res = spawnSync("git", ["-C", repo, ...args]);
  if (res.error || res.status !== 0) return null;
  return res.stdout ?? Buffer.alloc(0);
}

export function resolveCommit(repo: string, name: string): string | null {
  if (name.startsWith("-")) return null;
  const out = git(repo, "rev-parse", "--verify", "--quiet", `${name}^{commit}`);
  if (out === null) return null;
  const trimmed = out.trim();
  return trimmed || null;
}

export function fileAt(repo: string, commit: string, filePath: string): string | null {
  if (!isCommitHash(commit)) return null;
  return git(repo, "show", `${commit}:./${filePath}`);
}
