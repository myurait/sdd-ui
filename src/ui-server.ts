import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { buildContext, formatContextMarkdown, type ContextOverrideEntry } from "./context.js";
import { SddUiError } from "./errors.js";
import { appendJournal, readAllJournal, type JournalRow } from "./journal.js";
import { effectiveStatus, runCheck, type MarkEntry } from "./marks.js";
import { openProvenance, type Node, type ProposalData, type Provenance } from "./provenance.js";
import { approve, discard, rebind, replace, revalidate, type ReplaceItemInput } from "./records.js";
import type { ReportEntry } from "./reports.js";
import { parseSpecItems } from "./spec-parser.js";
import { syncDocuments } from "./sync.js";
import { compareStrings, sortedStrings, splitLines, uniqueStrings } from "./text-utils.js";
import { buildChildrenMap } from "./views.js";
import {
  ACTION_APPROVE,
  ACTION_DISCARD,
  ACTION_REBIND,
  ACTION_REPLACE,
  ACTION_REVALIDATE,
  STATUS_DISCARDED,
  type EffectiveStatus,
} from "./vocab.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const UI_HTML_FILE = "canvas.html";

export function resolveCanvasHtmlPath(): string {
  const candidates = [
    path.join(HERE, "ui_assets", UI_HTML_FILE),
    path.resolve(HERE, "..", "..", "src", "ui_assets", UI_HTML_FILE),
    path.resolve(HERE, "..", "src", "ui_assets", UI_HTML_FILE),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new SddUiError(`UIファイルが見つかりません: ${UI_HTML_FILE}`);
}

export interface UiNodePayload {
  uid: string;
  kind: string;
  origin: string;
  status: string;
  effective_status: EffectiveStatus;
  title: string;
  body: string;
  text: string;
  path: string;
  anchor: string;
  line: number;
  verbatim_ref: string;
  recorded_at: string;
  parents: Array<{
    uid: string;
    role: string;
    origin: string;
    status: string;
    text: string;
    replaced_by: string[];
  }>;
  children: string[];
  mark: MarkEntry | null;
  proposal: ProposalData | null;
  journal: Array<{ ts: string; op: string; actor: string; reason: string }>;
  discard?: {
    reason: string;
    at: string;
    replaced_by: string[];
    discarded_by: string[];
    replacements: Array<{ uid: string; text: string }>;
    replaced_text: string;
  };
}

export interface UiStatePayload {
  project_id?: string;
  name: string;
  gate_blocked: boolean;
  counts: {
    active: number;
    invalidated: number;
    proposed: number;
    discarded: number;
  };
  nodes: UiNodePayload[];
  reports: ReportEntry[];
  documents: Array<{
    path: string;
    node_uids: string[];
    content: string;
  }>;
  overrides: ContextOverrideEntry[];
  context_markdown: string;
}

function splitTitleBody(node: Node, fullText: string, parsedTitle: string): [string, string] {
  const raw = String(fullText || "").trim();
  if (raw.includes("【論点】") && raw.includes("【決定・回答】")) {
    const idx = raw.indexOf("【決定・回答】");
    const before = raw.slice(0, idx);
    const after = raw.slice(idx + "【決定・回答】".length);
    const qLines = splitLines(before)
      .map((ln) => ln.trim())
      .filter(Boolean);
    const firstQ = qLines.length > 0 ? qLines[0].replace("【論点】", "").trim() : node.id;
    const extraQ = qLines.slice(1).join("\n").trim();
    const ansBody = after.trim();
    const body = extraQ ? `${ansBody}\n\n---\n（問い・選択肢）\n${extraQ}` : ansBody;
    return [firstQ, body];
  }
  if (parsedTitle && parsedTitle !== raw) {
    let body = raw;
    if (body.startsWith(`${parsedTitle}\n`)) {
      body = body.slice(parsedTitle.length + 1).trim();
    }
    return [parsedTitle, body || raw];
  }
  const lines = splitLines(raw);
  if (lines.length >= 2) {
    return [lines[0].trim(), lines.slice(1).join("\n").trim()];
  }
  return [parsedTitle || node.id, raw];
}

export function buildUiState(prov: Provenance): UiStatePayload {
  const nodes = prov.nodes();
  const check = runCheck(prov);
  const marksByUid = new Map(check.marks.map((m) => [m.uid, m]));
  const invalidated = new Set(marksByUid.keys());
  const childrenMap = buildChildrenMap(nodes);
  const proposals = prov.loadProposals();
  const rows = readAllJournal(prov.store);

  const discards = new Map<string, JournalRow>();
  const journalByUid = new Map<
    string,
    Array<{ ts: string; op: string; actor: string; reason: string }>
  >();
  for (const row of rows) {
    if (!row.uid) continue;
    let list = journalByUid.get(row.uid);
    if (!list) {
      list = [];
      journalByUid.set(row.uid, list);
    }
    list.push({
      ts: row.ts,
      op: row.op,
      actor: row.actor ?? "",
      reason: row.reason ?? "",
    });
    if (row.op === "discard") {
      discards.set(row.uid, row);
    }
  }

  const docLines = new Map<string, Map<string, number>>();
  const docTitles = new Map<string, Map<string, string>>();
  for (const entry of prov.config().documents) {
    const docPath = entry.path;
    const text = prov.documentText(docPath);
    if (text === null) continue;
    const linesMap = new Map<string, number>();
    const titlesMap = new Map<string, string>();
    for (const item of parseSpecItems(text)) {
      if (!linesMap.has(item.id)) linesMap.set(item.id, item.line);
      if (!titlesMap.has(item.id)) titlesMap.set(item.id, item.title);
    }
    docLines.set(docPath, linesMap);
    docTitles.set(docPath, titlesMap);
  }

  const uiNodes: UiNodePayload[] = [];
  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    const eff = effectiveStatus(node, invalidated);
    const lineNo = docLines.get(node.path)?.get(node.anchor) ?? 0;
    const parsedTitle = docTitles.get(node.path)?.get(node.anchor) ?? "";
    const fullText = prov.bodyOf(node);
    const [nodeTitle, nodeBody] = splitTitleBody(node, fullText, parsedTitle);

    const parentEntries = node.parents.map((link) => {
      const p = nodes.get(link.id);
      return {
        uid: link.id,
        role: link.role,
        origin: p ? p.origin : "",
        status: p ? effectiveStatus(p, invalidated) : "missing",
        text: p ? prov.bodyOf(p) : "",
        replaced_by: p ? [...p.replacedBy] : [],
      };
    });

    const entry: UiNodePayload = {
      uid: node.id,
      kind: node.kind,
      origin: node.origin,
      status: node.status,
      effective_status: eff,
      title: nodeTitle,
      body: nodeBody,
      text: fullText,
      path: node.path,
      anchor: node.anchor,
      line: lineNo,
      verbatim_ref: node.verbatimRef,
      recorded_at: node.recordedAt,
      parents: parentEntries,
      children: sortedStrings(childrenMap.get(node.id) ?? []),
      mark: marksByUid.get(node.id) ?? null,
      proposal: proposals[node.id] ?? null,
      journal: (journalByUid.get(node.id) ?? []).slice(-10),
    };

    if (node.status === STATUS_DISCARDED) {
      const drow = discards.get(node.id);
      const repls = [...node.replacedBy];
      entry.discard = {
        reason: drow?.reason ?? "",
        at: drow?.ts ?? "",
        replaced_by: repls,
        discarded_by: [...node.discardedBy],
        replacements: repls
          .filter((rid) => nodes.has(rid))
          .map((rid) => ({ uid: rid, text: prov.bodyOf(nodes.get(rid)!) })),
        replaced_text:
          repls.length > 0 && nodes.has(repls[0]) ? prov.bodyOf(nodes.get(repls[0])!) : "",
      };
    }

    uiNodes.push(entry);
  }

  const documents = prov.config().documents.map((docEntry) => {
    const docPath = docEntry.path;
    const docNodes = uiNodes
      .filter((n) => n.path === docPath)
      .sort((a, b) => (a.line || 1e9) - (b.line || 1e9) || compareStrings(a.uid, b.uid));
    return {
      path: docPath,
      node_uids: docNodes.map((n) => n.uid),
      content: prov.documentText(docPath) ?? "",
    };
  });

  const ctxData = buildContext(prov);
  return {
    name: path.basename(prov.repo),
    gate_blocked: check.gateBlocked,
    counts: ctxData.counts,
    nodes: uiNodes,
    reports: check.reports,
    documents,
    overrides: ctxData.overrides,
    context_markdown: formatContextMarkdown(ctxData),
  };
}

