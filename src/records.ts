import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { isAidlcManagedPath } from "./aidlc-version.js";
import { findDocumentEntry, normalizeDocumentPath, saveConfig } from "./config.js";
import { SddUiError } from "./errors.js";
import { parseSaidAt, resolveCommit } from "./history.js";
import { appendJournal } from "./journal.js";
import { runCheck } from "./marks.js";
import { normalizeIdList, type Node, type Provenance } from "./provenance.js";
import { uniqueStrings } from "./text-utils.js";
import {
  APPROVAL,
  KIND_ANSWER,
  KIND_QUESTION,
  KIND_SPEC,
  OBSERVED,
  ORGANIZED,
  PREFIX_QA,
  PREFIX_SPEC,
  PRIMARY,
  ROLE_PREMISE,
  ROLE_TARGET,
  STATUS_ACTIVE,
  STATUS_DISCARDED,
  STATUS_PROPOSED,
  SUPPLEMENT,
} from "./vocab.js";

function registeredPath(prov: Provenance, doc: string): string {
  const docPath = normalizeDocumentPath(doc, prov.repo);
  findDocumentEntry(prov.config(), docPath);
  return docPath;
}

function dedupePairs(pairs: Array<[string, string]>): Array<[string, string]> {
  const seen = new Set<string>();
  const out: Array<[string, string]> = [];
  for (const [uid, role] of pairs) {
    const key = String(uid);
    if (!seen.has(key)) {
      seen.add(key);
      out.push([key, role]);
    }
  }
  return out;
}

function parentsFirst(nodes: Node[]): Node[] {
  let remaining = [...nodes];
  const ordered: Node[] = [];
  while (remaining.length > 0) {
    const waiting = new Set(remaining.map((n) => n.id));
    const ready = remaining.filter((node) => {
      for (const link of node.parents) {
        if (link.id !== node.id && waiting.has(link.id)) {
          return false;
        }
      }
      return true;
    });
    const step = ready.length > 0 ? ready[0] : remaining[0];
    ordered.push(step);
    remaining = remaining.filter((n) => n !== step);
  }
  return ordered;
}

export function docAdd(prov: Provenance, rawPath: string): string {
  const docPath = normalizeDocumentPath(rawPath, prov.repo);
  const config = prov.config();
  if (config.documents.some((entry) => entry.path === docPath)) {
    throw new SddUiError(`文書はすでに登録されています: ${docPath}`);
  }
  if (!prov.insideRepo(docPath)) {
    throw new SddUiError(`文書がリポジトリの外を指しています: ${docPath}`);
  }
  const fullPath = path.join(prov.repo, docPath);
  if (!existsSync(fullPath) || !statSync(fullPath).isFile()) {
    throw new SddUiError(`文書ファイルが存在しません: ${fullPath}`);
  }
  config.documents.push({ path: docPath });
  saveConfig(prov.store, config);
  return docPath;
}

export function baselineSet(prov: Provenance, commit?: string | null): string {
  const resolved = resolveCommit(prov.repo, commit || "HEAD");
  if (!resolved) {
    throw new SddUiError(`コミットを解決できません: ${commit || "HEAD"}`);
  }
  const config = prov.config();
  config.baseline_commit = resolved;
  saveConfig(prov.store, config);
  appendJournal({
    store: prov.store,
    op: "baseline",
    uid: "",
    before: null,
    after: { baseline_commit: resolved },
  });
  return resolved;
}

export function ask(
  prov: Provenance,
  text: string,
  premises: readonly string[] = [],
  doc?: string | null,
  uid?: string | null,
): string {
  const docPath = doc ? registeredPath(prov, doc) : "";
  const parents = dedupePairs(premises.map((pid) => [pid, ROLE_PREMISE]));
  const node = prov.createNode({
    kind: KIND_QUESTION,
    origin: SUPPLEMENT,
    text,
    parents,
    op: "ask",
    prefix: PREFIX_QA,
    uid,
    path: docPath,
    actor: "ai",
  });
  return node.id;
}

export interface AnswerOptions {
  origin: string;
  text: string;
  to?: readonly string[];
  premises?: readonly string[];
  doc?: string | null;
  verbatimRef?: string;
  saidAt?: string | null;
  replaces?: string | null;
  op?: string;
  ref?: unknown;
  thread?: string | null;
  uid?: string | null;
  actor?: string;
}

