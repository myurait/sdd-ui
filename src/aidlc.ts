import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import yaml from "yaml";

import { isAidlcManagedPath } from "./aidlc-version.js";
import { normalizeDocumentPath } from "./config.js";
import { SddUiError } from "./errors.js";
import { parseSaidAt } from "./history.js";
import type { Node, Provenance } from "./provenance.js";
import { docAdd } from "./records.js";
import { parseSpecItems, type SpecItem } from "./spec-parser.js";
import { compareStrings, splitLines, uniqueStrings } from "./text-utils.js";
import {
  APPROVAL,
  KIND_ANSWER,
  KIND_QUESTION,
  KIND_SPEC,
  ORGANIZED,
  PREFIX_QA,
  PRIMARY,
  ROLE_PREMISE,
  ROLE_TARGET,
  STATUS_ACTIVE,
  STATUS_DISCARDED,
  SUPPLEMENT,
} from "./vocab.js";

export { isAidlcManagedPath };

const QUESTION_HEADING_RE =
  /^(#{2,3})\s+(?:Question\s+(?:([QR])-?(\d+)|(\d+))|([QR])-?(\d+)(?:\.(?=\s|$)|(?=\s|$)))(?:\s*(.*?))?\s*$/;
const ANY_HEADING_RE = /^(#{1,6})\s/;
const OPTION_RE = /^\s*(?:[-*]\s+)?([A-Z])\.\s+(.+?)\s*$/;
const ANSWER_TAG_RE = /^\[Answer\]:[ \t]*(.*)$/;
const CHOICE_RE = /^([A-Z](?:\s*,\s*[A-Z])*)(?:\.(?=\s|$)|$)/;
const RULE_RE = /^\s*-{3,}\s*$/;
const FIELD_RE = /^\*\*([^*]+)\*\*:[ \t]*(.*)$/;
const BLOCK_END_RE = /\n---[ \t]*(?:\n|$)/;
const QUESTION_TOKEN_GLOBAL_RE = /(?:^|,)\s*Q(\d+)\s*:/g;
const QUESTION_UID_GLOBAL_RE = /\[([A-Za-z][A-Za-z0-9._-]{1,63})\]/g;
const PREMISE_COMMENT_RE = /<!--\s*sdd-ui:\s*parents?=([^\s>]+)\s*-->/;
const YAML_SOT_BLOCK_GLOBAL_RE = /```yaml\s+source-of-truth\s*\n([\s\S]*?)```/g;
const CLAIM_TAGS_GLOBAL_RE = /\[(desc|scope|assumption|Q\d+|memory:[A-Za-z0-9._-]+)\]/g;

const HARNESS_DIRS = [".claude", ".codex", ".kiro", ".cursor"] as const;
const NOT_PHASES = new Set(["audit", "verification"]);

const PHASE_ORDER: Record<string, number> = {
  ideation: 0,
  inception: 1,
  construction: 2,
  operation: 3,
};

const STAGE_ORDER: Record<string, number> = {
  "intent-capture": 0,
  "reverse-engineering": 1,
  "requirements-analysis": 2,
  requirements: 2,
  "user-stories": 3,
  "application-design": 4,
  "units-generation": 5,
  "delivery-planning": 6,
  "functional-design": 7,
  "nfr-requirements": 8,
  "nfr-design": 9,
  "infrastructure-design": 10,
  "code-generation": 11,
  verification: 12,
};

export interface ParsedQuestion {
  tag: string;
  number: number;
  title: string;
  body: string[];
  options: Array<[string, string]>;
  answer: string | null;
  premises: string[];
}

export interface AuditRow {
  file: string;
  timestamp: string;
  event: string;
  fields: Record<string, string>;
}

interface QuestionBuild extends ParsedQuestion {
  level: number;
  answerLines: string[] | null;
}

function addQuestionLine(question: QuestionBuild, line: string): void {
  const premiseMatch = PREMISE_COMMENT_RE.exec(line);
  if (premiseMatch) {
    for (const p of premiseMatch[1].split(",")) {
      const trimmed = p.trim();
      if (trimmed) question.premises.push(trimmed);
    }
    return;
  }
  const tag = ANSWER_TAG_RE.exec(line);
  if (tag) {
    question.answerLines = [tag[1]];
  } else if (question.answerLines !== null) {
    if (!line.trim().startsWith("**Mode:**") && !RULE_RE.test(line)) {
      question.answerLines.push(line);
    }
  } else {
    const opt = OPTION_RE.exec(line);
    if (opt) {
      question.options.push([opt[1], opt[2]]);
    } else if (line.trim()) {
      question.body.push(line.trim());
    }
  }
}

/**
 * Parse AI-DLC `*-questions.md` headings (`## Q1.`, `## Q-1`, `## Question 1`, `## Question Q-1`, `### Question R-1`, etc.).
 * Operational meta-questions (e.g., `Question L1/L2`, `Question Plan Approval`) are excluded.
 */
export function parseQuestions(text: string): ParsedQuestion[] {
  const building: QuestionBuild[] = [];
  let current: QuestionBuild | null = null;

  for (const line of splitLines(text)) {
    const heading = QUESTION_HEADING_RE.exec(line);
    if (heading) {
      const prefix = (heading[2] || heading[5] || "Q").toUpperCase();
      const num = Number(heading[3] || heading[4] || heading[6]);
      const rawTitle = (heading[7] || "").trim();
      current = {
        level: heading[1].length,
        tag: `${prefix}${num}`,
        number: num,
        title: rawTitle,
        body: [],
        options: [],
        answer: null,
        answerLines: null,
        premises: [],
      };
      building.push(current);
    } else if (current !== null) {
      const hm = ANY_HEADING_RE.exec(line);
      if (hm && hm[1].length <= current.level) {
        current = null;
      } else {
        addQuestionLine(current, line);
      }
    }
  }

  return building.map((q) => {
    const ansText = (q.answerLines ?? []).join("\n").trim();
    const answer = /^_*$/.test(ansText) ? null : ansText;
    let title = q.title;
    const body = [...q.body];
    if (!title && body.length > 0) {
      title = body.shift()!;
    } else if ((title.startsWith("（") || title.startsWith("(")) && body.length > 0) {
      title = `${body.shift()!} ${title}`;
    }
    return {
      tag: q.tag,
      number: q.number,
      title,
      body,
      options: q.options,
      answer,
      premises: q.premises,
    };
  });
}

export function questionText(question: ParsedQuestion): string {
  const parts = [
    question.title,
    ...question.body,
    ...question.options.map(([letter, label]) => `${letter}. ${label}`),
  ].filter(Boolean);
  return parts.join("\n");
}

export function answerOrigin(answer: string, options: ReadonlyArray<[string, string]>): string {
  const match = CHOICE_RE.exec(answer.trim());
  if (!match) return PRIMARY;
  const letters = new Set(match[1].split(",").map((s) => s.trim()));
  const known = new Set(options.map(([letter]) => letter));
  if (letters.has("X")) return PRIMARY;
  if (known.size > 0) {
    for (const l of letters) {
      if (!known.has(l)) return PRIMARY;
    }
  }
  return APPROVAL;
}

export function parseAudit(text: string, file: string): AuditRow[] {
  const rows: AuditRow[] = [];
  const normalized = text.replace(/\r\n/g, "\n");
  for (const block of normalized.split(BLOCK_END_RE)) {
    const fields: Record<string, string> = {};
    for (const line of splitLines(block)) {
      const m = FIELD_RE.exec(line);
      if (m && !(m[1] in fields)) {
        fields[m[1]] = m[2].trim();
      }
    }
    if ("Timestamp" in fields && "Event" in fields) {
      rows.push({
        file,
        timestamp: fields.Timestamp,
        event: fields.Event,
        fields,
      });
    }
  }
  rows.sort((a, b) => compareStrings(a.timestamp, b.timestamp));
  return rows;
}

export function personReply(row: AuditRow | null): string | null {
  const val = row?.fields["Person Reply"];
  return val ? val.replace(/\\n/g, "\n") : null;
}

export function stageDefined(repo: string, phase: string, stage: string): boolean {
  return HARNESS_DIRS.some((harness) => {
    const p = path.join(repo, harness, "aidlc-common", "stages", phase, `${stage}.md`);
    return existsSync(p) && statSync(p).isFile();
  });
}

function listSubdirs(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  return readdirSync(dir)
    .filter((name) => !name.startsWith("."))
    .sort(compareStrings)
    .map((name) => path.join(dir, name))
    .filter((full) => statSync(full).isDirectory());
}

function walkFiles(dir: string, filterFn: (fullPath: string, relParts: string[]) => boolean): string[] {
  const results: string[] = [];
  function visit(cur: string, relParts: string[]): void {
    if (!existsSync(cur) || !statSync(cur).isDirectory()) return;
    const entries = readdirSync(cur).sort(compareStrings);
    for (const name of entries) {
      const full = path.join(cur, name);
      const nextParts = [...relParts, name];
      const st = statSync(full);
      if (st.isDirectory()) {
        visit(full, nextParts);
      } else if (st.isFile() && filterFn(full, nextParts)) {
        results.push(path.resolve(full));
      }
    }
  }
  visit(dir, []);
  return results;
}

function stageArtifacts(stageDir: string): string[] {
  return walkFiles(stageDir, (full, parts) => {
    const name = parts[parts.length - 1];
    if (!name.endsWith(".md")) return false;
    const folders = parts.slice(0, -1);
    if (folders.includes("reviews") || folders.some((p) => p.startsWith("."))) {
      return false;
    }
    if (name === "memory.md" || name.endsWith("-questions.md") || name.startsWith("review-iteration-")) {
      return false;
    }
    return Boolean(full);
  });
}

type StageLocation = [phase: string, stage: string, unit: string | null];

class AidlcRecord {
  readonly prov: Provenance;
  readonly dir: string;
  readonly rel: string;
  readonly stages = new Map<string, StageLocation>();
  readonly artifacts = new Map<string, StageLocation>();
  private definedCache = new Map<string, boolean>();

  constructor(prov: Provenance, recordDir: string) {
    this.prov = prov;
    this.dir = recordDir;
    this.rel = normalizeDocumentPath(recordDir, prov.repo);

    for (const phaseDir of listSubdirs(recordDir)) {
      const phaseName = path.basename(phaseDir);
      if (NOT_PHASES.has(phaseName)) continue;
      for (const folder of listSubdirs(phaseDir)) {
        for (const [unit, stageDir] of this.stageDirs(phaseName, folder)) {
          const where: StageLocation = [phaseName, path.basename(stageDir), unit];
          const stageRel = normalizeDocumentPath(path.resolve(stageDir), prov.repo);
          this.stages.set(stageRel, where);
          for (const file of stageArtifacts(stageDir)) {
            const fileRel = normalizeDocumentPath(file, prov.repo);
            this.artifacts.set(fileRel, where);
          }
        }
      }
    }
  }

  private stageDirs(phase: string, folder: string): Array<[string | null, string]> {
    const folderName = path.basename(folder);
    if (!this.defined(phase, folderName)) {
      const inside = listSubdirs(folder).filter((item) => this.defined(phase, path.basename(item)));
      if (inside.length > 0) {
        return inside.map((stage) => [folderName, stage]);
      }
    }
    return [[null, folder]];
  }

  defined(phase: string, stage: string): boolean {
    const key = `${phase}\0${stage}`;
    let val = this.definedCache.get(key);
    if (val === undefined) {
      val = stageDefined(this.prov.repo, phase, stage);
      this.definedCache.set(key, val);
    }
    return val;
  }

  stageDir(docPath: string): string | null {
    let cur = path.posix.dirname(docPath);
    while (cur && cur !== ".") {
      if (this.stages.has(cur)) return cur;
      const next = path.posix.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    return null;
  }

  stageOf(docPath: string): StageLocation | null {
    const dir = this.stageDir(docPath);
    return dir ? (this.stages.get(dir) ?? null) : null;
  }

  listed(): string[] {
    return this.prov.config().documents.map((e) => e.path);
  }
}

function orderedArtifactPaths(rec: AidlcRecord): string[] {
  return Array.from(rec.artifacts.keys()).sort((a, b) => {
    const wa = rec.artifacts.get(a)!;
    const wb = rec.artifacts.get(b)!;
    const pa = PHASE_ORDER[wa[0]] ?? 9;
    const pb = PHASE_ORDER[wb[0]] ?? 9;
    if (pa !== pb) return pa - pb;
    const sa = STAGE_ORDER[wa[1]] ?? 99;
    const sb = STAGE_ORDER[wb[1]] ?? 99;
    if (sa !== sb) return sa - sb;
    return compareStrings(a, b);
  });
}

function registerDocuments(rec: AidlcRecord): string[] {
  const listed = new Set(rec.listed());
  const lines: string[] = [];
  for (const docPath of orderedArtifactPaths(rec)) {
    if (!listed.has(docPath)) {
      docAdd(rec.prov, docPath);
      listed.add(docPath);
      lines.push(`文書を登録しました: ${docPath}`);
    }
  }
  return lines;
}

function unitOf(row: AuditRow): string | null {
  const unit = row.fields.Unit;
  return !unit || unit === "stage-level" ? null : unit;
}

type AnsweredRowMap = Map<string, [AuditRow, boolean]>;

function answerRows(rows: AuditRow[]): AnsweredRowMap {
  const found: AnsweredRowMap = new Map();
  for (const row of rows) {
    if (row.event !== "QUESTION_ANSWERED") continue;
    const details = row.fields.Details ?? "";
    const nums = new Set<number>();
    for (const m of details.matchAll(QUESTION_TOKEN_GLOBAL_RE)) {
      nums.add(Number(m[1]));
    }
    const stage = row.fields.Stage ?? "";
    const unit = unitOf(row) ?? "";
    for (const num of nums) {
      found.set(`${stage}\0${unit}\0${num}`, [row, nums.size === 1]);
    }
  }
  return found;
}

function normalizedTimestamp(timestamp: string): string | null {
  try {
    return parseSaidAt(timestamp);
  } catch {
    return null;
  }
}

function findQuestionNode(prov: Provenance, question: ParsedQuestion, docPath: string, tag: string): Node | null {
  const nodes = prov.nodes();
  const combined = [question.title, ...question.body].join("\n");
  for (const m of combined.matchAll(QUESTION_UID_GLOBAL_RE)) {
    const node = nodes.get(m[1]);
    if (node && node.kind === KIND_QUESTION) return node;
  }
  for (const node of nodes.values()) {
    if (node.kind === KIND_QUESTION && node.path === docPath && node.anchor === tag) {
      return node;
    }
  }
  return null;
}

function findUnifiedAnswerNode(prov: Provenance, docPath: string, tag: string): Node | null {
  for (const node of prov.nodes().values()) {
    if (node.kind === KIND_ANSWER && node.path === docPath && node.anchor === tag) {
      return node;
    }
  }
  for (const node of prov.nodes().values()) {
    if (node.kind === KIND_QUESTION && node.path === docPath && node.anchor === tag) {
      for (const candidate of prov.nodes().values()) {
        if (candidate.kind === KIND_ANSWER && candidate.roleOf(node.id) === ROLE_TARGET) {
          return candidate;
        }
      }
    }
  }
  return null;
}

function importUnifiedQaAnswer(
  rec: AidlcRecord,
  question: ParsedQuestion,
  docPath: string,
  tag: string,
  where: StageLocation | null,
  answered: AnsweredRowMap,
  extraPremises: string[],
): { lines: string[]; uid: string } {
  const prov = rec.prov;
  const stage = where ? where[1] : "";
  const unit = where ? (where[2] ?? "") : "";
  const match = answered.get(`${stage}\0${unit}\0${question.number}`);
  const row = match ? match[0] : null;
  const alone = match ? match[1] : false;
  const reply = personReply(row);
  const origin = answerOrigin(question.answer!, question.options);
  const stamp = row ? normalizedTimestamp(row.timestamp) : null;
  const source = reply && row ? `${row.file}#${row.timestamp}` : `${docPath}#${tag}`;
  const answerBody = reply && alone ? reply : question.answer!;

  const qParts = [`【論点】${question.title}`];
  if (question.body.length > 0) qParts.push(...question.body);
  if (question.options.length > 0) {
    qParts.push(...question.options.map(([letter, label]) => `${letter}. ${label}`));
  }
  qParts.push("", "【決定・回答】", answerBody);
  const unifiedText = qParts.join("\n").trim();

  const allPremises = uniqueStrings([...question.premises, ...extraPremises]);
  const nodes = prov.nodes();
  const validPremises: Array<[string, string]> = allPremises
    .filter((pid) => nodes.has(pid))
    .map((pid) => [pid, ROLE_PREMISE]);

  const hashIdx = source.indexOf("#");
  const refFile = hashIdx >= 0 ? source.slice(0, hashIdx) : source;
  const refPos = hashIdx >= 0 ? source.slice(hashIdx + 1) : "";

  const node = prov.createNode({
    kind: KIND_ANSWER,
    origin,
    text: unifiedText,
    parents: validPremises,
    op: "import",
    prefix: PREFIX_QA,
    status: STATUS_ACTIVE,
    path: docPath,
    anchor: tag,
    verbatimRef: source,
    ref: { file: refFile, position: refPos, question: `${docPath}#${tag}`, answered_at: stamp },
    actor: "human",
  });
  return {
    lines: [`Q&A決定（${origin}）を登録しました: ${node.id}（${docPath}#${tag}）`],
    uid: node.id,
  };
}

function importQuestions(
  rec: AidlcRecord,
  file: string,
  answered: AnsweredRowMap,
): { lines: string[]; qMap: Map<string, string> } {
  const prov = rec.prov;
  const docPath = normalizeDocumentPath(path.resolve(file), prov.repo);
  const where = rec.stageOf(docPath);
  const stageName = where ? where[1] : "";
  const lines: string[] = [];
  const qMap = new Map<string, string>();

  for (const question of parseQuestions(readFileSync(file, "utf8"))) {
    const tag = question.tag || `Q${question.number}`;
    if (question.answer === null) {
      let node = findQuestionNode(prov, question, docPath, tag);
      if (!node) {
        const nodes = prov.nodes();
        const validPremises: Array<[string, string]> = question.premises
          .filter((pid) => nodes.has(pid))
          .map((pid) => [pid, ROLE_PREMISE]);
        node = prov.createNode({
          kind: KIND_QUESTION,
          origin: SUPPLEMENT,
          text: questionText(question),
          parents: validPremises,
          op: "import",
          prefix: PREFIX_QA,
          path: docPath,
          anchor: tag,
          ref: { file: docPath, position: tag },
          actor: "tool",
        });
        lines.push(`未回答の質問を登録しました: ${node.id}（${docPath}#${tag}）`);
      }
      continue;
    }

    const existingAns = findUnifiedAnswerNode(prov, docPath, tag);
    if (existingAns) {
      qMap.set(`${stageName}\0${tag}`, existingAns.id);
      continue;
    }

    const oldQ = findQuestionNode(prov, question, docPath, tag);
    const extraPremises =
      oldQ && oldQ.status !== STATUS_DISCARDED
        ? oldQ.parents.filter((l) => l.role === ROLE_PREMISE).map((l) => l.id)
        : [];
    const { lines: ansLines, uid: ansUid } = importUnifiedQaAnswer(
      rec,
      question,
      docPath,
      tag,
      where,
      answered,
      extraPremises,
    );
    if (oldQ && oldQ.status !== STATUS_DISCARDED) {
      prov.discardNode(oldQ, {
        reason: `回答確定（${ansUid}）に伴い1ノードへ統合`,
        replacedBy: [ansUid],
        actor: "tool",
      });
      ansLines.push(`未回答質問 ${oldQ.id} を ${ansUid} へ統合しました`);
    }
    lines.push(...ansLines);
    qMap.set(`${stageName}\0${tag}`, ansUid);
  }
  return { lines, qMap };
}

function importIntentCapture(rec: AidlcRecord, qAnswerMap: Map<string, string>): string[] {
  const prov = rec.prov;
  const lines: string[] = [];
  for (const [docPath, where] of rec.artifacts.entries()) {
    if (where[1] !== "intent-capture") continue;
    const content = prov.documentText(docPath);
    if (!content) continue;
    let claimIndex = 0;
    const stem = path.posix.basename(docPath, path.posix.extname(docPath));
    for (const line of splitLines(content)) {
      const stripped = line.trim();
      if (!stripped || stripped.startsWith("#")) continue;
      const tags = Array.from(stripped.matchAll(CLAIM_TAGS_GLOBAL_RE), (m) => m[1]);
      if (tags.length === 0) continue;
      claimIndex++;
      const body = stripped.replace(CLAIM_TAGS_GLOBAL_RE, "").replace(/^[-*\s]+/, "").trim();
      if (!body) continue;
      const nodeId = `IC-${stem}-${claimIndex}`;
      const existing = prov.nodes().get(nodeId);
      if (existing) {
        if (existing.status !== STATUS_DISCARDED && existing.text !== body) {
          prov.updateText(existing, body, "import", "tool");
          lines.push(`Intent項目を更新しました: ${nodeId}`);
        }
        continue;
      }
      const parentPairs: Array<[string, string]> = [];
      let origin: string = ORGANIZED;
      for (const tag of tags) {
        if (tag === "assumption") {
          origin = SUPPLEMENT;
        } else if (tag.startsWith("Q")) {
          const ansUid = qAnswerMap.get(`intent-capture\0${tag}`);
          if (ansUid) parentPairs.push([ansUid, ROLE_PREMISE]);
        }
      }
      if (origin === ORGANIZED && parentPairs.length === 0) {
        origin = tags.includes("desc") ? PRIMARY : SUPPLEMENT;
      }
      const created = prov.createNode({
        kind: KIND_SPEC,
        origin,
        text: body,
        parents: parentPairs,
        op: "import",
        uid: nodeId,
        status: origin === PRIMARY ? STATUS_ACTIVE : null,
        path: docPath,
        anchor: nodeId,
        actor: "tool",
      });
      lines.push(`Intent項目を登録しました: ${created.id} [${created.origin}]（${docPath}）`);
    }
  }
  return lines;
}

function looksLikeFilepath(value: string): boolean {
  if (value.includes("/") || value.includes("\\")) return true;
  const last = value.split("/").pop() ?? "";
  return last.includes(".") && !/^(?:FR|NFR|AC|BR|ADR)-?\d/.test(value);
}

function importTraceability(rec: AidlcRecord): string[] {
  const prov = rec.prov;
  const lines: string[] = [];
  const specTextMap = new Map<string, { path: string; item: SpecItem }>();
  for (const docPath of orderedArtifactPaths(rec)) {
    const content = prov.documentText(docPath);
    if (!content) continue;
    for (const item of parseSpecItems(content)) {
      if (!specTextMap.has(item.id)) {
        specTextMap.set(item.id, { path: docPath, item });
      }
    }
  }

  const traceFiles = walkFiles(rec.dir, (_full, parts) => parts[parts.length - 1] === "traceability.json");

  // Pass 1: ids
  for (const traceFile of traceFiles) {
    const relTrace = normalizeDocumentPath(traceFile, prov.repo);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(traceFile, "utf8"));
    } catch {
      lines.push(`報告: traceability.json を読み込めませんでした（互換性フォールバック）: ${relTrace}`);
      continue;
    }
    if (
      !data ||
      typeof data !== "object" ||
      Array.isArray(data) ||
      ((data as Record<string, unknown>).ids !== undefined &&
        (data as Record<string, unknown>).ids !== null &&
        !Array.isArray((data as Record<string, unknown>).ids))
    ) {
      lines.push(
        `報告: traceability.json の書式が想定と異なります（互換性フォールバック）: ${relTrace}`,
      );
      continue;
    }
    const ids = ((data as Record<string, unknown>).ids as unknown[]) ?? [];
    for (const rawEntry of ids) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) continue;
      const entry = rawEntry as Record<string, unknown>;
      const reqId = typeof entry.id === "string" ? entry.id : "";
      if (!reqId) continue;
      const parentOf = typeof entry.of === "string" ? entry.of : "";
      const found = specTextMap.get(reqId);
      const docPath = found?.path ?? "";
      const item = found?.item ?? null;
      const body = item ? item.body : `${reqId} (${String(entry.kind ?? "requirement")})`;
      const nodes = prov.nodes();
      const parents: Array<[string, string]> = [];
      if (parentOf && nodes.has(parentOf)) {
        parents.push([parentOf, ROLE_PREMISE]);
      }
      if (item) {
        for (const pid of item.parents) {
          if (nodes.has(pid) && pid !== parentOf) {
            parents.push([pid, ROLE_PREMISE]);
          }
        }
      }
      const existing = nodes.get(reqId);
      if (existing) {
        if (existing.status !== STATUS_DISCARDED && item && existing.text !== body) {
          prov.updateText(existing, body, "import", "tool");
          lines.push(`要件を更新しました: ${reqId}`);
        }
        continue;
      }
      const origin = item?.origin || (parents.length > 0 ? ORGANIZED : SUPPLEMENT);
      const created = prov.createNode({
        kind: KIND_SPEC,
        origin,
        text: body,
        parents,
        op: "import",
        uid: reqId,
        path: docPath,
        anchor: reqId,
        actor: "tool",
      });
      lines.push(`AI-DLC IDを登録しました: ${created.id} [${created.origin}/${created.status}]`);
    }
  }

  // Pass 2: coverage
  for (const traceFile of traceFiles) {
    const relTrace = normalizeDocumentPath(traceFile, prov.repo);
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(traceFile, "utf8"));
    } catch {
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    const rawCoverage = (data as Record<string, unknown>).coverage;
    if (rawCoverage !== undefined && rawCoverage !== null && !Array.isArray(rawCoverage)) {
      lines.push(
        `報告: traceability.json の coverage 書式が想定と異なります（互換性フォールバック）: ${relTrace}`,
      );
      continue;
    }
    const parentMap = new Map<string, string[]>();
    let badRow = false;
    for (const row of (rawCoverage as unknown[]) ?? []) {
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        badRow = true;
        continue;
      }
      const recRow = row as Record<string, unknown>;
      if (recRow.status !== "OK") continue;
      const upstream = recRow.id;
      const target = recRow.target;
      if (
        typeof upstream === "string" &&
        typeof target === "string" &&
        upstream &&
        target &&
        !looksLikeFilepath(target)
      ) {
        let list = parentMap.get(target);
        if (!list) {
          list = [];
          parentMap.set(target, list);
        }
        list.push(upstream);
      }
    }
    if (badRow) {
      lines.push(
        `報告: traceability.json の coverage に不正な要素が含まれています（互換性フォールバック）: ${relTrace}`,
      );
    }
    for (const [targetId, upstreams] of parentMap.entries()) {
      const nodes = prov.nodes();
      if (nodes.has(targetId)) continue;
      const validParents: Array<[string, string]> = uniqueStrings(upstreams)
        .filter((u) => nodes.has(u))
        .map((u) => [u, ROLE_PREMISE]);
      if (validParents.length === 0) continue;
      const found = specTextMap.get(targetId);
      const docPath = found?.path ?? "";
      const body = found?.item.body ?? targetId;
      const created = prov.createNode({
        kind: KIND_SPEC,
        origin: ORGANIZED,
        text: body,
        parents: validParents,
        op: "import",
        uid: targetId,
        path: docPath,
        anchor: targetId,
        actor: "tool",
      });
      lines.push(
        `トレース項目を登録しました: ${created.id} ← ${validParents.map(([u]) => u).join(", ")}`,
      );
    }
  }
  return lines;
}

