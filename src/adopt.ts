import path from "node:path";

import type { Node, Provenance } from "./provenance.js";
import { compareStrings, escapeRegex, sortedStrings, uniqueStrings } from "./text-utils.js";
import {
  ACTION_REBIND,
  KIND_ANSWER,
  KIND_QUESTION,
  KIND_SPEC,
  STATUS_DISCARDED,
  STATUS_PROPOSED,
} from "./vocab.js";

const UNICODE_HYPHENS_RE = /[\u2010\u2011\u2012\u2013\u2014]/g;
const ID_REF_GLOBAL_RE = /\b((?:FR|NFR|AC|BR|ADR|SC|REQ|US)-?\d+(?:\.\d+)*[a-z]?)\b/g;
const CROSS_QA_REF_GLOBAL_RE =
  /([A-Za-z0-9._/-]+-questions\.md)[`」』）\s]*(?:の|\s+|#)\s*([QR])-?(\d+)\b/g;
const SAME_STAGE_QA_REF_GLOBAL_RE = /(?<![A-Za-z0-9_-])([QR])-?(\d+)(?![A-Za-z0-9_.-])/g;
const KIRO_REQ_LIST_GLOBAL_RE =
  /(?:_Requirements:\s*([^_\n]+)_|\|\s*\**Requirements\**\s*\|\s*([^|\n]+)\|)/gi;
const SPECKIT_US_TAG_GLOBAL_RE = /\[US(\d+)\]/gi;
const SPECKIT_DEPENDS_ON_GLOBAL_RE = /depends\s+on\s+([^\n;.)]+)/gi;
const SPECKIT_TASK_ID_GLOBAL_RE = /\b(T\d{2,4}[a-z]?)\b/g;

const STAGE_RANKS: ReadonlyArray<[string, number]> = [
  ["intent-capture", 0],
  ["market-research", 0],
  ["feasibility", 0],
  ["scope-definition", 0],
  ["approval-handoff", 0],
  ["reverse-engineering", 0],
  ["practices-discovery", 0],
  ["requirements-analysis", 1],
  ["requirements", 1],
  ["user-stories", 1],
  ["domain-design", 2],
  ["application-design", 2],
  ["contract-design", 2],
  ["units-generation", 3],
  ["delivery-planning", 4],
  ["functional-design", 5],
  ["construction", 5],
  ["nfr-requirements", 5],
  ["nfr-design", 5],
  ["infrastructure-design", 5],
  ["verification", 6],
  ["operation", 6],
];

const SDD_FILE_RANKS: Record<string, number> = {
  "requirements.md": 1,
  "spec.md": 1,
  "research.md": 2,
  "data-model.md": 3,
  "design.md": 3,
  "plan.md": 3,
  "tasks.md": 4,
};

function normalizeHyphens(text: string): string {
  return text.replace(UNICODE_HYPHENS_RE, "-");
}

export function stageRank(docPath: string): number {
  const norm = String(docPath || "").replace(/\\/g, "/");
  for (const [key, rank] of STAGE_RANKS) {
    if (norm.includes(`/${key}/`) || norm.startsWith(`${key}/`)) {
      return rank;
    }
  }
  const fname = norm ? path.posix.basename(norm).toLowerCase() : "";
  if (fname in SDD_FILE_RANKS) {
    return SDD_FILE_RANKS[fname];
  }
  return 3;
}

function createsCycle(
  childId: string,
  candidateParentId: string,
  plannedParents: Map<string, Set<string>>,
): boolean {
  const stack = [candidateParentId];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === childId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const p of plannedParents.get(cur) ?? []) {
      stack.push(p);
    }
  }
  return false;
}

function matchesScope(node: Node, scopes: string[]): boolean {
  if (scopes.length === 0) return true;
  for (const token of scopes) {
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

function answerAndQuestionText(prov: Provenance, ans: Node, nodes: Map<string, Node>): string {
  const parts = [prov.bodyOf(ans)];
  for (const link of ans.parents) {
    const q = nodes.get(link.id);
    if (q) parts.push(prov.bodyOf(q));
  }
  return parts.join("\n");
}

function inferSpecParents(
  prov: Provenance,
  node: Node,
  nodes: Map<string, Node>,
  plannedParents: Map<string, Set<string>>,
): { candidates: string[]; reasons: string[] } {
  const body = prov.bodyOf(node);
  const myRank = stageRank(node.path);
  const candidates: string[] = [];
  const reasons: string[] = [];

  const canAdd = (pid: string): boolean => {
    if (pid === node.id || candidates.includes(pid)) return false;
    const parent = nodes.get(pid);
    if (!parent || parent.status === STATUS_DISCARDED) return false;
    return !createsCycle(node.id, pid, plannedParents);
  };

  // 1. ID hierarchy (e.g. FR-1.1 -> FR-1) at same or upstream rank
  if (node.id.includes(".")) {
    const dot = node.id.lastIndexOf(".");
    const parentId = node.id.slice(0, dot);
    if (canAdd(parentId) && stageRank(nodes.get(parentId)!.path) <= myRank) {
      candidates.push(parentId);
      reasons.push(`ID階層: ${parentId} の下位項目`);
      return { candidates, reasons };
    }
  }

  // 1.5 Explicit cross-stage Q&A reference (e.g., feedback rework from downstream questions file)
  const crossQa: string[] = [];
  for (const m of body.matchAll(CROSS_QA_REF_GLOBAL_RE)) {
    const refFile = m[1].replace(/^\.\//, "");
    const refTag = `${m[2].toUpperCase()}${Number(m[3])}`;
    for (const ans of nodes.values()) {
      if (ans.kind !== KIND_ANSWER || ans.status === STATUS_DISCARDED || !ans.path) continue;
      if (ans.anchor === refTag && ans.path.endsWith(refFile) && canAdd(ans.id)) {
        crossQa.push(ans.id);
      }
    }
  }
  if (crossQa.length > 0) {
    const uniq = uniqueStrings(crossQa);
    candidates.push(...uniq);
    reasons.push(`明示的Q&A参照（手戻り反映）: ${uniq.join(", ")}`);
  }

  // 2. Explicit same-stage Q&A references
  if (node.path) {
    const stageDir = path.posix.dirname(node.path);
    const stageAnswers = Array.from(nodes.values()).filter(
      (n) =>
        n.kind === KIND_ANSWER &&
        n.status !== STATUS_DISCARDED &&
        n.path &&
        path.posix.dirname(n.path) === stageDir,
    );
    const bodyWithoutCross = body.replace(CROSS_QA_REF_GLOBAL_RE, "");
    const explicitTags = new Set<string>();
    for (const m of bodyWithoutCross.matchAll(SAME_STAGE_QA_REF_GLOBAL_RE)) {
      explicitTags.add(`${m[1].toUpperCase()}${Number(m[2])}`);
    }
    const explicitQa = stageAnswers
      .filter((ans) => explicitTags.has(ans.anchor) && canAdd(ans.id))
      .map((ans) => ans.id);
    if (explicitQa.length > 0) {
      const picked = explicitQa.slice(0, 3);
      candidates.push(...picked);
      reasons.push(`本文中の同ステージQ&A明示参照: ${picked.join(", ")}`);
    } else {
      const idWordRe = new RegExp(`\\b${escapeRegex(node.id)}\\b`);
      const directQa = stageAnswers
        .filter((ans) => idWordRe.test(answerAndQuestionText(prov, ans, nodes)) && canAdd(ans.id))
        .map((ans) => ans.id);
      if (directQa.length > 0) {
        const picked = directQa.slice(0, 2);
        candidates.push(...picked);
        reasons.push(`同ステージQ&Aで直接言及: ${picked.join(", ")}`);
      }
    }
  }

  // 3a. Kiro `_Requirements: 1, 3, 7_` / `| Requirements | 1, 3, 7 |`
  const kiroReqHits: string[] = [];
  for (const m of body.matchAll(KIRO_REQ_LIST_GLOBAL_RE)) {
    const rawList = m[1] || m[2] || "";
    for (const numMatch of rawList.matchAll(/\d+(?:\.\d+)*/g)) {
      const num = numMatch[0];
      let cand = `REQ-${num}`;
      if (!nodes.has(cand) && num.includes(".")) {
        cand = `REQ-${num.split(".", 1)[0]}`;
      }
      if (canAdd(cand) && stageRank(nodes.get(cand)!.path) < myRank) {
        candidates.push(cand);
        kiroReqHits.push(cand);
      }
    }
  }
  if (kiroReqHits.length > 0) {
    reasons.push(`Kiro要件参照: ${uniqueStrings(kiroReqHits).join(", ")}`);
  }

  // 3b. Spec Kit `[US1]` story tag & `depends on T007, T008`
  const usHits: string[] = [];
  for (const numStr of uniqueStrings(Array.from(body.matchAll(SPECKIT_US_TAG_GLOBAL_RE), (m) => m[1]))) {
    const cand = `US-${Number(numStr)}`;
    if (canAdd(cand) && stageRank(nodes.get(cand)!.path) < myRank) {
      candidates.push(cand);
      usHits.push(cand);
    }
  }
  if (usHits.length > 0) {
    reasons.push(`User Story参照: ${usHits.join(", ")}`);
  }

  const depHits: string[] = [];
  for (const segMatch of body.matchAll(SPECKIT_DEPENDS_ON_GLOBAL_RE)) {
    const tids = uniqueStrings(Array.from(segMatch[1].matchAll(SPECKIT_TASK_ID_GLOBAL_RE), (m) => m[1]));
    for (const tid of tids) {
      if (canAdd(tid) && stageRank(nodes.get(tid)!.path) <= myRank) {
        candidates.push(tid);
        depHits.push(tid);
      }
    }
  }
  if (depHits.length > 0) {
    reasons.push(`明示的タスク依存: ${depHits.join(", ")}`);
  }

  // 4. Strictly upstream explicit spec ID references
  const normBody = normalizeHyphens(body);
  const refHits: string[] = [];
  for (const refId of uniqueStrings(Array.from(normBody.matchAll(ID_REF_GLOBAL_RE), (m) => m[1]))) {
    if (!canAdd(refId)) continue;
    const refNode = nodes.get(refId)!;
    if (refNode.kind !== KIND_SPEC) continue;
    if (stageRank(refNode.path) >= myRank) continue;
    candidates.push(refId);
    refHits.push(refId);
    if (refHits.length >= 2) break;
  }
  if (refHits.length > 0) {
    reasons.push(`上流仕様参照: ${refHits.join(", ")}`);
  }

  return { candidates, reasons };
}

function inferQuestionExplicitParents(
  prov: Provenance,
  qNode: Node,
  nodes: Map<string, Node>,
  plannedParents: Map<string, Set<string>>,
): { candidates: string[]; reasons: string[] } {
  const myRank = stageRank(qNode.path);
  const qText = prov.bodyOf(qNode);
  const candidates: string[] = [];
  const refHits: string[] = [];
  const allowSameRank = (qNode.anchor || "").startsWith("CL-");

  const canAdd = (pid: string): boolean => {
    if (pid === qNode.id || candidates.includes(pid)) return false;
    const parent = nodes.get(pid);
    if (!parent || parent.status === STATUS_DISCARDED || parent.kind !== KIND_SPEC) return false;
    const rRank = stageRank(parent.path);
    if (allowSameRank ? rRank > myRank : rRank >= myRank) return false;
    return !createsCycle(qNode.id, pid, plannedParents);
  };

  for (const refId of uniqueStrings(
    Array.from(normalizeHyphens(qText).matchAll(ID_REF_GLOBAL_RE), (m) => m[1]),
  )) {
    if (canAdd(refId)) {
      candidates.push(refId);
      refHits.push(refId);
      if (refHits.length >= 2) break;
    }
  }
  if (refHits.length > 0) {
    return { candidates, reasons: [`本文中で上流仕様IDを明示参照: ${refHits.join(", ")}`] };
  }
  return { candidates: [], reasons: [] };
}

export interface AdoptProposedItem {
  uid: string;
  kind: string;
  path: string;
  suggested_parents: string[];
  reasons: string[];
  rationale: string;
}

export interface AdoptUnresolvedItem {
  uid: string;
  path: string;
  reason: string;
}

export interface AdoptResult {
  dry_run: boolean;
  total_targets: number;
  proposed_count: number;
  unresolved_count: number;
  proposed: AdoptProposedItem[];
  unresolved: AdoptUnresolvedItem[];
}

/**
 * Deterministic brownfield parent inference: proposes parent links as AI proposals without mutating nodes.
 */
export function adoptUnparented(
  prov: Provenance,
  opts: { scopes?: readonly string[]; dryRun?: boolean } = {},
): AdoptResult {
  const nodes = prov.nodes();
  const scopeList = (opts.scopes ?? []).map((s) => String(s).trim()).filter(Boolean);
  const dryRun = Boolean(opts.dryRun);

  const targets: Node[] = [];
  for (const uid of sortedStrings(nodes.keys())) {
    const n = nodes.get(uid)!;
    if (n.status === STATUS_DISCARDED || n.parents.length > 0 || !matchesScope(n, scopeList)) {
      continue;
    }
    if (n.kind === KIND_SPEC && n.status === STATUS_PROPOSED) {
      targets.push(n);
    } else if (
      (n.kind === KIND_QUESTION || n.kind === KIND_ANSWER) &&
      (stageRank(n.path) >= 2 || (n.anchor || "").startsWith("CL-"))
    ) {
      targets.push(n);
    }
  }

  targets.sort((a, b) => {
    const ra = stageRank(a.path);
    const rb = stageRank(b.path);
    if (ra !== rb) return ra - rb;
    const ka = a.kind === KIND_QUESTION || a.kind === KIND_ANSWER ? 0 : 1;
    const kb = b.kind === KIND_QUESTION || b.kind === KIND_ANSWER ? 0 : 1;
    if (ka !== kb) return ka - kb;
    return compareStrings(a.id, b.id);
  });

  const plannedParents = new Map<string, Set<string>>();
  for (const [uid, node] of nodes.entries()) {
    plannedParents.set(uid, new Set(node.parents.map((l) => l.id)));
  }

  const proposed: AdoptProposedItem[] = [];
  const unresolved: AdoptUnresolvedItem[] = [];

  for (const node of targets) {
    const { candidates, reasons } =
      node.kind === KIND_QUESTION || node.kind === KIND_ANSWER
        ? inferQuestionExplicitParents(prov, node, nodes, plannedParents)
        : inferSpecParents(prov, node, nodes, plannedParents);

    if (candidates.length === 0) {
      if (node.kind === KIND_SPEC) {
        unresolved.push({
          uid: node.id,
          path: node.path,
          reason:
            "ID階層・上流参照・同ステージQ&Aから親候補を推論できませんでした（手動で親を指定するか破棄・補完承認してください）",
        });
      }
      continue;
    }

    const planned = plannedParents.get(node.id)!;
    for (const c of candidates) planned.add(c);

    const rationale = `【途中導入の親推論】${reasons.join(" / ")}。確認のうえ親リンクを確定してください。`;
    if (!dryRun) {
      prov.saveProposal(node.id, ACTION_REBIND, rationale, candidates);
    }
    proposed.push({
      uid: node.id,
      kind: node.kind,
      path: node.path,
      suggested_parents: candidates,
      reasons,
      rationale,
    });
  }

  return {
    dry_run: dryRun,
    total_targets: targets.length,
    proposed_count: proposed.length,
    unresolved_count: unresolved.length,
    proposed,
    unresolved,
  };
}

export function formatAdoptText(result: AdoptResult): string {
  const lines = [
    `途中導入の親推論結果: 対象 ${result.total_targets} 件 / 提案生成 ${result.proposed_count} 件 / 未解決 ${result.unresolved_count} 件${result.dry_run ? "（dry-run）" : ""}`,
  ];
  for (const item of result.proposed) {
    lines.push(
      `  提案: ${item.uid} ← [${item.suggested_parents.join(", ")}]（${item.reasons.join(" / ")}）`,
    );
  }
  for (const item of result.unresolved) {
    lines.push(`  未解決: ${item.uid}（${item.path || "文書未紐付け"}）: ${item.reason}`);
  }
  if (result.proposed_count > 0 && !result.dry_run) {
    lines.push("次の手順: `sdd-ui serve` を開き、推論された親リンクを確認・承認してください。");
  }
  return lines.join("\n");
}
