import { readAllJournal, type JournalParentEntry, type JournalRow } from "./journal.js";
import type { Node, Provenance } from "./provenance.js";
import { collectReports, REPORT_PROPOSED, type ReportEntry } from "./reports.js";
import { collapseWhitespace, compareStrings, sortedStrings } from "./text-utils.js";
import {
  CAUSE_DISCARDED,
  CAUSE_LABELS,
  CAUSE_REVALIDATED,
  CAUSE_REVISED,
  STATE_INVALIDATED,
  STATUS_DISCARDED,
  STATUS_PROPOSED,
  type EffectiveStatus,
  type InvalidationCause,
} from "./vocab.js";

export interface InvalidationReason {
  parent: string;
  role: string;
  cause: InvalidationCause;
  cause_label: string;
  recorded_text: string | null;
  current_text: string;
  replaced_by?: string[];
  replacement_texts?: Record<string, string>;
}

export interface MarkEntry {
  uid: string;
  origin: string;
  status: string;
  direct: boolean;
  reasons: InvalidationReason[];
}

export class CheckResult {
  readonly marks: MarkEntry[];
  readonly reports: ReportEntry[];

  constructor(marks: MarkEntry[], reports: ReportEntry[]) {
    this.marks = marks;
    this.reports = reports;
  }

  get gateBlocked(): boolean {
    const hasProposed = this.reports.some((r) => r.kind === REPORT_PROPOSED);
    return this.marks.length > 0 || hasProposed;
  }

  toDict(): { gate_blocked: boolean; marks: MarkEntry[]; reports: ReportEntry[] } {
    return {
      gate_blocked: this.gateBlocked,
      marks: this.marks,
      reports: this.reports,
    };
  }

  toJson(): string {
    return JSON.stringify(this.toDict(), null, 2);
  }

  formatText(): string {
    if (this.marks.length === 0 && this.reports.length === 0) {
      return "失効ノードも警告もありません。すべての仕様は整合しています。";
    }
    const lines: string[] = [];
    for (const mark of this.marks) {
      lines.push(`失効: ${mark.uid} [${mark.origin || "導入前"}]`);
      for (const reason of mark.reasons) {
        for (const rl of reasonLines(reason)) {
          lines.push(`  ${rl}`);
        }
      }
    }
    for (const report of this.reports) {
      const subject = report.uid ? `${report.uid} ` : "";
      lines.push(`報告（${report.kind}）: ${subject}${report.detail}`);
    }
    return lines.join("\n");
  }
}

function matchesScope(node: Node, scopes: string[]): boolean {
  if (scopes.length === 0) return true;
  for (const raw of scopes) {
    const token = raw.trim();
    if (!token) continue;
    const prefix = `${token.replace(/\/+$/, "")}/`;
    if (node.path === token || (node.path && node.path.startsWith(prefix))) {
      return true;
    }
    if (node.id === token || node.id.startsWith(token)) {
      return true;
    }
  }
  return false;
}

export function indexRecorded(rows: JournalRow[]): Map<string, JournalParentEntry[]> {
  const index = new Map<string, JournalParentEntry[]>();
  for (const row of rows) {
    for (const parent of row.parents ?? []) {
      const key = `${row.uid}\0${parent.uid}`;
      let list = index.get(key);
      if (!list) {
        list = [];
        index.set(key, list);
      }
      list.push(parent);
    }
  }
  return index;
}

export function recordedEntry(
  index: Map<string, JournalParentEntry[]>,
  uid: string,
  parentUid: string,
  storedHash: string,
): JournalParentEntry | null {
  const entries = index.get(`${uid}\0${parentUid}`) ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].fingerprint === storedHash) {
      return entries[i];
    }
  }
  return entries.length > 0 ? entries[entries.length - 1] : null;
}

/**
 * Dynamically compute direct and cascading invalidations and collect consistency reports.
 */