export function answer(prov: Provenance, opts: AnswerOptions): string {
  const to = opts.to ?? [];
  const premises = opts.premises ?? [];
  if (opts.origin !== PRIMARY && opts.origin !== APPROVAL) {
    throw new SddUiError(`回答の出所は ${PRIMARY} か ${APPROVAL} を指定してください: ${opts.origin}`);
  }
  if (opts.origin === APPROVAL && to.length === 0 && !opts.saidAt) {
    throw new SddUiError("承認には対象（--to）を1つ以上指定してください");
  }

  let old: Node | null = null;
  if (opts.replaces) {
    old = prov.node(opts.replaces);
    if (old.kind !== KIND_ANSWER) {
      throw new SddUiError(`--replaces には回答・承認ノードを指定してください: ${opts.replaces}`);
    }
    if (old.status === STATUS_DISCARDED) {
      throw new SddUiError(`${opts.replaces} はすでに破棄済みのため置き換えできません`);
    }
    if (to.includes(opts.replaces) || premises.includes(opts.replaces)) {
      throw new SddUiError(`--to / --premise に置き換え対象の ${opts.replaces} は指定できません`);
    }
  }

  const stamp = opts.saidAt ? parseSaidAt(opts.saidAt) : "";
  const parents = dedupePairs([
    ...to.map((pid): [string, string] => [pid, ROLE_TARGET]),
    ...premises.map((pid): [string, string] => [pid, ROLE_PREMISE]),
  ]);

  let docPath = "";
  if (opts.doc) {
    docPath = registeredPath(prov, opts.doc);
  } else if (opts.thread) {
    docPath = normalizeDocumentPath(opts.thread, prov.repo);
  }

  if (old) {
    const below = prov.descendants(old.id);
    const bad = parents.map(([pid]) => pid).filter((pid) => below.has(pid));
    if (bad.length > 0) {
      throw new SddUiError(`${old.id} の子孫 ${bad.join("、")} は新しい回答の親にできません`);
    }
  }

  // Pre-validate all parents and proposed targets before mutating state
  const allNodes = prov.nodes();
  for (const [pid] of parents) {
    prov.node(pid);
  }
  const proposedTargets: Node[] = [];
  const chosenTargets = new Set(to);
  const marked = new Set(runCheck(prov).marks.map((m) => m.uid));
  for (const targetId of uniqueStrings(to)) {
    const target = prov.node(targetId);
    if (target.status === STATUS_PROPOSED) {
      for (const link of target.parents) {
        const p = allNodes.get(link.id);
        if (!p) {
          throw new SddUiError(`${target.id} の親 ${link.id} が見つかりません`);
        }
        if (p.status === STATUS_DISCARDED) {
          throw new SddUiError(
            `${target.id} の親 ${link.id} は破棄済みのため承認できません（rebind または discard を使用してください）`,
          );
        }
        if (marked.has(link.id) && !chosenTargets.has(link.id)) {
          throw new SddUiError(
            `${target.id} の親 ${link.id} が失効しています（先に親を再有効化してください）`,
          );
        }
      }
      proposedTargets.push(target);
    }
  }

  const actor = opts.actor ?? "human";
  for (const target of parentsFirst(proposedTargets)) {
    prov.approveProposal(target, {
      reason: `回答（${opts.origin}）により承認`,
      ref: opts.ref ?? (opts.verbatimRef || null),
      actor,
    });
  }

  const node = prov.createNode({
    kind: KIND_ANSWER,
    origin: opts.origin,
    text: opts.text,
    parents,
    op: opts.op ?? "answer",
    prefix: PREFIX_QA,
    uid: opts.uid,
    status: STATUS_ACTIVE,
    path: docPath,
    verbatimRef: opts.verbatimRef ?? "",
    baseline: Boolean(stamp),
    saidAt: stamp,
    ref: opts.ref ?? (opts.verbatimRef || null),
    actor,
  });

  if (old) {
    prov.discardNode(old, {
      reason: opts.text,
      ref: opts.verbatimRef || null,
      replacedBy: [node.id],
      actor,
    });
  }
  return node.id;
}

