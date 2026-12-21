import { readAllJournal } from "./journal.js";
import {
  effectiveStatus,
  indexRecorded,
  oneLine,
  reasonLines,
  recordedEntry,
  runCheck,
  type MarkEntry,
} from "./marks.js";
import type { Node, Provenance } from "./provenance.js";
import { collapseWhitespace, sortedStrings } from "./text-utils.js";
import {
  STATE_INVALIDATED,
  STATUS_ACTIVE,
  STATUS_DISCARDED,
  STATUS_LABELS,
  STATUS_PROPOSED,
  type EffectiveStatus,
} from "./vocab.js";

export const TREE_TEXT_LIMIT = 56;

export function buildChildrenMap(nodes: Map<string, Node>): Map<string, Set<string>> {
  const children = new Map<string, Set<string>>();
  for (const node of nodes.values()) {
    for (const link of node.parents) {
      let set = children.get(link.id);
      if (!set) {
        set = new Set<string>();
        children.set(link.id, set);
      }
      set.add(node.id);
    }
  }
  return children;
}

export interface TreeNodeEntry {
  uid: string;
  kind: string;
  origin: string;
  status: string;
  effective_status: EffectiveStatus;
  text: string;
  mark: MarkEntry | null;
  repeated: boolean;
  children: TreeNodeEntry[];
}

export interface TreeResult {
  direction: "up" | "down";
  root: TreeNodeEntry;
}

export function buildTree(prov: Provenance, uid: string, up = false): TreeResult {
  const nodes = prov.nodes();
  prov.node(uid);
  const marks = new Map(runCheck(prov).marks.map((m) => [m.uid, m]));
  const invalidated = new Set(marks.keys());
  const children = buildChildrenMap(nodes);

  const neighbours = (current: string): string[] => {
    if (up) {
      return sortedStrings(
        new Set(nodes.get(current)!.parents.map((l) => l.id).filter((pid) => nodes.has(pid))),
      );
    }
    return sortedStrings(children.get(current) ?? []);
  };

  const build = (current: string, branch: Set<string>): TreeNodeEntry => {
    const node = nodes.get(current)!;
    const repeated = branch.has(current);
    const entry: TreeNodeEntry = {
      uid: current,
      kind: node.kind,
      origin: node.origin,
      status: node.status,
      effective_status: effectiveStatus(node, invalidated),
      text: prov.bodyOf(node),
      mark: marks.get(current) ?? null,
      repeated,
      children: [],
    };
    if (!repeated) {
      const nextBranch = new Set(branch);
      nextBranch.add(current);
      entry.children = neighbours(current).map((child) => build(child, nextBranch));
    }
    return entry;
  };

  return {
    direction: up ? "up" : "down",
    root: build(uid, new Set()),
  };
}

function treeLine(entry: TreeNodeEntry): string {
  const label = entry.origin || "導入前";
  let text = collapseWhitespace(entry.text);
  if (text.length > TREE_TEXT_LIMIT) {
    text = `${text.slice(0, TREE_TEXT_LIMIT)}…`;
  }
  let badge = "";
  if (entry.effective_status === STATE_INVALIDATED) badge = "   ⚠ 失効";
  else if (entry.effective_status === STATUS_PROPOSED) badge = "   ● 提案中";
  else if (entry.effective_status === STATUS_DISCARDED) badge = "   × 破棄";
  const repeated = entry.repeated ? "   （既出）" : "";
  return `${entry.uid} [${label}] ${text}${badge}${repeated}`;
}

export function formatTree(data: TreeResult): string {
  const lines = [treeLine(data.root)];
  const walk = (entry: TreeNodeEntry, indent: string): void => {
    entry.children.forEach((child, index) => {
      const last = index === entry.children.length - 1;
      lines.push(`${indent}${last ? "└─ " : "├─ "}${treeLine(child)}`);
      walk(child, indent + (last ? "   " : "│  "));
    });
  };
  walk(data.root, "");
  return lines.join("\n");
}

export interface ShowParentEntry {
  uid: string;
  role: string;
  origin: string;
  status: string;
  recorded_text: string | null;
  current_text: string | null;
}

export interface ShowResult {
  uid: string;
  kind: string;
  origin: string;
  status: string;
  effective_status: EffectiveStatus;
  location: { path: string; anchor: string };
  verbatim_ref: string;
  recorded_at: string;
  text: string;
  parents: ShowParentEntry[];
  mark: MarkEntry | null;
  children: string[];
  journal: Array<{ ts: string; op: string; actor: string; reason: string }>;
  said_at?: string;
  replaced_by?: string[];
}

