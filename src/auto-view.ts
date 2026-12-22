import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";

import { adoptUnparented } from "./adopt.js";
import { importRecord } from "./aidlc.js";
import { isInsideRealPath } from "./config.js";
import { SddUiError } from "./errors.js";
import { initStore } from "./init-store.js";
import { openProvenance, type Provenance } from "./provenance.js";
import { importSdd } from "./sdd.js";
import { STORE_DIRNAME } from "./store.js";
import { syncDocuments } from "./sync.js";
import { compareStrings } from "./text-utils.js";
import { exportStaticHtml } from "./ui-server.js";

export type SyncFormat = "aidlc" | "kiro" | "speckit";

export const SYNC_FORMATS: readonly SyncFormat[] = ["aidlc", "kiro", "speckit"] as const;

const FORMAT_LABELS: Record<SyncFormat, string> = {
  aidlc: "AI-DLC",
  kiro: "Kiro",
  speckit: "Spec Kit",
};

export interface DiscoveredTarget {
  format: SyncFormat;
  dir: string;
  rel: string;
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

export function parseSyncFormat(raw?: string | null): SyncFormat | null {
  if (!raw) return null;
  const norm = raw.trim().toLowerCase();
  if (norm === "aidlc" || norm === "kiro" || norm === "speckit") {
    return norm;
  }
  throw new SddUiError(
    `Invalid --format value: ${raw}. Expected one of: ${SYNC_FORMATS.join(", ")}.`,
  );
}

/**
 * Determine the SDD format of a single target directory.
 * Fails loudly when ambiguous rather than guessing with hidden precedence.
 */
export function detectDirectoryFormat(
  dir: string,
  explicitFormat?: SyncFormat | null,
): SyncFormat {
  const root = path.resolve(dir);
  if (!isDir(root)) {
    throw new SddUiError(`Specification directory not found: ${dir}`);
  }
  if (explicitFormat) {
    return explicitFormat;
  }
  const matches: SyncFormat[] = [];
  if (looksLikeAidlcRecord(root)) {
    matches.push("aidlc");
  }
  if (isFile(path.join(root, "spec.md"))) {
    matches.push("speckit");
  }
  if (isFile(path.join(root, "requirements.md"))) {
    matches.push("kiro");
  }
  if (matches.length === 0) {
    throw new SddUiError(
      `Could not detect an AI-DLC, Kiro, or Spec Kit structure in: ${dir}. Pass --format aidlc|kiro|speckit if needed.`,
    );
  }
  if (matches.length > 1) {
    throw new SddUiError(
      `Ambiguous specification directory (matches: ${matches.join(", ")}): ${dir}. Specify --format aidlc|kiro|speckit explicitly.`,
    );
  }
  return matches[0];
}

/**
 * Import and sync a single AI-DLC, Kiro, or GitHub Spec Kit directory into `prov`.
 */
export function syncDirectory(
  prov: Provenance,
  dir: string,
  explicitFormat?: SyncFormat | null,
): string[] {
  const root = path.resolve(dir);
  const fmt = detectDirectoryFormat(root, explicitFormat);
  if (fmt === "aidlc") {
    const importLines = importRecord(prov, root);
    const syncLines = syncDocuments(prov);
    return [...importLines, ...syncLines];
  }
  return importSdd(prov, root, fmt);
}

/**
 * Auto-discover AI-DLC, Kiro / cc-sdd, and GitHub Spec Kit directories under `repo`
 * without requiring `.sdd-ui/` initialization.
 */
export function discoverSddTargets(repo: string): DiscoveredTarget[] {
  const root = path.resolve(repo);
  const targets: DiscoveredTarget[] = [];
  const push = (format: SyncFormat, dir: string): void => {
    const rel = path.relative(root, dir).replace(/\\/g, "/") || ".";
    targets.push({ format, dir, rel });
  };

  // 1. AI-DLC 2.x: aidlc/spaces/<space>/intents/<intent>/
  const spacesRoot = path.join(root, "aidlc", "spaces");
  for (const spaceDir of subdirs(spacesRoot)) {
    const intentsDir = path.join(spaceDir, "intents");
    for (const intentDir of subdirs(intentsDir)) {
      if (looksLikeAidlcRecord(intentDir)) {
        push("aidlc", intentDir);
      }
    }
  }

  // 2. AI-DLC v1: aidlc-docs/
  const aidlcDocs = path.join(root, "aidlc-docs");
  if (looksLikeAidlcRecord(aidlcDocs)) {
    push("aidlc", aidlcDocs);
  }

  // 3. Kiro / cc-sdd: .kiro/specs/<feature>/
  const kiroRoot = path.join(root, ".kiro", "specs");
  for (const featureDir of subdirs(kiroRoot)) {
    if (isFile(path.join(featureDir, "requirements.md"))) {
      push("kiro", featureDir);
    }
  }

  // 4. GitHub Spec Kit: specs/<feature>/
  const speckitRoot = path.join(root, "specs");
  for (const featureDir of subdirs(speckitRoot)) {
    if (isFile(path.join(featureDir, "spec.md"))) {
      push("speckit", featureDir);
    }
  }

  return targets;
}

export function formatTargetList(targets: readonly DiscoveredTarget[]): string {
  return targets
    .map((t, i) => `  ${i + 1}) [${FORMAT_LABELS[t.format]}] ${t.rel}`)
    .join("\n");
}

async function promptTargetSelection(targets: readonly DiscoveredTarget[]): Promise<number | null> {
  process.stdout.write("Multiple specification directories found. Select one to view:\n");
  process.stdout.write(`${formatTargetList(targets)}\n`);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`Enter number (1-${targets.length}): `);
    const num = Number(answer.trim());
    if (!Number.isInteger(num) || num < 1 || num > targets.length) {
      return null;
    }
    return num - 1;
  } finally {
    rl.close();
  }
}

