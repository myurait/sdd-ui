import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";

import { SddUiError } from "./errors.js";

export const CONFIG_FILE = "config.yml";
export const SCHEMA = 3;
export const OLD_SCHEMA_MESSAGE =
  "保存場所のスキーマが古い（v3 未満）です。sdd-ui init で作り直すか移行してください";

export interface DocumentEntry {
  path: string;
}

export interface StoreConfig {
  schema: number;
  tool_version?: string;
  baseline_commit: string | null;
  documents: DocumentEntry[];
  [key: string]: unknown;
}

export function loadConfig(store: string): StoreConfig {
  const filePath = path.join(store, CONFIG_FILE);
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new SddUiError(`設定ファイルがありません: ${filePath}（sdd-ui init で作成してください）`);
  }
  let raw: unknown;
  try {
    raw = yaml.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new SddUiError(`設定ファイルの形式が不正です: ${filePath} (${(err as Error).message})`);
  }
  const config = (raw ?? {}) as Record<string, unknown>;
  if (typeof config !== "object" || Array.isArray(config)) {
    throw new SddUiError(`設定ファイルの形式が不正です: ${filePath}`);
  }
  if (!Array.isArray(config.documents)) {
    config.documents = [];
  }
  if (!("baseline_commit" in config)) {
    config.baseline_commit = null;
  }
  return config as StoreConfig;
}

export function checkSchema(store: string): void {
  const cfg = loadConfig(store);
  if (cfg.schema !== SCHEMA) {
    throw new SddUiError(OLD_SCHEMA_MESSAGE);
  }
}

export function saveConfig(store: string, config: StoreConfig): void {
  const text = yaml.stringify(config, { lineWidth: 0 });
  writeFileSync(path.join(store, CONFIG_FILE), text, "utf8");
}

export function realpathNearest(p: string): string {
  const resolved = path.resolve(p);
  const rest: string[] = [];
  let cur = resolved;
  for (;;) {
    try {
      return path.join(realpathSync(cur), ...rest);
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      rest.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

export function isInsideRealPath(target: string, root: string): boolean {
  const rel = path.relative(realpathNearest(root), realpathNearest(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Normalize a document path to a POSIX relative path within the repository root.
 * Rejects paths outside the repository or traversing with `..`.
 */
export function normalizeDocumentPath(value: string, repo: string): string {
  const repoReal = realpathNearest(repo);
  let rel: string;
  if (path.isAbsolute(value)) {
    const lexical = path.join(realpathNearest(path.dirname(value)), path.basename(value));
    rel = path.relative(repoReal, lexical);
    if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new SddUiError(`文書がリポジトリの外にあります: ${value}`);
    }
  } else {
    rel = value;
  }
  const posixRaw = rel.replace(/\\/g, "/");
  const rawParts = posixRaw.split("/").filter((p) => p.length > 0);
  if (rawParts.includes("..")) {
    throw new SddUiError(`文書のパスが不正です: ${value}`);
  }
  const normalized = path.posix.normalize(posixRaw).replace(/\/+$/, "");
  if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new SddUiError(`文書のパスが不正です: ${value}`);
  }
  if (!isInsideRealPath(path.join(repoReal, normalized), repoReal)) {
    throw new SddUiError(`文書がリポジトリの外にあります: ${value}`);
  }
  return normalized;
}

export function findDocumentEntry(config: StoreConfig, docPath: string): DocumentEntry {
  for (const entry of config.documents) {
    if (entry.path === docPath) {
      return entry;
    }
  }
  throw new SddUiError(`文書が登録されていません: ${docPath}（sdd-ui doc add で登録してください）`);
}
