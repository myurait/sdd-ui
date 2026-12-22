import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { adoptUnparented } from "./adopt.js";
import { importRecord } from "./aidlc.js";
import { SddUiError } from "./errors.js";
import { initStore } from "./init-store.js";
import { openProvenance } from "./provenance.js";
import { importSdd } from "./sdd.js";
import { STORE_DIRNAME } from "./store.js";
import { syncDocuments } from "./sync.js";
import { compareStrings } from "./text-utils.js";
import { exportStaticHtml } from "./ui-server.js";

export interface DiscoveredTargets {
  aidlc: string[];
  sdd: string[];
}

function isDir(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function subdirs(dir: string): string[] {
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith(".") && isDir(path.join(dir, name)))
    .sort(compareStrings)
    .map((name) => path.join(dir, name));
}

function looksLikeAidlcRecord(dir: string): boolean {
  return (
    isDir(path.join(dir, "ideation")) ||
    isDir(path.join(dir, "inception")) ||
    isDir(path.join(dir, "construction"))
  );
}

/**
 * Auto-discover AI-DLC, Kiro / cc-sdd, and GitHub Spec Kit directories under `repo`
 * without requiring `.sdd-ui/` initialization.
 */
export function discoverSddTargets(repo: string): DiscoveredTargets {
  const root = path.resolve(repo);
  const aidlc: string[] = [];
  const sdd: string[] = [];

  // 1. AI-DLC 2.x: aidlc/spaces/<space>/intents/<intent>/
  const spacesRoot = path.join(root, "aidlc", "spaces");
  for (const spaceDir of subdirs(spacesRoot)) {
    const intentsDir = path.join(spaceDir, "intents");
    for (const intentDir of subdirs(intentsDir)) {
      if (looksLikeAidlcRecord(intentDir)) {
        aidlc.push(intentDir);
      }
    }
  }

  // 2. AI-DLC v1: aidlc-docs/
  const aidlcDocs = path.join(root, "aidlc-docs");
  if (looksLikeAidlcRecord(aidlcDocs)) {
    aidlc.push(aidlcDocs);
  }

  // 3. Kiro / cc-sdd: .kiro/specs/<feature>/
  const kiroRoot = path.join(root, ".kiro", "specs");
  for (const featureDir of subdirs(kiroRoot)) {
    if (isFile(path.join(featureDir, "requirements.md"))) {
      sdd.push(featureDir);
    }
  }

  // 4. GitHub Spec Kit: specs/<feature>/
  const speckitRoot = path.join(root, "specs");
  for (const featureDir of subdirs(speckitRoot)) {
    if (isFile(path.join(featureDir, "spec.md"))) {
      sdd.push(featureDir);
    }
  }

  return { aidlc, sdd };
}

/**
 * Generate a standalone HTML view directly from an uninitialized AI-DLC / Kiro / Spec Kit
 * repository using a temporary sidecar store. Leaves the target repository completely untouched.
 */
export function exportZeroConfigHtml(
  repo: string,
  opts: { outPath?: string | null; openBrowser?: boolean } = {},
): { outFile: string; targets: DiscoveredTargets } {
  const repoPath = path.resolve(repo);
  const targets = discoverSddTargets(repoPath);
  if (targets.aidlc.length === 0 && targets.sdd.length === 0) {
    throw new SddUiError(
      `ノードの保存場所（${STORE_DIRNAME}/）も AI-DLC / Kiro / Spec Kit の仕様ディレクトリも見つかりません: ${repoPath}（sdd-ui init で初期化するか、仕様リポジトリ直下で実行してください）`,
    );
  }

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "sdd-ui-view-"));
  const tmpStore = path.join(tmpRoot, STORE_DIRNAME);
  try {
    initStore(tmpStore, repoPath);
    const prov = openProvenance(tmpStore, repoPath);
    for (const recordDir of targets.aidlc) {
      importRecord(prov, recordDir);
    }
    for (const sddDir of targets.sdd) {
      importSdd(prov, sddDir);
    }
    if (targets.aidlc.length > 0) {
      syncDocuments(prov);
    }
    adoptUnparented(prov);

    const safeName =
      (path.basename(repoPath) || "spec")
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "spec";
    const targetOut = opts.outPath
      ? path.resolve(opts.outPath)
      : path.join(os.tmpdir(), `sdd-ui-${safeName}.html`);

    const outFile = exportStaticHtml(tmpStore, repoPath, {
      outPath: targetOut,
      openBrowser: opts.openBrowser,
    });
    return { outFile, targets };
  } finally {
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
