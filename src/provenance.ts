import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import yaml from "yaml";

import { checkSchema, loadConfig, type StoreConfig } from "./config.js";
import { SddUiError } from "./errors.js";
import { NODES_DIR, PROPOSALS_DIR } from "./init-store.js";
import { appendJournal, recordedAt, type JournalParentEntry } from "./journal.js";
import { findSpecItem } from "./spec-parser.js";
import { compareStrings, uniqueStrings } from "./text-utils.js";
import {
  KIND_SPEC,
  OBSERVED,
  ORGANIZED,
  STATUS_ACTIVE,
  STATUS_DISCARDED,
  STATUS_PROPOSED,
  SUPPLEMENT,
  type NodeKind,
  type NodeStatus,
} from "./vocab.js";

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const VALID_ID_RE = /^[A-Za-z][A-Za-z0-9._@-]{0,63}$/;

export interface ParentLink {
  id: string;
  role: string;
  hash: string;
}

export interface ProposalData {
  action: string;
  text: string;
  suggested_parents?: string[];
  suggested_text?: string;
  suggested_uid?: string;
  [key: string]: unknown;
}

export function normalizeIdList(value: unknown): string[] {
  if (!value) return [];
  if (typeof value === "string") {
    return uniqueStrings(value.split(",").map((s) => s.trim()).filter(Boolean));
  }
  if (Array.isArray(value)) {
    return uniqueStrings(value.map((s) => String(s).trim()).filter(Boolean));
  }
  const one = String(value).trim();
  return one ? [one] : [];
}

export function newUid(prefix: string): string {
  const seed = createHash("sha256")
    .update(`${process.hrtime.bigint()}:${randomBytes(16).toString("hex")}`)
    .digest();
  let num = BigInt(`0x${seed.toString("hex")}`);
  const base = BigInt(ALPHABET.length);
  const chars: string[] = [];
  for (let i = 0; i < 8; i++) {
    const idx = Number(num % base);
    num = num / base;
    chars.push(ALPHABET[idx]);
  }
  // Ensure first character is a lowercase letter
  chars[0] = ALPHABET[ALPHABET.indexOf(chars[0]) % 26];
  return `${prefix}-${chars.join("")}`;
}

export function validateUid(uid: unknown): string {
  const value = String(uid ?? "").trim();
  if (!VALID_ID_RE.test(value)) {
    throw new SddUiError(`ノードIDの形式が不正です: ${String(uid)}`);
  }
  return value;
}

export function fingerprintOf(
  uid: string,
  body: string,
  status: string,
  parents: ReadonlyArray<ParentLink | [string, string]>,
): string {
  const normalizedParents = parents
    .map((p): [string, string] => (Array.isArray(p) ? [p[0], p[1]] : [p.id, p.hash]))
    .sort((a, b) => compareStrings(a[0], b[0]) || compareStrings(a[1], b[1]));
  const payload = JSON.stringify([uid, String(body).trim(), status, normalizedParents]);
  return createHash("sha256").update(payload, "utf8").digest("base64url");
}

export interface NodeInit {
  id: string;
  kind: NodeKind;
  origin: string;
  status: NodeStatus;
  text: string;
  parents?: ParentLink[];
  path?: string;
  anchor?: string;
  verbatimRef?: string;
  recordedAt?: string;
  saidAt?: string;
  replacedBy?: string[];
  discardedBy?: string[];
  baseline?: boolean;
}

export class Node {
  id: string;
  kind: NodeKind;
  origin: string;
  status: NodeStatus;
  text: string;
  parents: ParentLink[];
  path: string;
  anchor: string;
  verbatimRef: string;
  recordedAt: string;
  saidAt: string;
  replacedBy: string[];
  discardedBy: string[];
  baseline: boolean;

  constructor(init: NodeInit) {
    this.id = init.id;
    this.kind = init.kind;
    this.origin = init.origin;
    this.status = init.status;
    this.text = init.text;
    this.parents = init.parents ?? [];
    this.path = init.path ?? "";
    this.anchor = init.anchor ?? "";
    this.verbatimRef = init.verbatimRef ?? "";
    this.recordedAt = init.recordedAt ?? "";
    this.saidAt = init.saidAt ?? "";
    this.replacedBy = normalizeIdList(init.replacedBy);
    this.discardedBy = normalizeIdList(init.discardedBy);
    this.baseline = Boolean(init.baseline);
  }

