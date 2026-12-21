import { statSync } from "node:fs";
import path from "node:path";

import { SddUiError } from "./errors.js";

export const STORE_DIRNAME = ".sdd-ui";
export const STORE_ENV = "SDD_UI_STORE";

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function existingStore(target: string, source: string): string {
  if (!isDir(target)) {
    throw new SddUiError(`${source} で指定されたノードの保存場所がありません: ${target}`);
  }
  return path.resolve(target);
}

/**
 * Resolve `.sdd-ui/` store directory from explicit `--store`, `SDD_UI_STORE` env var, or nearest parent directory.
 */
export function findStore(
  explicit?: string | null,
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  if (explicit) {
    return existingStore(explicit, "--store");
  }
  const envVal = env[STORE_ENV];
  if (envVal) {
    return existingStore(envVal, STORE_ENV);
  }
  let dir = path.resolve(cwd);
  while (true) {
    const candidate = path.join(dir, STORE_DIRNAME);
    if (isDir(candidate)) {
      return path.resolve(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new SddUiError(
    `ノードの保存場所（${STORE_DIRNAME}/）が見つかりません。sdd-ui init で作るか、--store か環境変数 ${STORE_ENV} で指定してください。`,
  );
}

/**
 * Target store directory for `sdd-ui init`.
 */
export function targetStore(
  explicit?: string | null,
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): string {
  if (explicit) {
    return path.resolve(explicit);
  }
  const envVal = env[STORE_ENV];
  if (envVal) {
    return path.resolve(envVal);
  }
  return path.resolve(cwd, STORE_DIRNAME);
}