export function register(
  prov: Provenance,
  opts: {
    doc?: string | null;
    origin: string;
    text: string;
    parents?: readonly string[];
    uid?: string | null;
    anchor?: string;
    baseline?: boolean;
  },
): string {
  const parents = opts.parents ?? [];
  const validSpecOrigins: readonly string[] = [ORGANIZED, SUPPLEMENT, OBSERVED];
  if (!validSpecOrigins.includes(opts.origin) && !(opts.baseline && opts.origin === "")) {
    throw new SddUiError(
      `仕様の出所は ${ORGANIZED} / ${SUPPLEMENT} / ${OBSERVED} のいずれかを指定してください: ${opts.origin}`,
    );
  }
  if (opts.origin === ORGANIZED && parents.length === 0) {
    throw new SddUiError("整理ノードには親（--parent）を1つ以上指定してください");
  }
  const docPath = opts.doc ? registeredPath(prov, opts.doc) : "";
  const deduped = dedupePairs(parents.map((pid) => [pid, ROLE_PREMISE]));
  const node = prov.createNode({
    kind: KIND_SPEC,
    origin: opts.origin,
    text: opts.text,
    parents: deduped,
    op: "register",
    prefix: PREFIX_SPEC,
    uid: opts.uid,
    path: docPath,
    anchor: opts.anchor || opts.uid || "",
    baseline: Boolean(opts.baseline),
    actor: "ai",
  });
  if (!node.anchor) {
    node.anchor = node.id;
    prov.writeNode(node);
  }
  return node.id;
}

