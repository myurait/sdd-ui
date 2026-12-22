import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { isAidlcManagedPath, versionProblem } from "./aidlc-version.js";
import { gitBuffer } from "./history.js";
import { LOG_DIR, readAllJournal, type JournalRow } from "./journal.js";
import type { Node, Provenance } from "./provenance.js";
import { findUntaggedSections, parseSpecItems, type SpecItem } from "./spec-parser.js";
import { collapseWhitespace, compareStrings, sortedStrings, splitLines } from "./text-utils.js";
import {
  APPROVAL,
  KIND_SPEC,
  ORGANIZED,
  ORIGINS,
  PRIMARY,
  ROLE_TARGET,
  STATUS_DISCARDED,
  STATUS_PROPOSED,
} from "./vocab.js";

export const REPORT_PROPOSED = "未承認の提案";
export const REPORT_REMOVED = "文書から削除された仕様";
export const REPORT_NOT_SYNCED = "未同期の本文変更";
export const REPORT_ORIGINAL_CHANGED = "原文の変更";
export const REPORT_LINK = "リンク異常";
export const REPORT_NO_TARGET = "承認に対象がない";
export const REPORT_NO_PARENT = "整理に親がない";
export const REPORT_BAD_ORIGIN = "出所が不正";
export const REPORT_JOURNAL_CHANGED = "経緯ログの異常";
export const REPORT_AIDLC_VERSION = "AI-DLCバージョン範囲外";
export const REPORT_FORMAT_WARNING = "書式警告（ID未付与）";

export const SNIPPET_LIMIT = 48;

export interface ReportEntry {
  kind: string;
  uid: string;
  detail: string;
  path?: string;
  line?: number;
  heading?: string;
}

function makeReport(kind: string, uid: string, detail: string): ReportEntry {
  return { kind, uid, detail };
}

function snippet(text: unknown): string {
  const flat = collapseWhitespace(String(text ?? ""));
  return flat.length <= SNIPPET_LIMIT ? flat : `${flat.slice(0, SNIPPET_LIMIT)}…`;
}

export function proposedNodes(prov: Provenance): Node[] {
  const nodes = prov.nodes();
  return sortedStrings(nodes.keys())
    .map((uid) => nodes.get(uid)!)
    .filter((node) => node.status === STATUS_PROPOSED);
}

function shapeReports(nodes: Map<string, Node>): ReportEntry[] {
  const found: ReportEntry[] = [];
  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    if (node.status === STATUS_DISCARDED) continue;
    if (!(ORIGINS as readonly string[]).includes(node.origin)) {
      if (node.origin || !node.baseline) {
        found.push(
          makeReport(
            REPORT_BAD_ORIGIN,
            uid,
            `出所が一次回答・承認・整理・補完のいずれでもありません: 「${node.origin}」`,
          ),
        );
      }
    } else if (node.origin === APPROVAL) {
      const selfContainedQa = (node.text || "").includes("【論点】");
      if (
        !node.parents.some((link) => link.role === ROLE_TARGET) &&
        !node.baseline &&
        !selfContainedQa
      ) {
        found.push(makeReport(REPORT_NO_TARGET, uid, "承認ノードに対象（role=対象）が指定されていません"));
      }
    } else if (node.origin === ORGANIZED && node.parents.length === 0) {
      found.push(makeReport(REPORT_NO_PARENT, uid, "整理ノードに親ノードが指定されていません"));
    }
  }
  return found;
}

function routeBack(nodes: Map<string, Node>, start: string): string[] | null {
  const cameFrom = new Map<string, string>();
  const queue = [start];
  while (queue.length > 0) {
    const uid = queue.shift()!;
    const node = nodes.get(uid);
    if (!node) continue;
    for (const link of node.parents) {
      if (link.id === start) {
        const route = [uid];
        while (route[route.length - 1] !== start) {
          route.push(cameFrom.get(route[route.length - 1])!);
        }
        route.reverse();
        route.push(start);
        return route;
      }
      if (nodes.has(link.id) && !cameFrom.has(link.id)) {
        cameFrom.set(link.id, uid);
        queue.push(link.id);
      }
    }
  }
  return null;
}

function cycleReports(nodes: Map<string, Node>): ReportEntry[] {
  const found: ReportEntry[] = [];
  for (const start of sortedStrings(nodes.keys())) {
    const route = routeBack(nodes, start);
    if (route) {
      found.push(makeReport(REPORT_LINK, start, `親リンクが循環しています: ${route.join(" → ")}`));
    }
  }
  return found;
}

function linkReports(prov: Provenance, nodes: Map<string, Node>): ReportEntry[] {
  const found: ReportEntry[] = [];
  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    for (const link of node.parents) {
      if (!nodes.has(link.id)) {
        found.push(makeReport(REPORT_LINK, uid, `親ノードが存在しません: ${link.id}`));
      }
      if (!link.hash) {
        found.push(makeReport(REPORT_LINK, uid, `親リンクのハッシュが空です: ${link.id}`));
      }
    }
    if (node.path && !prov.insideRepo(node.path)) {
      found.push(makeReport(REPORT_LINK, uid, `文書パスがリポジトリ外を指しています: ${node.path}`));
    }
  }
  return found.concat(cycleReports(nodes));
}

function proposedReports(prov: Provenance): ReportEntry[] {
  return proposedNodes(prov).map((node) =>
    makeReport(REPORT_PROPOSED, node.id, snippet(prov.bodyOf(node))),
  );
}

