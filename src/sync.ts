import { findDocumentEntry, normalizeDocumentPath } from "./config.js";
import { SddUiError } from "./errors.js";
import type { Node, Provenance } from "./provenance.js";
import { parseSpecItems, type SpecItem } from "./spec-parser.js";
import { KIND_SPEC, ORGANIZED, ROLE_PREMISE, STATUS_DISCARDED, SUPPLEMENT } from "./vocab.js";

/**
 * Synchronize declarative spec items from registered Markdown documents into `.sdd-ui/nodes/`.
 */
export function syncDocuments(prov: Provenance, paths: readonly string[] = []): string[] {
  const config = prov.config();
  let targets: string[];
  if (paths.length > 0) {
    targets = paths.map((p) => normalizeDocumentPath(p, prov.repo));
    for (const p of targets) {
      findDocumentEntry(config, p);
    }
  } else {
    targets = config.documents.map((entry) => entry.path);
  }

  const texts = new Map<string, string>();
  for (const docPath of targets) {
    const text = prov.documentText(docPath);
    if (text === null) {
      throw new SddUiError(`文書ファイルを読み込めません: ${docPath}`);
    }
    texts.set(docPath, text);
  }

  const lines: string[] = [];
  const pendingItems: Array<{ path: string; item: SpecItem }> = [];
  const seenIds = new Set<string>();
  for (const [docPath, text] of texts.entries()) {
    for (const item of parseSpecItems(text)) {
      if (item.status === STATUS_DISCARDED) continue;
      if (seenIds.has(item.id)) continue;
      seenIds.add(item.id);
      pendingItems.push({ path: docPath, item });
    }
  }

  let remaining = [...pendingItems];
  const maxPasses = remaining.length + 1;
  for (let pass = 0; pass < maxPasses && remaining.length > 0; pass++) {
    let progressed = false;
    const nextRemaining: Array<{ path: string; item: SpecItem }> = [];
    const nodes = prov.nodes();
    const activeByAnchor = new Map<string, Node>();
    for (const n of nodes.values()) {
      if (n.kind === KIND_SPEC && n.status !== STATUS_DISCARDED && n.anchor) {
        activeByAnchor.set(`${n.path}\0${n.anchor}`, n);
      }
    }

    for (const entry of remaining) {
      const { path: docPath, item } = entry;
      const existing = activeByAnchor.get(`${docPath}\0${item.id}`) ?? nodes.get(item.id);
      if (existing) {
        if (
          existing.kind === KIND_SPEC &&
          existing.status !== STATUS_DISCARDED &&
          (!existing.path || existing.path === docPath) &&
          existing.text !== item.body &&
          !prov.isStalePredecessorText(existing, item.body)
        ) {
          prov.updateText(existing, item.body, "sync", "tool");
          lines.push(`本文を更新しました: ${existing.id}（${docPath}:${item.line}）`);
        }
        progressed = true;
        continue;
      }

      const missingParents = item.parents.filter((pid) => !nodes.has(pid));
      if (missingParents.length > 0) {
        nextRemaining.push(entry);
        continue;
      }

      const origin = item.origin || (item.parents.length > 0 ? ORGANIZED : SUPPLEMENT);
      const parentPairs: Array<[string, string]> = item.parents.map((pid) => [pid, ROLE_PREMISE]);
      const created = prov.createNode({
        kind: KIND_SPEC,
        origin,
        text: item.body,
        parents: parentPairs,
        op: "sync",
        uid: item.id,
        path: docPath,
        anchor: item.id,
        actor: "tool",
      });
      lines.push(
        `仕様を登録しました: ${created.id} [${created.origin}/${created.status}]（${docPath}:${item.line}）`,
      );
      progressed = true;
    }

    remaining = nextRemaining;
    if (!progressed) break;
  }

  for (const { path: docPath, item } of remaining) {
    const nodes = prov.nodes();
    const validParents: Array<[string, string]> = item.parents
      .filter((pid) => nodes.has(pid))
      .map((pid) => [pid, ROLE_PREMISE]);
    const missing = item.parents.filter((pid) => !nodes.has(pid));
    const created = prov.createNode({
      kind: KIND_SPEC,
      origin: SUPPLEMENT,
      text: item.body,
      parents: validParents,
      op: "sync",
      uid: item.id,
      path: docPath,
      anchor: item.id,
      actor: "tool",
    });
    lines.push(
      `仕様を仮登録しました（親 ${missing.join(", ")} が未登録）: ${created.id}（${docPath}:${item.line}）`,
    );
  }

  return lines;
}
