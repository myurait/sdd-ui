import { readAllJournal } from "./journal.js";
import { oneLine, runCheck, type InvalidationReason } from "./marks.js";
import type { Provenance } from "./provenance.js";
import { sortedStrings } from "./text-utils.js";
import { STATUS_ACTIVE, STATUS_DISCARDED, STATUS_PROPOSED } from "./vocab.js";

export interface ContextNodeBase {
  id: string;
  kind: string;
  origin: string;
  path: string;
  parents: string[];
  text: string;
}

export interface ContextInvalidatedNode extends ContextNodeBase {
  reasons: InvalidationReason[];
}

export interface ContextDiscardedNode extends ContextNodeBase {
  replaced_by: string[];
}

export interface ContextOverrideEntry {
  id: string;
  ts: string;
  ai_recommended: string;
  human_action: string;
  reason: string;
}

export interface ContextPayload {
  filter_doc: string | null;
  gate_blocked: boolean;
  counts: {
    active: number;
    invalidated: number;
    proposed: number;
    discarded: number;
  };
  active: ContextNodeBase[];
  invalidated: ContextInvalidatedNode[];
  proposed: ContextNodeBase[];
  discarded: ContextDiscardedNode[];
  overrides: ContextOverrideEntry[];
}

export function buildContext(prov: Provenance, doc?: string | null): ContextPayload {
  const nodes = prov.nodes();
  const result = runCheck(prov);
  const marksByUid = new Map(result.marks.map((m) => [m.uid, m]));

  const activeItems: ContextNodeBase[] = [];
  const invalidatedItems: ContextInvalidatedNode[] = [];
  const proposedItems: ContextNodeBase[] = [];
  const discardedItems: ContextDiscardedNode[] = [];

  for (const uid of sortedStrings(nodes.keys())) {
    const node = nodes.get(uid)!;
    if (doc && node.path !== doc) continue;
    const base: ContextNodeBase = {
      id: node.id,
      kind: node.kind,
      origin: node.origin,
      path: node.path,
      parents: node.parents.map((l) => l.id),
      text: prov.bodyOf(node),
    };
    if (node.status === STATUS_DISCARDED) {
      discardedItems.push({ ...base, replaced_by: [...node.replacedBy] });
    } else if (marksByUid.has(uid)) {
      invalidatedItems.push({ ...base, reasons: marksByUid.get(uid)!.reasons });
    } else if (node.status === STATUS_PROPOSED) {
      proposedItems.push(base);
    } else if (node.status === STATUS_ACTIVE) {
      activeItems.push(base);
    }
  }

  const latestOverrides = new Map<string, ContextOverrideEntry>();
  for (const row of readAllJournal(prov.store)) {
    if (row.op === "override" && nodes.has(row.uid)) {
      if (doc && nodes.get(row.uid)!.path !== doc) continue;
      latestOverrides.set(row.uid, {
        id: row.uid,
        ts: row.ts,
        ai_recommended: row.ai_recommended ?? "",
        human_action: String(row.after?.human_action ?? ""),
        reason: row.reason ?? "",
      });
    }
  }

  return {
    filter_doc: doc || null,
    gate_blocked: invalidatedItems.length > 0 || proposedItems.length > 0,
    counts: {
      active: activeItems.length,
      invalidated: invalidatedItems.length,
      proposed: proposedItems.length,
      discarded: discardedItems.length,
    },
    active: activeItems,
    invalidated: invalidatedItems,
    proposed: proposedItems,
    discarded: discardedItems,
    overrides: Array.from(latestOverrides.values()),
  };
}

export function formatContextMarkdown(data: ContextPayload): string {
  const c = data.counts;
  const lines = [
    "# 仕様コンテキスト",
    "",
    `- 有効: ${c.active}件 / 失効: ${c.invalidated}件 / 未承認提案: ${c.proposed}件 / 破棄: ${c.discarded}件`,
    "",
  ];

  if (data.overrides.length > 0) {
    lines.push("## AI推奨と異なるユーザー確定判断", "");
    lines.push(
      "以下のノードはユーザーがAIの推奨案を意図的に覆して確定しました。人間の判断を正として尊重しつつ、上位仕様との意味的な解釈に曖昧さが残る場合は、実装前に1度だけ意図を確認してください。",
      "",
    );
    for (const ov of data.overrides) {
      const memo = ov.reason ? ` / メモ: ${ov.reason}` : "";
      lines.push(
        `- **${ov.id}**: AI推奨=${ov.ai_recommended} → ユーザー確定=${ov.human_action}${memo}`,
      );
    }
    lines.push("");
  }

  if (data.invalidated.length > 0) {
    lines.push("## 参照禁止：失効済みノード", "");
    lines.push(
      "以下のノードは上位前提の変更により失効しています。設計・実装の根拠にせず、`sdd-ui serve` で再有効化・親付け替え・破棄を確定してください。",
      "",
    );
    for (const item of data.invalidated) {
      lines.push(`- **${item.id}** [${item.origin || "導入前"}]: ${oneLine(item.text)}`);
      for (const reason of item.reasons) {
        lines.push(`  - 原因: 親 \`${reason.parent}\` の ${reason.cause_label}`);
      }
    }
    lines.push("");
  }

  if (data.proposed.length > 0) {
    lines.push("## 未承認の提案", "");
    for (const item of data.proposed) {
      lines.push(`- **${item.id}** [${item.origin}]: ${oneLine(item.text)}`);
    }
    lines.push("");
  }

  lines.push("## 有効な仕様・決定", "");
  if (data.active.length === 0) {
    lines.push("有効なノードはありません。");
  } else {
    for (const item of data.active) {
      const parentStr = item.parents.length > 0 ? ` ← ${item.parents.join(", ")}` : "";
      lines.push(
        `- **${item.id}** [${item.origin || "導入前"}]${parentStr}: ${oneLine(item.text)}`,
      );
    }
  }
  lines.push("");

  if (data.discarded.length > 0) {
    lines.push("## 参照禁止：破棄済みノード", "");
    for (const item of data.discarded) {
      const repl = item.replaced_by.length > 0 ? ` → 後継: \`${item.replaced_by.join(", ")}\`` : "";
      lines.push(`- ~~**${item.id}**~~${repl}: ${oneLine(item.text)}`);
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}