function importBusinessRules(rec: AidlcRecord): string[] {
  const prov = rec.prov;
  const lines: string[] = [];
  for (const docPath of rec.artifacts.keys()) {
    if (path.posix.basename(docPath) !== "rules.md") continue;
    const content = prov.documentText(docPath);
    if (!content) continue;
    for (const match of content.matchAll(YAML_SOT_BLOCK_GLOBAL_RE)) {
      let parsed: unknown;
      try {
        parsed = yaml.parse(match[1]);
      } catch {
        continue;
      }
      const rules =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>).rules
          : parsed;
      if (!Array.isArray(rules)) continue;
      for (const rawRule of rules) {
        if (!rawRule || typeof rawRule !== "object" || Array.isArray(rawRule)) continue;
        const rule = rawRule as Record<string, unknown>;
        if (!rule.id) continue;
        const brId = String(rule.id);
        const body = String(rule.statement || rule.description || brId).trim();
        let rawSources: string[] = [];
        if (typeof rule.source === "string") {
          rawSources = rule.source.split(",").map((s) => s.trim()).filter(Boolean);
        } else if (Array.isArray(rule.source)) {
          rawSources = rule.source.map((s) => String(s).trim()).filter(Boolean);
        }
        const nodes = prov.nodes();
        const parents: Array<[string, string]> = rawSources
          .filter((s) => nodes.has(s))
          .map((s) => [s, ROLE_PREMISE]);
        const existing = nodes.get(brId);
        if (existing) {
          if (existing.status !== STATUS_DISCARDED && existing.text !== body) {
            prov.updateText(existing, body, "import", "tool");
            lines.push(`業務ルールを更新しました: ${brId}`);
          }
          continue;
        }
        const created = prov.createNode({
          kind: KIND_SPEC,
          origin: parents.length > 0 ? ORGANIZED : SUPPLEMENT,
          text: body,
          parents,
          op: "import",
          uid: brId,
          path: docPath,
          anchor: brId,
          actor: "tool",
        });
        lines.push(`業務ルールを登録しました: ${created.id}（${docPath}）`);
      }
    }
  }
  return lines;
}