  get uid(): string {
    return this.id;
  }

  get parentIds(): string[] {
    return this.parents.map((p) => p.id);
  }

  roleOf(parentId: string): string {
    for (const link of this.parents) {
      if (link.id === parentId) return link.role;
    }
    return "";
  }

  toYamlObject(): Record<string, unknown> {
    const data: Record<string, unknown> = {
      id: this.id,
      kind: this.kind,
      origin: this.origin,
      status: this.status,
      location: { path: this.path, anchor: this.anchor },
      parents: this.parents.map((p) => ({ id: p.id, role: p.role, hash: p.hash })),
      text: this.text,
      recorded_at: this.recordedAt,
      verbatim_ref: this.verbatimRef,
      replaced_by: this.replacedBy,
      baseline: this.baseline,
    };
    if (this.discardedBy.length > 0) {
      data.discarded_by = this.discardedBy;
    }
    if (this.saidAt) {
      data.said_at = this.saidAt;
    }
    return data;
  }

  static fromYamlObject(data: Record<string, unknown>, fallbackId = ""): Node {
    const loc = (data.location && typeof data.location === "object" ? data.location : {}) as Record<
      string,
      unknown
    >;
    const rawParents = Array.isArray(data.parents) ? data.parents : [];
    const parents: ParentLink[] = [];
    for (const item of rawParents) {
      if (item && typeof item === "object" && "id" in item && (item as Record<string, unknown>).id) {
        const rec = item as Record<string, unknown>;
        parents.push({
          id: String(rec.id ?? ""),
          role: String(rec.role ?? ""),
          hash: String(rec.hash ?? ""),
        });
      }
    }
    return new Node({
      id: String(data.id || fallbackId),
      kind: (data.kind ? String(data.kind) : KIND_SPEC) as NodeKind,
      origin: String(data.origin ?? ""),
      status: (data.status ? String(data.status) : STATUS_ACTIVE) as NodeStatus,
      text: String(data.text ?? "").trim(),
      parents,
      path: String(loc.path ?? ""),
      anchor: String(loc.anchor ?? ""),
      verbatimRef: String(data.verbatim_ref ?? ""),
      recordedAt: String(data.recorded_at ?? ""),
      saidAt: String(data.said_at ?? ""),
      replacedBy: normalizeIdList(data.replaced_by),
      discardedBy: normalizeIdList(data.discarded_by),
      baseline: Boolean(data.baseline),
    });
  }
}

export interface CreateNodeOptions {
  kind: NodeKind;
  origin: string;
  text: string;
  parents?: Array<[string, string]>;
  op?: string;
  prefix?: string;
  uid?: string | null;
  status?: NodeStatus | null;
  path?: string;
  anchor?: string;
  verbatimRef?: string;
  baseline?: boolean;
  saidAt?: string;
  ref?: unknown;
  actor?: string;
}

export class Provenance {
  readonly store: string;
  readonly repo: string;
  private _nodes: Map<string, Node> | null = null;
  private _documents = new Map<string, string | null>();

  constructor(store: string, repo: string) {
    this.store = path.resolve(store);
    this.repo = path.resolve(repo);
  }

  get nodesDir(): string {
    return path.join(this.store, NODES_DIR);
  }

  get proposalsDir(): string {
    return path.join(this.store, PROPOSALS_DIR);
  }

  config(): StoreConfig {
    return loadConfig(this.store);
  }

  clearDocumentCache(): void {
    this._documents.clear();
  }

  nodes(): Map<string, Node> {
    if (this._nodes === null) {
      this._nodes = new Map<string, Node>();
      if (existsSync(this.nodesDir) && statSync(this.nodesDir).isDirectory()) {
        const files = readdirSync(this.nodesDir)
          .filter((f) => f.endsWith(".yml") && !f.startsWith("."))
          .sort(compareStrings);
        for (const filename of files) {
          const raw = yaml.parse(readFileSync(path.join(this.nodesDir, filename), "utf8"));
          if (raw && typeof raw === "object" && !Array.isArray(raw)) {
            const stem = filename.slice(0, -4);
            const node = Node.fromYamlObject(raw as Record<string, unknown>, stem);
            this._nodes.set(node.id, node);
          }
        }
      }
    }
    return this._nodes;
  }

  node(uid: string): Node {
    const found = this.nodes().get(String(uid));
    if (!found) {
      throw new SddUiError(`ノードが見つかりません: ${uid}`);
    }
    return found;
  }