export async function resolveZeroConfigTarget(
  repo: string,
  opts: {
    explicitDir?: string | null;
    format?: SyncFormat | null;
    interactive?: boolean;
    promptChoice?: (targets: readonly DiscoveredTarget[]) => Promise<number | null>;
  } = {},
): Promise<DiscoveredTarget> {
  const repoPath = path.resolve(repo);
  if (opts.explicitDir) {
    const resolved = path.resolve(repoPath, opts.explicitDir);
    const fmt = detectDirectoryFormat(resolved, opts.format);
    const rel = path.relative(repoPath, resolved).replace(/\\/g, "/") || ".";
    return { format: fmt, dir: resolved, rel };
  }

  const allTargets = discoverSddTargets(repoPath);
  const targets = opts.format
    ? allTargets.filter((t) => t.format === opts.format)
    : allTargets;

  if (targets.length === 0) {
    throw new SddUiError(
      `No ${STORE_DIRNAME}/ store or AI-DLC / Kiro / Spec Kit directory found in: ${repoPath}. Run 'sdd-ui init' or pass a spec directory to 'sdd-ui view <dir>'.`,
    );
  }
  if (targets.length === 1) {
    return targets[0];
  }

  const isInteractive =
    opts.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  if (isInteractive || opts.promptChoice) {
    const pick = opts.promptChoice
      ? await opts.promptChoice(targets)
      : await promptTargetSelection(targets);
    if (pick === null || pick < 0 || pick >= targets.length) {
      throw new SddUiError(
        `Selection cancelled or invalid. Run 'sdd-ui view <dir>' to specify a target directly.`,
      );
    }
    return targets[pick];
  }

  throw new SddUiError(
    `Multiple specification directories found:\n${formatTargetList(targets)}\nRun 'sdd-ui view <dir>' to choose one explicitly.`,
  );
}

/**
 * Generate a standalone HTML view directly from an uninitialized AI-DLC / Kiro / Spec Kit
 * repository using a temporary sidecar store. Leaves the target repository completely untouched.
 */
export async function exportZeroConfigHtml(
  repo: string,
  opts: {
    explicitDir?: string | null;
    format?: SyncFormat | null;
    outPath?: string | null;
    openBrowser?: boolean;
    interactive?: boolean;
    promptChoice?: (targets: readonly DiscoveredTarget[]) => Promise<number | null>;
  } = {},
): Promise<{ outFile: string; target: DiscoveredTarget }> {
  const repoPath = path.resolve(repo);
  const target = await resolveZeroConfigTarget(repoPath, opts);
  const effectiveRepo = isInsideRealPath(target.dir, repoPath)
    ? repoPath
    : path.dirname(target.dir);

  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "sdd-ui-view-"));
  const tmpStore = path.join(tmpRoot, STORE_DIRNAME);
  try {
    initStore(tmpStore, effectiveRepo);
    const prov = openProvenance(tmpStore, effectiveRepo);
    syncDirectory(prov, target.dir, target.format);
    adoptUnparented(prov);

    const safeName =
      (path.basename(target.dir) || path.basename(effectiveRepo) || "spec")
        .replace(/[^A-Za-z0-9._-]+/g, "-")
        .replace(/^-+|-+$/g, "") || "spec";
    const targetOut = opts.outPath
      ? path.resolve(opts.outPath)
      : path.join(os.tmpdir(), `sdd-ui-${safeName}.html`);

    const outFile = exportStaticHtml(tmpStore, effectiveRepo, {
      outPath: targetOut,
      openBrowser: opts.openBrowser ?? true,
    });
    return { outFile, target };
  } finally {
    if (existsSync(tmpRoot)) {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }
}