export function approve(
  prov: Provenance,
  rawUids: readonly string[],
  opts: { reason?: string; ref?: unknown; actor?: string } = {},
): string[] {
  const uids = uniqueStrings(rawUids);
  if (uids.length === 0) {
    throw new SddUiError("承認するノードIDを指定してください");
  }
  const nodes = uids.map((uid) => prov.node(uid));
  const chosen = new Set(uids);
  const marked = new Set(runCheck(prov).marks.map((m) => m.uid));
  const allNodes = prov.nodes();

  for (const node of nodes) {
    if (node.status === STATUS_DISCARDED) {
      throw new SddUiError(`${node.id} は破棄済みのため承認できません`);
    }
    if (node.status !== STATUS_PROPOSED) {
      throw new SddUiError(
        `${node.id} は提案中ではありません（失効の再有効化は revalidate を使ってください）`,
      );
    }
    for (const link of node.parents) {
      const parent = allNodes.get(link.id);
      if (!parent) {
        throw new SddUiError(`${node.id} の親 ${link.id} が見つかりません`);
      }
      if (parent.status === STATUS_DISCARDED) {
        throw new SddUiError(
          `${node.id} の親 ${link.id} は破棄済みのため承認できません（rebind または discard を使用してください）`,
        );
      }
      if (marked.has(link.id) && !chosen.has(link.id)) {
        throw new SddUiError(
          `${node.id} の親 ${link.id} が失効しています（先に親を再有効化してください）`,
        );
      }
    }
  }

  const ordered = parentsFirst(nodes);
  for (const node of ordered) {
    prov.approveProposal(node, {
      reason: opts.reason ?? "",
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }
  return ordered.map((n) => n.id);
}

export function revalidate(
  prov: Provenance,
  rawUids: readonly string[],
  opts: { reason?: string; ref?: unknown; actor?: string } = {},
): string[] {
  const uids = uniqueStrings(rawUids);
  if (uids.length === 0) {
    throw new SddUiError("再有効化するノードIDを指定してください");
  }
  const nodes = uids.map((uid) => prov.node(uid));
  const chosen = new Set(uids);
  const marked = new Set(runCheck(prov).marks.map((m) => m.uid));
  const allNodes = prov.nodes();

  for (const node of nodes) {
    if (node.status === STATUS_DISCARDED) {
      throw new SddUiError(`${node.id} は破棄済みのため再有効化できません`);
    }
    if (node.parents.length === 0) {
      throw new SddUiError(`${node.id} は親を持たないため再有効化の対象外です`);
    }
    for (const link of node.parents) {
      const parent = allNodes.get(link.id);
      if (!parent) {
        throw new SddUiError(`${node.id} の親 ${link.id} が見つかりません`);
      }
      if (parent.status === STATUS_DISCARDED) {
        throw new SddUiError(
          `${node.id} の親 ${link.id} は破棄済みです（新しい親へ rebind するか破棄してください）`,
        );
      }
      if (marked.has(link.id) && !chosen.has(link.id)) {
        throw new SddUiError(
          `${node.id} の親 ${link.id} も失効しています（親を先に、または同時に再有効化してください）`,
        );
      }
    }
  }

  const ordered = parentsFirst(nodes);
  for (const node of ordered) {
    prov.revalidateNode(node, {
      reason: opts.reason ?? "",
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }
  return ordered.map((n) => n.id);
}

export function rebind(
  prov: Provenance,
  uid: string,
  newParents: readonly string[],
  opts: { role?: string; reason?: string; ref?: unknown; actor?: string } = {},
): string {
  const node = prov.node(uid);
  if (node.status === STATUS_DISCARDED) {
    throw new SddUiError(`${node.id} は破棄済みのため親を付け替えられません`);
  }
  const parentIds = uniqueStrings(newParents);
  if (parentIds.length === 0) {
    throw new SddUiError("付け替え先の親ノードIDを1つ以上指定してください");
  }
  const desc = prov.descendants(node.id);
  const marked = new Set(runCheck(prov).marks.map((m) => m.uid));
  const defaultRole = opts.role ?? ROLE_PREMISE;
  const pairs: Array<[string, string]> = [];

  for (const pid of parentIds) {
    if (pid === node.id) {
      throw new SddUiError("自分自身を親には指定できません");
    }
    if (desc.has(pid)) {
      throw new SddUiError(`子孫ノード ${pid} は親に指定できません（循環参照になります）`);
    }
    const parent = prov.node(pid);
    if (parent.status === STATUS_DISCARDED) {
      throw new SddUiError(`破棄済みノード ${pid} は親に指定できません`);
    }
    if (marked.has(pid)) {
      throw new SddUiError(
        `失効中のノード ${pid} は付け替え先にできません（先に親を再有効化してください）`,
      );
    }
    const existingRole = node.roleOf(pid) || defaultRole;
    pairs.push([pid, existingRole]);
  }

  prov.rebindNode(node, pairs, {
    reason: opts.reason ?? "",
    ref: opts.ref ?? null,
    actor: opts.actor ?? "human",
  });
  return node.id;
}

export function discard(
  prov: Provenance,
  rawUids: readonly string[],
  opts: {
    reason?: string;
    ref?: unknown;
    replacedBy?: readonly string[];
    discardedBy?: readonly string[];
    actor?: string;
  } = {},
): string[] {
  const uids = uniqueStrings(rawUids);
  if (uids.length === 0) {
    throw new SddUiError("破棄するノードIDを指定してください");
  }
  const nodes = uids.map((uid) => prov.node(uid));
  for (const node of nodes) {
    if (node.status === STATUS_DISCARDED) {
      throw new SddUiError(`${node.id} はすでに破棄済みです`);
    }
  }
  const replIds = normalizeIdList(opts.replacedBy);
  if (replIds.length > 0) {
    if (nodes.length !== 1) {
      throw new SddUiError("--replaced-by は破棄するノードが1つのときのみ指定できます");
    }
    const desc = prov.descendants(nodes[0].id);
    for (const rid of replIds) {
      const target = prov.node(rid);
      if (target.id === nodes[0].id) {
        throw new SddUiError("置き換え先に破棄ノード自身は指定できません");
      }
      if (target.status === STATUS_DISCARDED) {
        throw new SddUiError(`置き換え先 ${rid} は破棄済みのため指定できません`);
      }
      if (desc.has(target.id)) {
        throw new SddUiError(`置き換え先 ${rid} は ${nodes[0].id} の子孫のため指定できません`);
      }
    }
  }
  const dbyIds = normalizeIdList(opts.discardedBy);
  for (const did of dbyIds) {
    prov.node(did);
  }
  for (const node of nodes) {
    prov.discardNode(node, {
      reason: opts.reason ?? "",
      ref: opts.ref ?? null,
      replacedBy: replIds,
      discardedBy: dbyIds,
      actor: opts.actor ?? "human",
    });
  }
  return nodes.map((n) => n.id);
}

export interface ReplaceItemInput {
  uid?: string | null;
  text: string;
  parents?: readonly string[];
  origin?: string;
  path?: string;
}

export interface ReplaceResult {
  discarded: string;
  created: string[];
  markdown_written: boolean;
  markdown_skipped_reason?: string;
}

export function replace(
  prov: Provenance,
  oldUid: string,
  newItems: readonly ReplaceItemInput[],
  opts: { reason?: string; ref?: unknown; actor?: string; writeMarkdown?: boolean } = {},
): ReplaceResult {
  const oldNode = prov.node(oldUid);
  if (oldNode.status === STATUS_DISCARDED) {
    throw new SddUiError(`${oldNode.id} はすでに破棄済みのため差し替えできません`);
  }
  if (!Array.isArray(newItems) || newItems.length === 0) {
    throw new SddUiError("後継ノードの定義を1件以上指定してください");
  }

  const allNodes = prov.nodes();
  const marked = new Set(runCheck(prov).marks.map((m) => m.uid));
  const defaultParents = oldNode.parents
    .map((l) => l.id)
    .filter((pid) => {
      const p = allNodes.get(pid);
      return Boolean(p && p.status !== STATUS_DISCARDED && !marked.has(pid));
    });

  const prepared: Array<{
    uid: string | null;
    text: string;
    parents: Array<[string, string]>;
    origin: string;
    path: string;
  }> = [];

  for (const spec of newItems) {
    const text = String(spec.text ?? "").trim();
    if (!text) {
      throw new SddUiError("後継ノードの本文が空です");
    }
    const parentIds = uniqueStrings(
      spec.parents && spec.parents.length > 0 ? spec.parents : defaultParents,
    );
    for (const pid of parentIds) {
      if (pid === oldNode.id) {
        throw new SddUiError(`旧ノード自身 ${pid} は後継ノードの親にできません`);
      }
      const parent = prov.node(pid);
      if (parent.status === STATUS_DISCARDED) {
        throw new SddUiError(`破棄済みノード ${pid} は後継ノードの親にできません`);
      }
      if (marked.has(pid)) {
        throw new SddUiError(
          `失効中のノード ${pid} は後継ノードの親にできません（先に親を確定してください）`,
        );
      }
    }
    let origin =
      spec.origin ||
      (oldNode.origin === ORGANIZED || oldNode.origin === OBSERVED ? oldNode.origin : ORGANIZED);
    if (origin === ORGANIZED && parentIds.length === 0) {
      origin = SUPPLEMENT;
    }
    prepared.push({
      uid: spec.uid || null,
      text,
      parents: parentIds.map((pid) => [pid, ROLE_PREMISE]),
      origin,
      path: spec.path || oldNode.path,
    });
  }

  const aidlcManaged = Boolean(oldNode.path && isAidlcManagedPath(oldNode.path));
  const baseAnchor = oldNode.anchor || oldNode.id.split("@", 1)[0];
  const actor = opts.actor ?? "human";
  const newStatus = actor === "human" ? STATUS_ACTIVE : STATUS_PROPOSED;
  const createdUids: string[] = [];

  for (const item of prepared) {
    let targetUid = item.uid;
    if (!targetUid && oldNode.path && prepared.length === 1) {
      targetUid = prov.nextGenerationUid(oldNode.id);
    }
    const isGenUid = Boolean(targetUid && targetUid.startsWith(`${baseAnchor}@`));
    const targetAnchor =
      oldNode.path && prepared.length === 1 && (!item.uid || isGenUid)
        ? baseAnchor
        : (targetUid ?? "");

    const node = prov.createNode({
      kind: KIND_SPEC,
      origin: item.origin,
      text: item.text,
      parents: item.parents,
      op: "replace",
      prefix: PREFIX_SPEC,
      uid: targetUid,
      status: newStatus,
      path: item.path,
      anchor: targetAnchor,
      ref: opts.ref ?? null,
      actor,
    });
    if (!node.anchor) {
      node.anchor = node.id;
      prov.writeNode(node);
    }
    createdUids.push(node.id);
  }

  prov.discardNode(oldNode, {
    reason: opts.reason || `${createdUids.join(", ")} へ差し替え`,
    ref: opts.ref ?? null,
    replacedBy: createdUids,
    actor,
  });

  // Strict non-invasive sidecar policy: never mutate source Markdown files
  const writeMarkdown = opts.writeMarkdown ?? true;
  const result: ReplaceResult = {
    discarded: oldNode.id,
    created: createdUids,
    markdown_written: false,
  };
  if (writeMarkdown && oldNode.path && prov.insideRepo(oldNode.path)) {
    result.markdown_skipped_reason = aidlcManaged ? "aidlc_managed" : "non_invasive_policy";
  }
  return result;
}