  insideRepo(docPath: string): boolean {
    if (!docPath) return false;
    const repoResolved = path.resolve(this.repo);
    const target = path.resolve(this.repo, docPath);
    const rel = path.relative(repoResolved, target);
    return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
  }

  documentText(docPath: string): string | null {
    if (!this._documents.has(docPath)) {
      const fullPath = path.resolve(this.repo, docPath);
      const readable = Boolean(docPath) && this.insideRepo(docPath) && existsSync(fullPath) && statSync(fullPath).isFile();
      this._documents.set(docPath, readable ? readFileSync(fullPath, "utf8") : null);
    }
    return this._documents.get(docPath) ?? null;
  }

  /**
   * Detect if a non-invasive `replace` successor still sees its discarded predecessor's old body in source Markdown.
   */
  isStalePredecessorText(node: Node, docBody: string): boolean {
    if (!node.anchor || !node.path || node.text === docBody) {
      return false;
    }
    for (const other of this.nodes().values()) {
      if (
        other.id !== node.id &&
        other.status === STATUS_DISCARDED &&
        other.path === node.path &&
        other.anchor === node.anchor &&
        other.text === docBody
      ) {
        return true;
      }
    }
    return false;
  }

  bodyOf(node: Node): string {
    if (node.status === STATUS_DISCARDED) {
      return node.text;
    }
    if (node.anchor && node.path) {
      const text = this.documentText(node.path);
      if (text !== null) {
        const found = findSpecItem(text, node.anchor);
        if (found) {
          if (this.isStalePredecessorText(node, found.body)) {
            return node.text;
          }
          return found.body;
        }
      }
    }
    return node.text;
  }

  fingerprint(node: Node): string {
    return fingerprintOf(node.id, this.bodyOf(node), node.status, node.parents);
  }

