import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { loadConfig, normalizeDocumentPath } from "./config.js";
import { SddUiError } from "./errors.js";
import type { Provenance } from "./provenance.js";
import { docAdd } from "./records.js";
import { syncDocuments } from "./sync.js";
import { compareStrings, splitLines } from "./text-utils.js";
import { KIND_ANSWER, PREFIX_QA, PRIMARY, STATUS_ACTIVE } from "./vocab.js";

const CLARIFY_HEADING_RE = /^#{2,3}\s+Clarifications\b/i;
const ANY_HEADING_RE = /^(#{1,6})\s+/;
const CLARIFY_QA_LINE_RE = /^\s*[-*+]\s+Q:\s*(.+?)\s*(?:→|->)\s*A:\s*(.+)$/;

const KIRO_ORDER = ["requirements.md", "research.md", "design.md", "tasks.md"] as const;
const SPECKIT_ORDER = ["spec.md", "research.md", "data-model.md", "plan.md", "tasks.md"] as const;

export type SddFormat = "kiro" | "speckit";

export interface ClarificationEntry {
  question: string;
  answer: string;
}

export function detectSddFormat(specDir: string): SddFormat {
  const root = path.resolve(specDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new SddUiError(`SDD 仕様ディレクトリがありません: ${specDir}`);
  }
  const names = new Set(
    readdirSync(root).filter((f) => f.endsWith(".md") && statSync(path.join(root, f)).isFile()),
  );
  if (
    names.has("spec.md") &&
    ["plan.md", "tasks.md", "research.md", "data-model.md"].some((n) => names.has(n))
  ) {
    return "speckit";
  }
  if (
    names.has("requirements.md") &&
    (["design.md", "tasks.md", "research.md"].some((n) => names.has(n)) ||
      (existsSync(path.join(root, "spec.json")) && statSync(path.join(root, "spec.json")).isFile()))
  ) {
    return "kiro";
  }
  if (names.has("spec.md")) return "speckit";
  if (names.has("requirements.md")) return "kiro";
  throw new SddUiError(
    `Kiro / GitHub Spec Kit の標準ファイル（requirements.md / spec.md）が見つかりません: ${specDir}`,
  );
}

export function parseClarifications(text: string): ClarificationEntry[] {
  const entries: ClarificationEntry[] = [];
  let inSection = false;
  let sectionLevel = 0;

  for (const line of splitLines(text)) {
    const hm = ANY_HEADING_RE.exec(line);
    if (hm) {
      const lv = hm[1].length;
      if (CLARIFY_HEADING_RE.test(line)) {
        inSection = true;
        sectionLevel = lv;
        continue;
      }
      if (inSection && lv <= sectionLevel) {
        inSection = false;
      }
      continue;
    }
    if (!inSection) continue;
    const m = CLARIFY_QA_LINE_RE.exec(line);
    if (m) {
      entries.push({ question: m[1].trim(), answer: m[2].trim() });
    }
  }
  return entries;
}

function orderedSddFiles(root: string, fmt: SddFormat): string[] {
  const order: readonly string[] = fmt === "kiro" ? KIRO_ORDER : SPECKIT_ORDER;
  const orderSet = new Set(order);
  const files: string[] = [];
  for (const name of order) {
    const p = path.join(root, name);
    if (existsSync(p) && statSync(p).isFile()) {
      files.push(path.resolve(p));
    }
  }
  const rest = readdirSync(root)
    .filter((f) => f.endsWith(".md") && !orderSet.has(f) && f !== "quickstart.md")
    .sort(compareStrings);
  for (const name of rest) {
    const p = path.join(root, name);
    if (statSync(p).isFile()) {
      files.push(path.resolve(p));
    }
  }
  return files;
}

/**
 * Non-invasively import a Kiro / cc-sdd or GitHub Spec Kit specification directory.
 */
export function importSdd(
  prov: Provenance,
  specDir: string,
  explicitFormat?: SddFormat | null,
): string[] {
  const root = path.resolve(specDir);
  const fmt = explicitFormat ?? detectSddFormat(root);
  const files = orderedSddFiles(root, fmt);
  const lines = [
    `SDD 形式を検出しました: ${fmt}（${normalizeDocumentPath(root, prov.repo)}）`,
  ];

  const config = loadConfig(prov.store);
  const listed = new Set(config.documents.map((e) => e.path));
  for (const file of files) {
    const rel = normalizeDocumentPath(file, prov.repo);
    if (!listed.has(rel)) {
      docAdd(prov, rel);
      listed.add(rel);
      lines.push(`文書を登録しました: ${rel}`);
    }
  }

  // Import Spec Kit `## Clarifications` as active unified Q&A answer nodes
  const specMd = path.join(root, "spec.md");
  if (fmt === "speckit" && existsSync(specMd) && statSync(specMd).isFile()) {
    const relSpec = normalizeDocumentPath(path.resolve(specMd), prov.repo);
    const existingAnchors = new Set<string>();
    for (const n of prov.nodes().values()) {
      if (n.kind === KIND_ANSWER && n.path === relSpec) {
        existingAnchors.add(n.anchor);
      }
    }
    const clarifications = parseClarifications(readFileSync(specMd, "utf8"));
    clarifications.forEach((item, idx) => {
      const tag = `CL-${idx + 1}`;
      if (existingAnchors.has(tag)) return;
      const unified = `【論点】${item.question}\n\n【決定・回答】\n${item.answer}`;
      const node = prov.createNode({
        kind: KIND_ANSWER,
        origin: PRIMARY,
        text: unified,
        parents: [],
        op: "import",
        prefix: PREFIX_QA,
        status: STATUS_ACTIVE,
        path: relSpec,
        anchor: tag,
        verbatimRef: `${relSpec}#${tag}`,
        ref: { file: relSpec, position: tag },
        actor: "human",
      });
      lines.push(`Clarification 決定を登録しました: ${node.id}（${relSpec}#${tag}）`);
    });
  }

  lines.push(...syncDocuments(prov));
  return lines;
}