function gateApproved(prov: Provenance, where: string): boolean {
  for (const node of prov.nodes().values()) {
    if (
      node.kind === KIND_ANSWER &&
      node.origin === APPROVAL &&
      node.status === STATUS_ACTIVE &&
      node.verbatimRef === where
    ) {
      return true;
    }
  }
  return false;
}

function importGate(rec: AidlcRecord, row: AuditRow): string[] {
  const fields = row.fields;
  if (!("User Input" in fields) || (fields.Autonomous || "").toLowerCase() === "true") {
    return [];
  }
  const where = `${row.file}#${row.timestamp}`;
  if (gateApproved(rec.prov, where)) return [];
  return [`報告: 未紐付けのゲート承認（ステージ ${fields.Stage ?? ""}）: ${where}`];
}

/**
 * Import AI-DLC intent record (v1 `aidlc-docs/` or 2.x `aidlc/spaces/<space>/intents/<intent>/`):
 * documents, Q&A files, Intent Capture claims, traceability.json, business rules, and gate audit entries.
 */
export function importRecord(prov: Provenance, record: string): string[] {
  const recordDir = path.resolve(record);
  if (!existsSync(recordDir) || !statSync(recordDir).isDirectory()) {
    throw new SddUiError(`記録ディレクトリがありません: ${record}`);
  }
  const rec = new AidlcRecord(prov, recordDir);

  const rows: AuditRow[] = [];
  const auditDir = path.join(recordDir, "audit");
  if (existsSync(auditDir) && statSync(auditDir).isDirectory()) {
    const auditFiles = readdirSync(auditDir)
      .filter((f) => f.endsWith(".md"))
      .sort(compareStrings);
    for (const filename of auditFiles) {
      const full = path.resolve(auditDir, filename);
      const fileRel = normalizeDocumentPath(full, prov.repo);
      rows.push(...parseAudit(readFileSync(full, "utf8"), fileRel));
    }
  }
  const answered = answerRows(rows);

  const lines = registerDocuments(rec);

  // 1. Questions & answers
  const qAnswerMap = new Map<string, string>();
  const questionFiles = walkFiles(
    recordDir,
    (_full, parts) =>
      !parts.some((p) => p.startsWith(".")) && parts[parts.length - 1].endsWith("-questions.md"),
  );
  for (const qFile of questionFiles) {
    const { lines: qLines, qMap } = importQuestions(rec, qFile, answered);
    lines.push(...qLines);
    for (const [k, v] of qMap.entries()) {
      qAnswerMap.set(k, v);
    }
  }

  // 2. Intent Capture claims
  lines.push(...importIntentCapture(rec, qAnswerMap));

  // 3. traceability.json
  lines.push(...importTraceability(rec));

  // 4. rules.md yaml source-of-truth blocks
  lines.push(...importBusinessRules(rec));

  // 5. Unlinked gate approvals
  for (const row of rows) {
    if (row.event === "GATE_APPROVED") {
      lines.push(...importGate(rec, row));
    }
  }
  return lines;
}