const AI_ACTION_MAP: Record<string, string> = {
  [ACTION_APPROVE]: "approve",
  [ACTION_REVALIDATE]: "revalidate",
  [ACTION_REBIND]: "rebind",
  [ACTION_REPLACE]: "replace",
  [ACTION_DISCARD]: "discard",
};

const UI_ACTIONS: ReadonlySet<string> = new Set([
  "approve",
  "revalidate",
  "rebind",
  "replace",
  "discard",
  "dismiss_proposal",
]);

export interface UiActionInput {
  uid: string;
  action: "approve" | "revalidate" | "rebind" | "replace" | "discard" | "dismiss_proposal";
  reason?: string;
  parents?: string[];
  text?: string;
  new_uid?: string;
  new_items?: ReplaceItemInput[];
  write_markdown?: boolean;
  replaced_by?: string[];
  discarded_by?: string[];
}

export interface AppliedUiAction {
  uid: string;
  action: string;
  created?: string[];
  parents?: string[];
  override?: boolean;
  ai_recommended?: string;
}

export function applyUiActions(prov: Provenance, actions: unknown): AppliedUiAction[] {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new SddUiError("確定する操作が空です");
  }
  actions.forEach((item: unknown, index) => {
    const entry = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    if (!entry || typeof entry.uid !== "string" || !entry.uid.trim()) {
      throw new SddUiError(`操作 ${index + 1} に uid がありません`);
    }
    if (typeof entry.action !== "string" || !UI_ACTIONS.has(entry.action)) {
      throw new SddUiError(`操作 ${index + 1}（${entry.uid}）の action が不正です: ${String(entry.action)}`);
    }
  });
  const typedActions = actions as UiActionInput[];
  const proposals = prov.loadProposals();

  const approves = typedActions.filter((a) => a.action === "approve");
  const revalidates = typedActions.filter((a) => a.action === "revalidate");
  const replaces = typedActions.filter((a) => a.action === "replace");
  const rebinds = typedActions.filter((a) => a.action === "rebind");
  const discards = typedActions.filter((a) => a.action === "discard");
  const dismissals = typedActions.filter((a) => a.action === "dismiss_proposal");

  const applied: AppliedUiAction[] = [];

  if (revalidates.length > 0) {
    const uids = revalidates.map((a) => a.uid);
    const reasons = uniqueStrings(revalidates.map((a) => a.reason ?? "").filter(Boolean));
    const ordered = revalidate(prov, uids, {
      reason: reasons.join("; ") || "Web UI で再有効化",
      ref: "sdd-ui",
      actor: "human",
    });
    for (const uid of ordered) {
      applied.push({ uid, action: "revalidate" });
    }
  }

  // Topological sort for batch replaces (parent replaces before child replaces)
  const replaceByUid = new Map(replaces.map((item) => [item.uid, item]));
  const plannedUidToOld = new Map<string, string>();
  const allNodesBeforeReplace = prov.nodes();
  for (const item of replaces) {
    const planned =
      item.new_uid ||
      (item.new_items && item.new_items.length === 1 ? item.new_items[0].uid : null) ||
      prov.nextGenerationUid(item.uid);
    if (planned) {
      plannedUidToOld.set(planned, item.uid);
    }
  }
  const orderedReplaces: UiActionInput[] = [];
  const visitedRep = new Set<string>();
  const visitRep = (uid: string): void => {
    if (visitedRep.has(uid) || !replaceByUid.has(uid)) return;
    visitedRep.add(uid);
    const item = replaceByUid.get(uid)!;
    const explicitParents = [
      ...(item.parents ?? []),
      ...(item.new_items ?? []).flatMap((ni) => ni.parents ?? []),
    ];
    const existingParents = allNodesBeforeReplace.get(uid)?.parents.map((l) => l.id) ?? [];
    for (const pid of [...explicitParents, ...existingParents]) {
      const targetOld = replaceByUid.has(pid) ? pid : plannedUidToOld.get(pid);
      if (targetOld && targetOld !== uid) {
        visitRep(targetOld);
      }
    }
    orderedReplaces.push(item);
  };
  for (const item of replaces) {
    visitRep(item.uid);
  }

  const replacedMap = new Map<string, string>();
  for (const item of orderedReplaces) {
    const oldNode = prov.node(item.uid);
    const rewriteParents = (ps?: readonly string[]): string[] => {
      if (ps && ps.length > 0) {
        return uniqueStrings(ps.map((pid) => replacedMap.get(pid) ?? pid));
      }
      // When inheriting parents from oldNode, remap any parent replaced earlier in the same batch
      const inherited = oldNode.parents
        .map((l) => replacedMap.get(l.id) ?? l.id)
        .filter((pid) => {
          const p = prov.nodes().get(pid);
          return Boolean(p && p.status !== STATUS_DISCARDED);
        });
      return uniqueStrings(inherited);
    };

    const newItems: ReplaceItemInput[] =
      item.new_items && item.new_items.length > 0
        ? item.new_items.map((ni) => ({
            ...ni,
            parents: rewriteParents(ni.parents),
          }))
        : [
            {
              uid: item.new_uid || null,
              text: item.text ?? "",
              parents: rewriteParents(item.parents),
            },
          ];
    const res = replace(prov, item.uid, newItems, {
      reason: item.reason || "Web UI で後継案へ差し替え",
      ref: "sdd-ui",
      actor: "human",
      writeMarkdown: item.write_markdown ?? true,
    });
    if (res.created.length > 0) {
      replacedMap.set(item.uid, res.created[0]);
    }
    applied.push({ uid: item.uid, action: "replace", created: res.created });
  }

  // Topological sort for batch rebinds (parents before children)
  const rebindByUid = new Map(rebinds.map((item) => [item.uid, item]));
  const orderedRebinds: UiActionInput[] = [];
  const visitedRb = new Set<string>();
  const visitRb = (uid: string): void => {
    if (visitedRb.has(uid) || !rebindByUid.has(uid)) return;
    visitedRb.add(uid);
    for (const pid of rebindByUid.get(uid)!.parents ?? []) {
      visitRb(pid);
    }
    orderedRebinds.push(rebindByUid.get(uid)!);
  };
  for (const item of rebinds) {
    visitRb(item.uid);
  }
  for (const item of orderedRebinds) {
    const newParents = uniqueStrings((item.parents ?? []).map((pid) => replacedMap.get(pid) ?? pid));
    rebind(prov, item.uid, newParents, {
      reason: item.reason || "Web UI で親を付け替えて再有効化",
      ref: "sdd-ui",
      actor: "human",
    });
    applied.push({ uid: item.uid, action: "rebind", parents: newParents });
  }

  if (approves.length > 0) {
    const uids = approves.map((a) => a.uid);
    const ordered = approve(prov, uids, {
      reason: approves[0].reason || "Web UI で承認",
      ref: "sdd-ui",
      actor: "human",
    });
    for (const uid of ordered) {
      applied.push({ uid, action: "approve" });
    }
  }

  for (const item of discards) {
    discard(prov, [item.uid], {
      reason: item.reason || "Web UI で破棄",
      ref: "sdd-ui",
      replacedBy: item.replaced_by ?? [],
      discardedBy: item.discarded_by ?? [],
      actor: "human",
    });
    applied.push({ uid: item.uid, action: "discard" });
  }

  for (const item of dismissals) {
    prov.node(item.uid);
    prov.clearProposal(item.uid);
    appendJournal({
      store: prov.store,
      op: "dismiss_proposal",
      uid: item.uid,
      before: null,
      after: null,
      reason: item.reason || "Web UI でAI提案を却下（現行維持）",
      ref: "sdd-ui",
      actor: "human",
    });
    applied.push({ uid: item.uid, action: "dismiss_proposal" });
  }

  for (const item of applied) {
    if (item.uid) prov.clearProposal(item.uid);
  }

  const actionByUid = new Map(typedActions.filter((a) => a.uid).map((a) => [a.uid, a]));
  for (const item of applied) {
    const prop = proposals[item.uid];
    if (!prop) continue;
    const expected = AI_ACTION_MAP[prop.action];
    if (expected && expected !== item.action) {
      item.override = true;
      item.ai_recommended = prop.action;
      appendJournal({
        store: prov.store,
        op: "override",
        uid: item.uid,
        before: { ai_recommended: prop.action },
        after: { human_action: item.action },
        reason: actionByUid.get(item.uid)?.reason || null,
        ref: "sdd-ui",
        actor: "human",
        aiRecommended: prop.action,
      });
    }
  }

  return applied;
}