export function runCheck(prov: Provenance, scopes: readonly string[] = []): CheckResult {
  const nodes = prov.nodes();
  const fingerprints = new Map<string, string>();
  const currentFingerprint = (uid: string): string => {
    let fp = fingerprints.get(uid);
    if (fp === undefined) {
      fp = prov.fingerprint(nodes.get(uid)!);
      fingerprints.set(uid, fp);
    }
    return fp;
  };

  const recorded = indexRecorded(readAllJournal(prov.store));
  const live = new Set<string>();
  for (const [uid, node] of nodes.entries()) {
    if (node.status !== STATUS_DISCARDED) {
      live.add(uid);
    }
  }

  const revised = new Map<string, InvalidationReason[]>();
  for (const uid of live) {
    const node = nodes.get(uid)!;
    const reasons: InvalidationReason[] = [];
    for (const link of node.parents) {
      const parentUid = link.id;
      const stored = link.hash;
      const parent = nodes.get(parentUid);
      if (!parent || !stored || stored === currentFingerprint(parentUid)) {
        continue;
      }
      const entry = recordedEntry(recorded, uid, parentUid, stored);
      const recordedText = entry ? entry.text : null;
      const currentText = prov.bodyOf(parent);
      let cause: InvalidationCause;
      if (parent.status === STATUS_DISCARDED) {
        cause = CAUSE_DISCARDED;
      } else if (recordedText !== null && recordedText !== currentText) {
        cause = CAUSE_REVISED;
      } else {
        cause = CAUSE_REVALIDATED;
      }
      const reasonEntry: InvalidationReason = {
        parent: parentUid,
        role: link.role,
        cause,
        cause_label: CAUSE_LABELS[cause],
        recorded_text: recordedText,
        current_text: currentText,
      };
      if (cause === CAUSE_DISCARDED && parent.replacedBy.length > 0) {
        reasonEntry.replaced_by = [...parent.replacedBy];
        const replTexts: Record<string, string> = {};
        for (const rid of parent.replacedBy) {
          const rnode = nodes.get(rid);
          if (rnode) replTexts[rid] = prov.bodyOf(rnode);
        }
        reasonEntry.replacement_texts = replTexts;
      }
      reasons.push(reasonEntry);
    }
    if (reasons.length > 0) {
      reasons.sort((a, b) => compareStrings(a.parent, b.parent));
      revised.set(uid, reasons);
    }
  }

  const above = new Map<string, string[]>();
  const inherited = new Map<string, Set<string>>();
  for (const uid of live) {
    const node = nodes.get(uid)!;
    above.set(
      uid,
      sortedStrings(node.parents.map((l) => l.id).filter((pid) => live.has(pid))),
    );
    inherited.set(uid, new Set<string>());
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const uid of live) {
      const inh = inherited.get(uid)!;
      for (const up of above.get(uid)!) {
        for (const anc of inherited.get(up)!) {
          if (anc !== uid && !inh.has(anc)) {
            inh.add(anc);
            changed = true;
          }
        }
        if (revised.has(up) && up !== uid && !inh.has(up)) {
          inh.add(up);
          changed = true;
        }
      }
    }
  }

  const scopeList = scopes.map((s) => String(s).trim()).filter(Boolean);
  const marks: MarkEntry[] = [];
  for (const uid of sortedStrings(live)) {
    const isDirect = revised.has(uid);
    const hasInherited = (inherited.get(uid)?.size ?? 0) > 0;
    if (!isDirect && !hasInherited) continue;
    const node = nodes.get(uid)!;
    if (scopeList.length > 0 && !matchesScope(node, scopeList)) continue;
    marks.push({
      uid,
      origin: node.origin,
      status: node.status,
      direct: isDirect,
      reasons: revised.get(uid) ?? [],
    });
  }

  let allReports = collectReports(prov);
  if (scopeList.length > 0) {
    allReports = allReports.filter((rep) => {
      if (rep.uid) {
        const n = nodes.get(rep.uid);
        return Boolean(n && matchesScope(n, scopeList));
      }
      if (rep.path) {
        const rpath = String(rep.path);
        return scopeList.some(
          (s) => rpath === s || rpath.startsWith(`${s.replace(/\/+$/, "")}/`),
        );
      }
      return true;
    });
  }
  return new CheckResult(marks, allReports);
}

export function effectiveStatus(node: Node, invalidatedUids: ReadonlySet<string>): EffectiveStatus {
  if (node.status === STATUS_DISCARDED) return STATUS_DISCARDED;
  if (invalidatedUids.has(node.id)) return STATE_INVALIDATED;
  if (node.status === STATUS_PROPOSED) return STATUS_PROPOSED;
  return node.status;
}

export function oneLine(text: unknown): string {
  if (text === null || text === undefined) {
    return "（履歴に記録がありません）";
  }
  const flat = collapseWhitespace(String(text));
  return flat.length <= 80 ? flat : `${flat.slice(0, 80)}…`;
}

export function reasonLines(reason: InvalidationReason): string[] {
  const label = reason.cause_label || CAUSE_LABELS[reason.cause] || reason.cause;
  return [
    `変更された親: ${reason.parent}（${reason.role}）原因: ${label}`,
    `  記録時点: ${oneLine(reason.recorded_text)}`,
    `  現在: ${oneLine(reason.current_text)}`,
  ];
}
