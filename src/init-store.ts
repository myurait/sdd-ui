import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { CONFIG_FILE, SCHEMA } from "./config.js";
import { splitLines } from "./text-utils.js";
import { TOOL_VERSION } from "./vocab.js";

export const NODES_DIR = "nodes";
export const PROPOSALS_DIR = "proposals";
export const LOG_DIR = "log";

const INITIAL_CONFIG = `schema: ${SCHEMA}
tool_version: "${TOOL_VERSION}"
baseline_commit: null
documents: []
`;

function relativeToRepo(repo: string, store: string): string | null {
  const rel = path.relative(path.resolve(repo), path.resolve(store));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return null;
  }
  return rel.replace(/\\/g, "/");
}

function addMissingLines(filePath: string, wanted: string[]): boolean {
  const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const present = new Set(splitLines(existing));
  const missing = wanted.filter((line) => !present.has(line));
  if (missing.length === 0) return false;
  const prefix = existing && !existing.endsWith("\n") ? `${existing}\n` : existing;
  writeFileSync(filePath, `${prefix}${missing.join("\n")}\n`, "utf8");
  return true;
}

/**
 * Initialize `.sdd-ui/` store layout. Never overwrites existing files.
 */
export function initStore(store: string, repo?: string | null): string[] {
  const storePath = path.resolve(store);
  const created: string[] = [];
  mkdirSync(storePath, { recursive: true });

  const configPath = path.join(storePath, CONFIG_FILE);
  if (!existsSync(configPath)) {
    writeFileSync(configPath, INITIAL_CONFIG, "utf8");
    created.push(CONFIG_FILE);
  }

  for (const dirname of [NODES_DIR, LOG_DIR, PROPOSALS_DIR]) {
    const dir = path.join(storePath, dirname);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      mkdirSync(dir, { recursive: true });
      created.push(`${dirname}/`);
    }
  }

  const repoPath = repo ? path.resolve(repo) : path.dirname(storePath);
  const rel = relativeToRepo(repoPath, storePath);
  if (rel !== null) {
    const ignored = [`${rel}/.clone-id`, `${rel}/.view/`, `${rel}/proposals/`];
    if (addMissingLines(path.join(repoPath, ".gitignore"), ignored)) {
      created.push(".gitignore");
    }
    if (addMissingLines(path.join(repoPath, ".gitattributes"), [`${rel}/** linguist-generated=true`])) {
      created.push(".gitattributes");
    }
  }
  return created;
}