const MAX_BODY_BYTES = 10 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendHtml(res: ServerResponse): void {
  let htmlPath: string;
  try {
    htmlPath = resolveCanvasHtmlPath();
  } catch (err) {
    sendJson(res, 404, { error: (err as Error).message });
    return;
  }
  const body = readFileSync(htmlPath);
  res.writeHead(200, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new SddUiError("リクエストボディが大きすぎます"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function checkPostSecurity(req: IncomingMessage, res: ServerResponse, rawBody: string): boolean {
  const origin = String(req.headers.origin ?? "").trim();
  const hostHdr = String(req.headers.host ?? "").trim().toLowerCase();
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host;
    } catch {
      originHost = "";
    }
    if (!originHost || (hostHdr && originHost !== hostHdr)) {
      sendJson(res, 403, {
        error: `同一オリジン以外からの承認API呼び出しは拒否されました: ${origin}`,
      });
      return false;
    }
  }
  const rawCtype = String(req.headers["content-type"] ?? "");
  const ctype = rawCtype.split(";", 1)[0].trim().toLowerCase();
  const hasBody = rawBody.trim().length > 0;
  if ((ctype && ctype !== "application/json") || (hasBody && ctype !== "application/json")) {
    sendJson(res, 415, { error: "Content-Type は application/json を指定してください" });
    return false;
  }
  return true;
}

export interface CreateUiServerOptions {
  store: string;
  repo: string;
  host?: string;
  extraProjects?: Array<[store: string, repo: string]>;
  allowedHosts?: readonly string[];
}

const ALLOWED_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*|\[[0-9a-f:.]+\])(?::\d{1,5})?$/;