function documentSyncReports(prov: Provenance, nodes: Map<string, Node>): ReportEntry[] {
  const found: ReportEntry[] = [];
  const registeredPaths = sortedStrings(new Set(prov.config().documents.map((e) => e.path)));
  const itemsByDoc = new Map<string, Map<string, SpecItem>>();
  for (const docPath of registeredPaths) {
    const content = prov.documentText(docPath);
    if (content === null) continue;
    const byId = new Map<string, SpecItem>();
    for (const item of parseSpecItems(content)) {
      if (!byId.has(item.id)) {
        byId.set(item.id, item);
      }
    }
    itemsByDoc.set(docPath, byId);
  }

  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    if (
      node.kind !== KIND_SPEC ||
      node.status === STATUS_DISCARDED ||
      !node.anchor ||
      !itemsByDoc.has(node.path)
    ) {
      continue;
    }
    const item = itemsByDoc.get(node.path)!.get(node.anchor);
    if (!item) {
      found.push(
        makeReport(
          REPORT_REMOVED,
          uid,
          `${node.path} から仕様アンカー ${node.anchor} が削除されています（不要なら破棄してください）`,
        ),
      );
    } else if (item.body !== node.text && !prov.isStalePredecessorText(node, item.body)) {
      found.push(
        makeReport(
          REPORT_NOT_SYNCED,
          uid,
          `${node.path}:${item.line} 文書の本文が変更されています（sdd-ui sync で反映）`,
        ),
      );
    }
  }
  return found;
}

function formatWarningReports(prov: Provenance): ReportEntry[] {
  const found: ReportEntry[] = [];
  const registeredPaths = sortedStrings(new Set(prov.config().documents.map((e) => e.path)));
  for (const docPath of registeredPaths) {
    const content = prov.documentText(docPath);
    if (content === null) continue;
    const items = parseSpecItems(content);
    const isAidlc = isAidlcManagedPath(docPath);
    if (items.length > 0 && !isAidlc) continue;
    for (const sec of findUntaggedSections(content)) {
      const hashes = "#".repeat(sec.level);
      const detail = `${docPath}:${sec.line} [${hashes} ${sec.heading}] ${sec.reason}（抜粋: ${sec.preview}）`;
      found.push({
        kind: REPORT_FORMAT_WARNING,
        uid: "",
        path: docPath,
        line: sec.line,
        heading: sec.heading,
        detail,
      });
    }
  }
  return found;
}

function originalTextReports(nodes: Map<string, Node>, rows: JournalRow[]): ReportEntry[] {
  const created = new Map<string, unknown>();
  for (const row of rows) {
    if (row.before === null && !created.has(row.uid) && row.after) {
      created.set(row.uid, row.after.text);
    }
  }
  const found: ReportEntry[] = [];
  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    if (
      (node.origin === PRIMARY || node.origin === APPROVAL) &&
      created.has(uid) &&
      node.text.trim() !== String(created.get(uid) ?? "").trim()
    ) {
      found.push(
        makeReport(
          REPORT_ORIGINAL_CHANGED,
          uid,
          `一次回答・承認の原文が作成時から変更されています: ${snippet(created.get(uid))}`,
        ),
      );
    }
  }
  return found;
}

function journalReports(store: string): ReportEntry[] {
  const found: ReportEntry[] = [];
  const logDir = path.join(store, LOG_DIR);
  if (existsSync(logDir) && statSync(logDir).isDirectory()) {
    const files = readdirSync(logDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort(compareStrings);
    for (const name of files) {
      const filePath = path.join(logDir, name);
      const times = splitLines(readFileSync(filePath, "utf8"))
        .filter((l) => l.trim())
        .map((l) => (JSON.parse(l) as JournalRow).ts);
      const sorted = [...times].sort(compareStrings);
      if (times.some((t, i) => t !== sorted[i])) {
        found.push(makeReport(REPORT_JOURNAL_CHANGED, "", `${name} の時刻が昇順になっていません`));
      }
    }
  }

  const listed = gitBuffer(store, "ls-tree", "--name-only", "HEAD", `${LOG_DIR}/`);
  if (listed) {
    const names = listed
      .toString("utf8")
      .split(/\s+/)
      .filter(Boolean);
    for (const name of names) {
      const filePath = path.join(store, name);
      const committed = gitBuffer(store, "show", `HEAD:./${name}`);
      if (committed === null) continue;
      if (!existsSync(filePath) || !statSync(filePath).isFile()) {
        found.push(
          makeReport(
            REPORT_JOURNAL_CHANGED,
            "",
            `${path.basename(filePath)} がコミット済み履歴から消失しています`,
          ),
        );
      } else {
        const current = readFileSync(filePath);
        if (current.length < committed.length || !current.subarray(0, committed.length).equals(committed)) {
          found.push(
            makeReport(
              REPORT_JOURNAL_CHANGED,
              "",
              `${path.basename(filePath)} のコミット済み行が書き換えられています`,
            ),
          );
        }
      }
    }
  }
  return found;
}

function aidlcVersionReports(prov: Provenance): ReportEntry[] {
  const problem = versionProblem(prov.repo);
  return problem ? [makeReport(REPORT_AIDLC_VERSION, "", problem)] : [];
}

/**
 * Collect consistency, pending proposal, sync drift, and format warning reports without modifying files.
 */
export function collectReports(prov: Provenance): ReportEntry[] {
  const nodes = prov.nodes();
  const rows = readAllJournal(prov.store);
  return [
    ...shapeReports(nodes),
    ...linkReports(prov, nodes),
    ...proposedReports(prov),
    ...documentSyncReports(prov, nodes),
    ...formatWarningReports(prov),
    ...originalTextReports(nodes, rows),
    ...journalReports(prov.store),
    ...aidlcVersionReports(prov),
  ];
}
