import { createHash } from "node:crypto";

import { splitLines } from "./text-utils.js";
import { OBSERVED, ORGANIZED, SUPPLEMENT } from "./vocab.js";

const FENCE_RE = /^\s*(`{3,}|~{3,})/;
const HEADING_RE = /^(#{1,6})\s+(.*)$/;
const BRACKET_ID_RE = /^\[([A-Za-z][A-Za-z0-9._-]{1,63})\](?!\()\s*(.*)$/;
const AIDLC_ID_RE = /^(?:\*\*)?((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)(?:\*\*)?[:\s—–-]+(.*)$/;
const AIDLC_BULLET_ID_RE =
  /^(?:\*\*((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)\*\*[:：\s—–-]+|((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)[:：—–-]\s*)(.*)$/;
const AIDLC_EXACT_ID_RE = /^((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)$/;

const KIRO_REQ_HEADING_RE = /^Requirement\s+(\d+(?:\.\d+)*)(?:\s*[:：—–-]\s*(.*))?$/i;
const SPECKIT_US_HEADING_RE = /^User\s+Story\s+(\d+)(?:\s*[-—–:：]\s*(.*))?$/i;
const SPECKIT_DECISION_HEADING_RE = /^Decision\s*[:：—–-]\s*(.+)$/i;
const NUMBERED_HEADING_RE = /^(\d+)\.\s+(.*)$/;
const SPECKIT_TASK_BULLET_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(T\d{2,4}[a-z]?)\b\s*(.*)$/;
const KIRO_TASK_BULLET_RE = /^\s*[-*+]\s+\[[ xX]\]\s+(\d+\.\d+)\s+(.*)$/;
const KIRO_COMP_REQ_ROW_RE = /^\|\s*\**Requirements\**\s*\|/i;
const ENTITY_FIELD_HINT_RE =
  /^(?:[-*+]\s+\*\*(?:Description|Key\s+fields|Fields|Attributes)\*\*|\|\s*\**Field\**\s*\|)/i;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const TABLE_ID_HEADER_RE = /^(?:(?:req|rule|spec|adr|br|fr|nfr|ac)[ _-]*)?id$|^番号$|^識別子$/i;
const BULLET_RE = /^\s*(?:[-*+]|\d{1,9}[.)])\s+(.*)$/;
const META_COMMENT_GLOBAL_RE = /<!--\s*sdd-ui:\s*(.*?)\s*-->/g;
const META_COMMENT_FULL_RE = /^<!--\s*sdd-ui:\s*(.*?)\s*-->$/;

const EMPTY_TABLE_CELLS = new Set(["-", "—", "–", "なし", "N/A"]);
const ENTITY_H2_NAMES = new Set(["entities", "domain entities", "data entities", "key entities"]);

export interface SpecItem {
  id: string;
  title: string;
  body: string;
  origin: string | null;
  parents: string[];
  line: number; // 1-indexed
  endLine: number; // 1-indexed inclusive
  status: string;
  headingLevel: number; // 0 for bullet/table/task, 1..6 for heading
}

export interface UntaggedSection {
  line: number; // 1-indexed
  level: number;
  heading: string;
  preview: string;
  reason: string;
}

interface InlineMeta {
  origin?: string;
  parents?: string[];
  status?: string;
  replacedBy?: string[];
}

function hasMetaValues(meta: InlineMeta): boolean {
  return Boolean(meta.origin || (meta.parents && meta.parents.length > 0) || meta.status || (meta.replacedBy && meta.replacedBy.length > 0));
}

function frontMatterEnd(lines: string[]): number {
  if (lines.length > 0 && lines[0].trimEnd() === "---") {
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i].trimEnd();
      if (trimmed === "---" || trimmed === "...") {
        return i + 1;
      }
    }
  }
  return 0;
}

function parseMeta(raw: string): InlineMeta {
  const meta: InlineMeta = {};
  for (const token of raw.trim().split(/\s+/)) {
    const eq = token.indexOf("=");
    if (eq < 0) continue;
    const key = token.slice(0, eq).trim().toLowerCase();
    const value = token.slice(eq + 1).trim();
    if (key === "origin") {
      meta.origin = value;
    } else if (key === "parent" || key === "parents") {
      meta.parents = value.split(",").map((p) => p.trim()).filter(Boolean);
    } else if (key === "status") {
      meta.status = value.toLowerCase();
    } else if (key === "replaced_by") {
      meta.replacedBy = value.split(",").map((p) => p.trim()).filter(Boolean);
    }
  }
  return meta;
}

function extractInlineMeta(text: string): { cleaned: string; meta: InlineMeta } {
  const meta: InlineMeta = {};
  const cleaned = text
    .replace(META_COMMENT_GLOBAL_RE, (_match, raw: string) => {
      Object.assign(meta, parseMeta(raw));
      return "";
    })
    .trim();
  return { cleaned, meta };
}

function normalizeSpecOrigin(value?: string): string | null {
  if (!value) return null;
  const aliases: Record<string, string> = {
    organized: ORGANIZED,
    [ORGANIZED]: ORGANIZED,
    supplement: SUPPLEMENT,
    [SUPPLEMENT]: SUPPLEMENT,
    observed: OBSERVED,
    [OBSERVED]: OBSERVED,
  };
  return aliases[value.toLowerCase()] ?? value;
}

function extractId(content: string, forBullet = false): [string, string] | null {
  const bracket = BRACKET_ID_RE.exec(content);
  if (bracket) {
    return [bracket[1], bracket[2].trim()];
  }
  if (forBullet) {
    const bm = AIDLC_BULLET_ID_RE.exec(content);
    if (bm) {
      return [bm[1] ?? bm[2], bm[3].trim()];
    }
    return null;
  }
  const aidlc = AIDLC_ID_RE.exec(content);
  if (aidlc) {
    return [aidlc[1], aidlc[2].trim()];
  }
  const kiro = KIRO_REQ_HEADING_RE.exec(content);
  if (kiro) {
    return [`REQ-${kiro[1]}`, (kiro[2] || `Requirement ${kiro[1]}`).trim()];
  }
  const us = SPECKIT_US_HEADING_RE.exec(content);
  if (us) {
    return [`US-${us[1]}`, (us[2] || `User Story ${us[1]}`).trim()];
  }
  return null;
}

function sddSlug(prefix: string, text: string): string {
  let slug = text.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const hasNonAscii = /[^\x00-\x7f]/.test(text);
  if (!slug) {
    slug = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 8);
  } else if (slug.length < 8 && hasNonAscii) {
    const h = createHash("sha256").update(text, "utf8").digest("hex").slice(0, 4);
    slug = `${slug}-${h}`;
  }
  return `${prefix}-${slug.slice(0, 40).replace(/-+$/, "")}`;
}

function extractSddHeadingId(
  content: string,
  level: number,
  lines: string[],
  index: number,
  activeH2: string,
): [string, string] | null {
  // 1. Kiro design.md component heading (Requirements table row or Summary-only under Components)
  if (level === 3 || level === 4) {
    const end = Math.min(lines.length, index + 13);
    const inComponents = activeH2.includes("components");
    for (let i = index + 1; i < end; i++) {
      const ln = lines[i];
      if (HEADING_RE.test(ln)) break;
      const st = ln.trim();
      if (KIRO_COMP_REQ_ROW_RE.test(st)) {
        return [sddSlug("COMP", content), content];
      }
      if (inComponents && i - (index + 1) < 4 && st.toLowerCase().startsWith("summary-only")) {
        return [sddSlug("COMP", content), content];
      }
    }
  }

  // 2. Spec Kit research.md explicit Decision heading
  if (level === 2 || level === 3) {
    const dm = SPECKIT_DECISION_HEADING_RE.exec(content);
    if (dm) {
      const title = dm[1].trim();
      return [sddSlug("RES", title), title];
    }
  }

  // 3. Spec Kit research.md numbered H2 containing a ### Decision subheading
  if (level === 2) {
    const nm = NUMBERED_HEADING_RE.exec(content);
    if (nm) {
      const end = Math.min(lines.length, index + 25);
      for (let i = index + 1; i < end; i++) {
        const hm = HEADING_RE.exec(lines[i]);
        if (hm) {
          if (hm[1].length <= 2) break;
          if (hm[2].trim().toLowerCase() === "decision") {
            return [`RES-${nm[1]}`, nm[2].trim()];
          }
        }
      }
    }
  }

  // 4. Spec Kit data-model.md entity heading under ## Entities
  if (level === 3 && ENTITY_H2_NAMES.has(activeH2)) {
    const end = Math.min(lines.length, index + 9);
    for (let i = index + 1; i < end; i++) {
      const ln = lines[i];
      if (HEADING_RE.test(ln)) break;
      if (ENTITY_FIELD_HINT_RE.test(ln.trim())) {
        return [sddSlug("ENT", content), content];
      }
    }
  }

  return null;
}

function splitTableRow(line: string): string[] {
  let stripped = line.trim();
  if (stripped.startsWith("|")) {
    stripped = stripped.slice(1);
  }
  if (stripped.endsWith("|") && !stripped.endsWith("\\|")) {
    stripped = stripped.slice(0, -1);
  }
  return stripped.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, "|").trim());
}

function stripCellDecorators(value: string): string {
  return value.replace(/^[*`\s]+|[*`\s]+$/g, "");
}

function isSpecTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const cur = lines[index].trim();
  const nxt = lines[index + 1].trim();
  if (!cur.startsWith("|") || !TABLE_SEP_RE.test(nxt)) return false;
  const headers = splitTableRow(cur);
  if (headers.length < 2) return false;
  return TABLE_ID_HEADER_RE.test(stripCellDecorators(headers[0]));
}

function summarizeTableTitle(primary: string, fallback = ""): string {
  const firstSentence = primary.split(/[。！？\n]/, 1)[0].trim();
  const title = firstSentence || primary.trim() || fallback;
  if (title.length > 72) {
    return `${title.slice(0, 71).trimEnd()}…`;
  }
  return title;
}

function leadingIndent(line: string): number {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return i;
}

/**
 * Extract declarative spec items from a Markdown document. Regular prose paragraphs are ignored.
 */
export function parseSpecItems(text: string): SpecItem[] {
  const lines = splitLines(text);
  const items: SpecItem[] = [];
  let index = frontMatterEnd(lines);
  let fence: string | null = null;
  let activeGroup: { level: number; label: string } | null = null;
  let activeH2 = "";

  while (index < lines.length) {
    const line = lines[index];
    const stripped = line.trim();

    if (fence) {
      if (stripped.startsWith(fence)) {
        fence = null;
      }
      index++;
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      fence = fenceMatch[1];
      index++;
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length;
      if (activeGroup && level <= activeGroup.level) {
        activeGroup = null;
      }
      const hText = heading[2].trim();
      if (level <= 2) {
        activeH2 = level === 2 ? hText.toLowerCase() : "";
      }
      let parsedId = extractId(hText);
      if (!parsedId) {
        parsedId = extractSddHeadingId(hText, level, lines, index, activeH2);
      }
      if (parsedId) {
        const [itemId, titleRaw] = parsedId;
        const extracted = extractInlineMeta(titleRaw);
        const title = extracted.cleaned;
        let meta: InlineMeta = { ...extracted.meta };
        const startLine = index + 1;
        index++;
        const bodyLines: string[] = [];
        let innerFence: string | null = null;

        while (index < lines.length) {
          const cur = lines[index];
          const curStripped = cur.trim();
          if (innerFence) {
            bodyLines.push(cur);
            if (curStripped.startsWith(innerFence)) {
              innerFence = null;
            }
            index++;
            continue;
          }
          const fm = FENCE_RE.exec(cur);
          if (fm) {
            innerFence = fm[1];
            bodyLines.push(cur);
            index++;
            continue;
          }
          const nextH = HEADING_RE.exec(cur);
          if (nextH && (nextH[1].length <= level || extractId(nextH[2].trim()) !== null)) {
            break;
          }
          const nextB = BULLET_RE.exec(cur);
          if (nextB && extractId(nextB[1].trim(), true) !== null) {
            break;
          }
          if (isSpecTableStart(lines, index)) {
            break;
          }
          if (bodyLines.length === 0) {
            const cm = META_COMMENT_FULL_RE.exec(curStripped);
            if (cm) {
              meta = { ...meta, ...parseMeta(cm[1]) };
              index++;
              continue;
            }
          }
          bodyLines.push(cur);
          index++;
        }

        const bodyText = bodyLines.join("\n").trim();
        // Self-contained rule (DOM-01): body-less container headings become group context for child specs
        if (!bodyText && !hasMetaValues(meta)) {
          activeGroup = { level, label: `${itemId} ${title}`.trim() };
          continue;
        }
        const fullBody = title && bodyText ? `${title}\n${bodyText}`.trim() : title || bodyText;
        items.push({
          id: itemId,
          title,
          body: fullBody,
          origin: normalizeSpecOrigin(meta.origin),
          parents: meta.parents ?? [],
          line: startLine,
          endLine: index,
          status: meta.status ?? "",
          headingLevel: level,
        });
        continue;
      }
    }

    if (isSpecTableStart(lines, index)) {
      const headers = splitTableRow(lines[index]);
      index += 2;
      while (index < lines.length && lines[index].trim().startsWith("|")) {
        const rowLine = lines[index];
        const rowNum = index + 1;
        index++;
        const cells = splitTableRow(rowLine);
        if (cells.length < 2) continue;
        const firstCell = stripCellDecorators(cells[0]);
        const idMatch = AIDLC_EXACT_ID_RE.exec(firstCell);
        if (!idMatch) continue;
        const itemId = idMatch[1];
        const meta: InlineMeta = {};
        const cleanedCells: string[] = [];
        for (const cell of cells.slice(1)) {
          const { cleaned, meta: cellMeta } = extractInlineMeta(cell);
          Object.assign(meta, cellMeta);
          cleanedCells.push(cleaned);
        }
        const primary = cleanedCells[0];
        if (!primary) continue;
        const extraSections: string[] = [];
        for (let i = 1; i < cleanedCells.length; i++) {
          const val = cleanedCells[i];
          if (!val || EMPTY_TABLE_CELLS.has(val)) continue;
          const colIdx = i + 1;
          const colName = colIdx < headers.length ? stripCellDecorators(headers[colIdx]) : "";
          extraSections.push(colName ? `**${colName}**: ${val}` : val);
        }
        const bodyText = [primary, ...extraSections].join("\n\n");
        const titleText = summarizeTableTitle(primary, activeGroup ? activeGroup.label : "");
        items.push({
          id: itemId,
          title: titleText,
          body: bodyText,
          origin: normalizeSpecOrigin(meta.origin),
          parents: meta.parents ?? [],
          line: rowNum,
          endLine: rowNum,
          status: meta.status ?? "",
          headingLevel: 0,
        });
      }
      continue;
    }

    const skTask = SPECKIT_TASK_BULLET_RE.exec(line);
    const kiroTask = skTask ? null : KIRO_TASK_BULLET_RE.exec(line);
    if (skTask || kiroTask) {
      const startLine = index + 1;
      const baseIndent = leadingIndent(line);
      const itemId = skTask ? skTask[1] : `TASK-${kiroTask![1]}`;
      const firstRest = (skTask ? skTask[2] : kiroTask![2]).trim();
      const bodyLines = [firstRest];
      index++;
      while (index < lines.length) {
        const cur = lines[index];
        if (!cur.trim()) {
          if (
            index + 1 < lines.length &&
            leadingIndent(lines[index + 1]) > baseIndent &&
            lines[index + 1].trim()
          ) {
            bodyLines.push("");
            index++;
            continue;
          }
          break;
        }
        if (leadingIndent(cur) <= baseIndent) break;
        bodyLines.push(cur.trim());
        index++;
      }
      const rawBody = bodyLines.join("\n").trim();
      const { cleaned: cleanedBody, meta } = extractInlineMeta(rawBody);
      const titleText = summarizeTableTitle(firstRest, itemId);
      items.push({
        id: itemId,
        title: titleText,
        body: cleanedBody,
        origin: normalizeSpecOrigin(meta.origin),
        parents: meta.parents ?? [],
        line: startLine,
        endLine: index,
        status: meta.status ?? "",
        headingLevel: 0,
      });
      continue;
    }

    const bullet = BULLET_RE.exec(line);
    if (bullet) {
      const parsedId = extractId(bullet[1].trim(), true);
      if (parsedId) {
        const [itemId, rest] = parsedId;
        const extracted = extractInlineMeta(rest);
        const bodyText = extracted.cleaned;
        let meta: InlineMeta = { ...extracted.meta };
        const startLine = index + 1;
        index++;
        if (index < lines.length) {
          const cm = META_COMMENT_FULL_RE.exec(lines[index].trim());
          if (cm) {
            meta = { ...meta, ...parseMeta(cm[1]) };
            index++;
          }
        }
        const itemTitle = activeGroup ? activeGroup.label : bodyText;
        items.push({
          id: itemId,
          title: itemTitle,
          body: bodyText,
          origin: normalizeSpecOrigin(meta.origin),
          parents: meta.parents ?? [],
          line: startLine,
          endLine: index,
          status: meta.status ?? "",
          headingLevel: 0,
        });
        continue;
      }
    }

    index++;
  }

  return items;
}

export function findSpecItem(text: string, itemId: string): SpecItem | null {
  for (const item of parseSpecItems(text)) {
    if (item.id === itemId) return item;
  }
  return null;
}

/**
 * Find H2-H4 sections lacking permanent IDs or declarative tags.
 */
export function findUntaggedSections(text: string): UntaggedSection[] {
  const items = parseSpecItems(text);
  const lines = splitLines(text);
  const startIdx = frontMatterEnd(lines);

  const headings: Array<{ line: number; level: number; title: string }> = [];
  let fence: string | null = null;
  for (let idx = startIdx; idx < lines.length; idx++) {
    const line = lines[idx];
    const stripped = line.trim();
    if (fence) {
      if (stripped.startsWith(fence)) fence = null;
      continue;
    }
    const fm = FENCE_RE.exec(line);
    if (fm) {
      fence = fm[1];
      continue;
    }
    const hm = HEADING_RE.exec(line);
    if (hm) {
      headings.push({ line: idx + 1, level: hm[1].length, title: hm[2].trim() });
    }
  }

  const untagged: UntaggedSection[] = [];
  for (let pos = 0; pos < headings.length; pos++) {
    const { line: lineNo, level, title } = headings[pos];
    if (level < 2 || level > 4) continue;
    if (extractId(title)) continue;
    if (items.some((it) => it.headingLevel > 0 && it.line <= lineNo && lineNo <= it.endLine)) {
      continue;
    }
    let sectionEnd = lines.length;
    for (let j = pos + 1; j < headings.length; j++) {
      if (headings[j].level <= level) {
        sectionEnd = headings[j].line - 1;
        break;
      }
    }
    if (items.some((it) => lineNo <= it.line && it.line <= sectionEnd)) {
      continue;
    }
    const directEnd =
      pos + 1 < headings.length && headings[pos + 1].line <= sectionEnd
        ? headings[pos + 1].line - 1
        : sectionEnd;
    const bodyLines = lines
      .slice(lineNo, directEnd)
      .map((ln) => ln.trim())
      .filter((ln) => ln && !META_COMMENT_FULL_RE.test(ln) && !ln.startsWith("```"));
    if (bodyLines.length === 0) continue;
    const flat = bodyLines.join(" ");
    const preview = flat.length <= 64 ? flat : `${flat.slice(0, 64)}…`;
    untagged.push({
      line: lineNo,
      level,
      heading: title,
      preview,
      reason: "永続ID（FR-/NFR-/AC-/BR-/ADR-）または宣言タグ（[ID]）がないため取り込み対象外",
    });
  }
  return untagged;
}