export function normalizeAllowedHost(value: string): string {
  const normalized = String(value).trim().toLowerCase();
  if (!ALLOWED_HOST_RE.test(normalized)) {
    throw new SddUiError(`--allow-host には <host> か <host>:<port> を指定してください: ${value}`);
  }
  return normalized;
}

/**
 * Create a localhost-only (`127.0.0.1` / `localhost`) HTTP server for the interactive approval UI.
 */
export function createUiServer(opts: CreateUiServerOptions): {
  server: http.Server;
  host: string;
} {
  const host = opts.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    throw new SddUiError("セキュリティのため、sdd-ui serve は 127.0.0.1（localhost）のみで起動できます");
  }
  const extraAllowedHosts = (opts.allowedHosts ?? []).map(normalizeAllowedHost);

  const projects = new Map<string, { store: string; repo: string }>();
  const orderedProjects: Array<{ id: string; name: string; path: string }> = [];

  const registerProject = (stPath: string, rpPath: string): void => {
    const rp = path.resolve(rpPath);
    const st = path.resolve(stPath);
    const base = path.basename(rp) || "project";
    let key = base;
    let idx = 2;
    while (projects.has(key)) {
      key = `${base}-${idx}`;
      idx++;
    }
    projects.set(key, { store: st, repo: rp });
    orderedProjects.push({ id: key, name: path.basename(rp), path: rp });
  };

  registerProject(opts.store, opts.repo);
  for (const [st, rp] of opts.extraProjects ?? []) {
    registerProject(st, rp);
  }
  const defaultProjectId = orderedProjects[0].id;

  const resolveProject = (url: URL): { pid: string; store: string; repo: string } => {
    const pid = url.searchParams.get("project") || defaultProjectId;
    const found = projects.get(pid);
    if (!found) {
      throw new SddUiError(`指定されたプロジェクトが見つかりません: ${pid}`);
    }
    return { pid, store: found.store, repo: found.repo };
  };

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err: unknown) => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: (err as Error).message });
      } else {
        res.destroy();
      }
    });
  });

  const allowedHosts = (): Set<string> => {
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    return new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`, ...extraAllowedHosts]);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const hostHdr = String(req.headers.host ?? "").trim().toLowerCase();
    if (!allowedHosts().has(hostHdr)) {
      sendJson(res, 403, { error: `ループバック以外の Host からの要求は拒否されました: ${hostHdr}` });
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendJson(res, 400, { error: "不正なリクエストURLです" });
      return;
    }
    const route = url.pathname.replace(/\/+$/, "") || "/";

    if (req.method === "GET") {
      if (route === "/api/projects") {
        sendJson(res, 200, { default: defaultProjectId, projects: orderedProjects });
        return;
      }
      if (route === "/api/state") {
        try {
          const { pid, store, repo } = resolveProject(url);
          const prov = openProvenance(store, repo);
          const payload = buildUiState(prov);
          payload.project_id = pid;
          sendJson(res, 200, payload);
        } catch (err) {
          if (err instanceof SddUiError) {
            sendJson(res, 400, { error: err.message });
          } else {
            sendJson(res, 500, { error: (err as Error).message });
          }
        }
        return;
      }
      if (route === "/") {
        sendHtml(res);
        return;
      }
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (req.method === "POST") {
      let rawBody = "";
      try {
        rawBody = await readRequestBody(req);
      } catch (err) {
        sendJson(res, 400, { error: (err as Error).message });
        return;
      }
      if (!checkPostSecurity(req, res, rawBody)) {
        return;
      }
      let payload: Record<string, unknown> = {};
      if (rawBody.trim()) {
        try {
          const parsed: unknown = JSON.parse(rawBody);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            payload = parsed as Record<string, unknown>;
          } else {
            sendJson(res, 400, { error: "JSONオブジェクトを指定してください" });
            return;
          }
        } catch (err) {
          sendJson(res, 400, { error: `不正なJSONです: ${(err as Error).message}` });
          return;
        }
      }

      if (route === "/api/actions") {
        try {
          const { pid, store, repo } = resolveProject(url);
          const prov = openProvenance(store, repo);
          const applied = applyUiActions(prov, payload.actions ?? []);
          const state = buildUiState(prov);
          state.project_id = pid;
          sendJson(res, 200, { applied, state });
        } catch (err) {
          if (err instanceof SddUiError) {
            sendJson(res, 400, { error: err.message });
          } else {
            sendJson(res, 500, { error: (err as Error).message });
          }
        }
        return;
      }

      if (route === "/api/sync") {
        try {
          const { pid, store, repo } = resolveProject(url);
          const prov = openProvenance(store, repo);
          const synced = syncDocuments(prov);
          const state = buildUiState(prov);
          state.project_id = pid;
          sendJson(res, 200, { synced, state });
        } catch (err) {
          if (err instanceof SddUiError) {
            sendJson(res, 400, { error: err.message });
          } else {
            sendJson(res, 500, { error: (err as Error).message });
          }
        }
        return;
      }

      sendJson(res, 404, { error: "Not found" });
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  };

  return { server, host };
}

export function browserOpenCommand(platform: NodeJS.Platform, targetUrl: string): [string, string[]] {
  if (platform === "darwin") return ["open", [targetUrl]];
  if (platform === "win32") {
    const rundll32 = path.win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe");
    return [rundll32, ["url.dll,FileProtocolHandler", targetUrl]];
  }
  return ["xdg-open", [targetUrl]];
}

export function openInBrowser(targetUrl: string): void {
  try {
    const [cmd, args] = browserOpenCommand(process.platform, targetUrl);
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {
      // Ignore failures in headless environments
    });
    child.unref();
  } catch {
    // Ignore failures in headless environments
  }
}

export function escapeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Export a self-contained single-file HTML view that works directly over `file://` without a server.
 */
export function exportStaticHtml(
  store: string,
  repo: string,
  opts: { outPath?: string | null; openBrowser?: boolean } = {},
): string {
  const storePath = path.resolve(store);
  const repoPath = path.resolve(repo);
  const prov = openProvenance(storePath, repoPath);
  const state = buildUiState(prov);

  const target = opts.outPath
    ? path.resolve(opts.outPath)
    : path.join(storePath, ".view", "index.html");
  mkdirSync(path.dirname(target), { recursive: true });

  const safeJson = escapeJsonForScriptTag(state);
  const canvasHtml = readFileSync(resolveCanvasHtmlPath(), "utf8");
  const idx = canvasHtml.indexOf("<script>");
  if (idx < 0) {
    throw new SddUiError("canvas.html のスクリプト挿入位置が見つかりません。");
  }
  const boot = `<script>window.SDD_UI_EMBEDDED = ${safeJson};</script>\n<script>`;
  const outHtml = `${canvasHtml.slice(0, idx)}${boot}${canvasHtml.slice(idx + "<script>".length)}`;
  writeFileSync(target, outHtml, "utf8");

  if (opts.openBrowser) {
    openInBrowser(pathToFileURL(target).href);
  }
  return target;
}

export async function serveUi(opts: {
  store: string;
  repo: string;
  host?: string;
  port?: number;
  openBrowser?: boolean;
  extraProjects?: Array<[string, string]>;
  allowedHosts?: readonly string[];
}): Promise<void> {
  const { server, host } = createUiServer({
    store: opts.store,
    repo: opts.repo,
    host: opts.host ?? "127.0.0.1",
    extraProjects: opts.extraProjects ?? [],
    allowedHosts: opts.allowedHosts ?? [],
  });
  const port = opts.port ?? 8765;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      const url = `http://${host}:${actualPort}/`;
      process.stdout.write(`sdd-ui started at: ${url}\n`);
      process.stdout.write("Press Ctrl+C to stop.\n");
      if (opts.openBrowser ?? true) {
        openInBrowser(url);
      }
      const shutdown = (): void => {
        process.stdout.write("\nStopped.\n");
        server.close(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  });
}