export function showNode(prov: Provenance, uid: string): ShowResult {
  const nodes = prov.nodes();
  const node = prov.node(uid);
  const marks = new Map(runCheck(prov).marks.map((m) => [m.uid, m]));
  const invalidated = new Set(marks.keys());
  const rows = readAllJournal(prov.store);
  const recorded = indexRecorded(rows);
  const children = buildChildrenMap(nodes);

  const parents: ShowParentEntry[] = node.parents.map((link) => {
    const entry = recordedEntry(recorded, uid, link.id, link.hash);
    const parent = nodes.get(link.id);
    return {
      uid: link.id,
      role: link.role,
      origin: parent ? parent.origin : "",
      status: parent ? effectiveStatus(parent, invalidated) : "missing",
      recorded_text: entry ? entry.text : null,
      current_text: parent ? prov.bodyOf(parent) : null,
    };
  });

  const data: ShowResult = {
    uid,
    kind: node.kind,
    origin: node.origin,
    status: node.status,
    effective_status: effectiveStatus(node, invalidated),
    location: { path: node.path, anchor: node.anchor },
    verbatim_ref: node.verbatimRef,
    recorded_at: node.recordedAt,
    text: prov.bodyOf(node),
    parents,
    mark: marks.get(uid) ?? null,
    children: sortedStrings(children.get(uid) ?? []),
    journal: rows
      .filter((row) => row.uid === uid)
      .map((row) => ({
        ts: row.ts,
        op: row.op,
        actor: row.actor ?? "",
        reason: row.reason ?? "",
      })),
  };
  if (node.saidAt) data.said_at = node.saidAt;
  if (node.replacedBy.length > 0) data.replaced_by = [...node.replacedBy];
  return data;
}

export function formatShow(data: ShowResult): string {
  const origin = data.origin || "導入前";
  const effLabel = STATUS_LABELS[data.effective_status] ?? data.effective_status;
  let location = data.location.path || "なし";
  if (data.location.anchor) location += ` #${data.location.anchor}`;
  const lines = [
    data.uid,
    `  種別: ${data.kind} / 出所: ${origin}`,
    `  状態: ${effLabel}（保存状態: ${data.status}）`,
    `  場所: ${location}`,
    `  参照元: ${data.verbatim_ref || "なし"}`,
    `  記録時刻: ${data.recorded_at}`,
  ];
  if (data.said_at) lines.push(`  発言時刻: ${data.said_at}`);
  if (data.replaced_by && data.replaced_by.length > 0) {
    lines.push(`  後継ノード: ${data.replaced_by.join(", ")}`);
  }
  lines.push(`  本文: ${data.text}`);
  if (data.parents.length > 0) {
    lines.push("  親:");
    for (const parent of data.parents) {
      lines.push(`    ${parent.uid}（${parent.role}）`);
      lines.push(`      記録時点: ${oneLine(parent.recorded_text)}`);
      lines.push(`      現在: ${oneLine(parent.current_text)}`);
    }
  } else {
    lines.push("  親: なし");
  }
  if (data.mark) {
    lines.push("  失効: あり");
    for (const reason of data.mark.reasons) {
      for (const rl of reasonLines(reason)) {
        lines.push(`    ${rl}`);
      }
    }
  } else {
    lines.push("  失効: なし");
  }
  lines.push(`  子: ${data.children.length > 0 ? data.children.join(", ") : "なし"}`);
  lines.push("  履歴:");
  for (const row of data.journal) {
    const suffix = row.reason ? ` (${row.reason})` : "";
    lines.push(`    ${row.ts} ${row.op}${suffix}`);
  }
  return lines.join("\n");
}

export interface DocumentSummary {
  path: string;
  total: number;
  active: number;
  invalidated: number;
  proposed: number;
  discarded: number;
}

export function listDocuments(prov: Provenance): { documents: DocumentSummary[] } {
  const marks = new Set(runCheck(prov).marks.map((m) => m.uid));
  const allNodes = Array.from(prov.nodes().values());
  const result: DocumentSummary[] = prov.config().documents.map((entry) => {
    const docPath = entry.path;
    const own = allNodes.filter((n) => n.path === docPath);
    const counts: Record<EffectiveStatus, number> = {
      [STATUS_ACTIVE]: 0,
      [STATE_INVALIDATED]: 0,
      [STATUS_PROPOSED]: 0,
      [STATUS_DISCARDED]: 0,
    };
    for (const node of own) {
      const eff = effectiveStatus(node, marks);
      counts[eff]++;
    }
    return {
      path: docPath,
      total: own.length,
      active: counts[STATUS_ACTIVE],
      invalidated: counts[STATE_INVALIDATED],
      proposed: counts[STATUS_PROPOSED],
      discarded: counts[STATUS_DISCARDED],
    };
  });
  return { documents: result };
}

export function formatDocuments(data: { documents: DocumentSummary[] }): string {
  if (data.documents.length === 0) return "管理対象の文書がありません。";
  const lines: string[] = [];
  for (const entry of data.documents) {
    lines.push(`文書 ${entry.path}（計 ${entry.total}件）`);
    lines.push(
      `  有効: ${entry.active} / 失効: ${entry.invalidated} / 提案中: ${entry.proposed} / 破棄: ${entry.discarded}`,
    );
  }
  return lines.join("\n");
}