  descendants(uid: string): Set<string> {
    const children = new Map<string, Set<string>>();
    for (const node of this.nodes().values()) {
      for (const link of node.parents) {
        let set = children.get(link.id);
        if (!set) {
          set = new Set<string>();
          children.set(link.id, set);
        }
        set.add(node.id);
      }
    }
    const found = new Set<string>();
    const stack = [uid];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const child of children.get(cur) ?? []) {
        if (!found.has(child)) {
          found.add(child);
          stack.push(child);
        }
      }
    }
    return found;
  }

  ancestors(uid: string): Set<string> {
    const all = this.nodes();
    const found = new Set<string>();
    const stack = [uid];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const node = all.get(cur);
      if (!node) continue;
      for (const link of node.parents) {
        if (!found.has(link.id) && all.has(link.id)) {
          found.add(link.id);
          stack.push(link.id);
        }
      }
    }
    return found;
  }

  writeNode(node: Node): void {
    mkdirSync(this.nodesDir, { recursive: true });
    const filePath = path.join(this.nodesDir, `${node.id}.yml`);
    const rendered = yaml.stringify(node.toYamlObject(), { lineWidth: 0 });
    writeFileSync(filePath, rendered, "utf8");
    this.nodes().set(node.id, node);
  }

  nextGenerationUid(currentUid: string): string {
    const base = String(currentUid).split("@", 1)[0];
    const existing = this.nodes();
    let gen = 2;
    while (existing.has(`${base}@${gen}`)) {
      gen++;
    }
    return `${base}@${gen}`;
  }

  private allocateUid(prefix: string, explicitId?: string | null): string {
    if (explicitId) {
      const uid = validateUid(explicitId);
      if (this.nodes().has(uid) || existsSync(path.join(this.nodesDir, `${uid}.yml`))) {
        throw new SddUiError(`ノードIDがすでに存在します: ${uid}`);
      }
      return uid;
    }
    for (let i = 0; i < 100; i++) {
      const uid = newUid(prefix);
      if (!this.nodes().has(uid) && !existsSync(path.join(this.nodesDir, `${uid}.yml`))) {
        return uid;
      }
    }
    throw new SddUiError("一意なノードIDを採番できませんでした");
  }

  createNode(opts: CreateNodeOptions): Node {
    const parentNodes: Array<[Node, string]> = (opts.parents ?? []).map(([pid, role]) => [
      this.node(pid),
      role,
    ]);
    const links: ParentLink[] = parentNodes.map(([parent, role]) => ({
      id: parent.id,
      role,
      hash: this.fingerprint(parent),
    }));
    let status: NodeStatus;
    if (opts.status) {
      status = opts.status;
    } else if (
      opts.origin === SUPPLEMENT ||
      (opts.kind === KIND_SPEC && links.length === 0 && !opts.baseline && opts.origin !== OBSERVED)
    ) {
      status = STATUS_PROPOSED;
    } else {
      status = STATUS_ACTIVE;
    }

    const nodeId = this.allocateUid(
      opts.prefix || (opts.kind === KIND_SPEC ? "SPEC" : "QA"),
      opts.uid,
    );
    const node = new Node({
      id: nodeId,
      kind: opts.kind,
      origin: opts.origin,
      status,
      text: String(opts.text).trim(),
      parents: links,
      path: opts.path ?? "",
      anchor: opts.anchor ?? "",
      verbatimRef: opts.verbatimRef ?? "",
      recordedAt: recordedAt(),
      saidAt: opts.saidAt ?? "",
      baseline: Boolean(opts.baseline),
    });
    this.writeNode(node);
    appendJournal({
      store: this.store,
      op: opts.op ?? "register",
      uid: node.id,
      before: null,
      after: Provenance.snapshot(node),
      parents: this.parentEntries(parentNodes, links),
      ref: opts.ref ?? (opts.verbatimRef || null),
      actor: opts.actor ?? "ai",
    });
    return node;
  }

  updateText(node: Node, text: string, op = "sync", actor = "tool"): void {
    const before = Provenance.snapshot(node);
    node.text = String(text).trim();
    this.writeNode(node);
    appendJournal({
      store: this.store,
      op,
      uid: node.id,
      before,
      after: Provenance.snapshot(node),
      actor,
    });
  }

  approveProposal(
    node: Node,
    opts: { reason?: string; ref?: unknown; actor?: string } = {},
  ): void {
    const before = Provenance.snapshot(node);
    const parentNodes: Array<[Node, string]> = node.parents.map((link) => [
      this.node(link.id),
      link.role,
    ]);
    node.parents = parentNodes.map(([parent, role]) => ({
      id: parent.id,
      role,
      hash: this.fingerprint(parent),
    }));
    node.status = STATUS_ACTIVE;
    this.writeNode(node);
    this.clearProposal(node.id);
    appendJournal({
      store: this.store,
      op: "approve",
      uid: node.id,
      before,
      after: Provenance.snapshot(node),
      parents: this.parentEntries(parentNodes, node.parents),
      reason: opts.reason || null,
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }

  revalidateNode(
    node: Node,
    opts: { reason?: string; ref?: unknown; actor?: string } = {},
  ): void {
    const before = Provenance.snapshot(node);
    const parentNodes: Array<[Node, string]> = node.parents.map((link) => [
      this.node(link.id),
      link.role,
    ]);
    node.parents = parentNodes.map(([parent, role]) => ({
      id: parent.id,
      role,
      hash: this.fingerprint(parent),
    }));
    node.text = this.bodyOf(node);
    if (node.status === STATUS_PROPOSED) {
      node.status = STATUS_ACTIVE;
      if (node.kind === KIND_SPEC && node.origin === SUPPLEMENT && node.parents.length > 0) {
        node.origin = ORGANIZED;
      }
    }
    this.writeNode(node);
    this.clearProposal(node.id);
    appendJournal({
      store: this.store,
      op: "revalidate",
      uid: node.id,
      before,
      after: Provenance.snapshot(node),
      parents: this.parentEntries(parentNodes, node.parents),
      reason: opts.reason || null,
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }

  rebindNode(
    node: Node,
    newParents: Array<[string, string]>,
    opts: { reason?: string; ref?: unknown; actor?: string } = {},
  ): void {
    const before = Provenance.snapshot(node);
    const parentNodes: Array<[Node, string]> = newParents.map(([pid, role]) => [
      this.node(pid),
      role,
    ]);
    node.parents = parentNodes.map(([parent, role]) => ({
      id: parent.id,
      role,
      hash: this.fingerprint(parent),
    }));
    node.text = this.bodyOf(node);
    if (node.status === STATUS_PROPOSED) {
      node.status = STATUS_ACTIVE;
      if (node.kind === KIND_SPEC && node.origin === SUPPLEMENT && node.parents.length > 0) {
        node.origin = ORGANIZED;
      }
    }
    this.writeNode(node);
    this.clearProposal(node.id);
    appendJournal({
      store: this.store,
      op: "rebind",
      uid: node.id,
      before,
      after: Provenance.snapshot(node),
      parents: this.parentEntries(parentNodes, node.parents),
      reason: opts.reason || null,
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }

  discardNode(
    node: Node,
    opts: {
      reason?: string;
      ref?: unknown;
      replacedBy?: string[];
      discardedBy?: string[];
      actor?: string;
    } = {},
  ): void {
    const before = Provenance.snapshot(node);
    node.status = STATUS_DISCARDED;
    const repl = normalizeIdList(opts.replacedBy);
    if (repl.length > 0) {
      node.replacedBy = repl;
    }
    const dby = normalizeIdList(opts.discardedBy);
    if (dby.length > 0) {
      node.discardedBy = dby;
    }
    this.writeNode(node);
    this.clearProposal(node.id);
    appendJournal({
      store: this.store,
      op: "discard",
      uid: node.id,
      before,
      after: Provenance.snapshot(node),
      reason: opts.reason || null,
      ref: opts.ref ?? null,
      actor: opts.actor ?? "human",
    });
  }

  loadProposals(): Record<string, ProposalData> {
    const merged: Record<string, ProposalData> = {};
    if (!existsSync(this.proposalsDir) || !statSync(this.proposalsDir).isDirectory()) {
      return merged;
    }
    const files = readdirSync(this.proposalsDir)
      .filter((f) => f.endsWith(".json"))
      .sort(compareStrings);
    for (const filename of files) {
      let data: unknown;
      try {
        data = JSON.parse(readFileSync(path.join(this.proposalsDir, filename), "utf8"));
      } catch {
        continue;
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        continue;
      }
      const rec = data as Record<string, unknown>;
      if ("action" in rec && "text" in rec) {
        const uid = String(rec.uid || filename.slice(0, -5));
        const copy: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(rec)) {
          if (k !== "uid") copy[k] = v;
        }
        merged[uid] = copy as ProposalData;
      } else {
        for (const [k, v] of Object.entries(rec)) {
          if (v && typeof v === "object") {
            merged[k] = v as ProposalData;
          }
        }
      }
    }
    return merged;
  }

  saveProposal(
    uid: string,
    action: string,
    text: string,
    suggestedParents: string[] = [],
    suggestedText = "",
    suggestedUid = "",
  ): ProposalData {
    this.node(uid);
    mkdirSync(this.proposalsDir, { recursive: true });
    const entry: Record<string, unknown> = { uid, action, text };
    if (suggestedParents.length > 0) {
      entry.suggested_parents = [...suggestedParents];
    }
    if (suggestedText) {
      entry.suggested_text = suggestedText;
    }
    if (suggestedUid) {
      entry.suggested_uid = suggestedUid;
    }
    writeFileSync(
      path.join(this.proposalsDir, `${uid}.json`),
      `${JSON.stringify(entry, null, 2)}\n`,
      "utf8",
    );
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(entry)) {
      if (k !== "uid") out[k] = v;
    }
    return out as ProposalData;
  }

  clearProposal(uid: string): boolean {
    const filePath = path.join(this.proposalsDir, `${uid}.json`);
    if (existsSync(filePath) && statSync(filePath).isFile()) {
      unlinkSync(filePath);
      return true;
    }
    return false;
  }

  private parentEntries(parentNodes: Array<[Node, string]>, links: ParentLink[]): JournalParentEntry[] {
    const hashes = new Map(links.map((l) => [l.id, l.hash]));
    return parentNodes.map(([parent, role]) => ({
      uid: parent.id,
      role,
      text: this.bodyOf(parent),
      fingerprint: hashes.get(parent.id) ?? "",
    }));
  }

  static snapshot(node: Node): Record<string, unknown> {
    const snap: Record<string, unknown> = {
      text: node.text,
      status: node.status,
      parents: node.parents.map((p) => ({ id: p.id, role: p.role, hash: p.hash })),
    };
    if (node.replacedBy.length > 0) {
      snap.replaced_by = node.replacedBy;
    }
    if (node.discardedBy.length > 0) {
      snap.discarded_by = node.discardedBy;
    }
    return snap;
  }
}

export function openProvenance(store: string, repo?: string | null): Provenance {
  const storePath = path.resolve(store);
  checkSchema(storePath);
  const repoPath = repo ? path.resolve(repo) : path.dirname(storePath);
  return new Provenance(storePath, repoPath);
}
