import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { checkSchema, normalizeDocumentPath } from "./config.js";
import { SddUiError } from "./errors.js";
import { runCheck, type MarkEntry } from "./marks.js";
import { openProvenance } from "./provenance.js";
import { REPORT_PROPOSED } from "./reports.js";
import { findStore } from "./store.js";
import { syncDocuments } from "./sync.js";
import { buildChildrenMap } from "./views.js";

export const MISSING_MESSAGE = "sdd-ui が入っていないため、仕様の因果同期と失効検査をスキップしました";
export const WRITE_MATCHER = "Write|Edit|MultiEdit";

export const EVENTS: Record<string, [string, string | null]> = {
  "post-tool-use": ["PostToolUse", WRITE_MATCHER],
  stop: ["Stop", null],
};

export function hookCommand(name: string): string {
  const missing = JSON.stringify({ systemMessage: MISSING_MESSAGE });
  return `if command -v sdd-ui >/dev/null 2>&1; then sdd-ui hook ${name}; else echo '${missing}'; fi`;
}

function hasCommand(groups: unknown[], command: string): boolean {
  return groups.some(
    (group) =>
      group &&
      typeof group === "object" &&
      Array.isArray((group as Record<string, unknown>).hooks) &&
      ((group as Record<string, unknown>).hooks as unknown[]).some(
        (hook) =>
          hook &&
          typeof hook === "object" &&
          (hook as Record<string, unknown>).command === command,
      ),
  );
}

/**
 * Install lightweight PostToolUse / Stop hooks into `repo/.claude/settings.json`.
 */
export function installHooks(repo: string): number {
  const settingsPath = path.join(repo, ".claude", "settings.json");
  let settings: Record<string, unknown> = {};
  if (existsSync(settingsPath) && statSync(settingsPath).isFile()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
    } catch (err) {
      throw new SddUiError(
        `${settingsPath} を JSON として読み込めません: ${(err as Error).message}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SddUiError(`${settingsPath} の内容が JSON オブジェクトではありません`);
    }
    settings = parsed as Record<string, unknown>;
  }

  if (settings.hooks === undefined) {
    settings.hooks = {};
  }
  if (!settings.hooks || typeof settings.hooks !== "object" || Array.isArray(settings.hooks)) {
    throw new SddUiError(`${settingsPath} の hooks がオブジェクトではありません`);
  }
  const hooks = settings.hooks as Record<string, unknown>;

  let added = 0;
  for (const [name, [event, matcher]] of Object.entries(EVENTS)) {
    const command = hookCommand(name);
    if (hooks[event] === undefined) {
      hooks[event] = [];
    }
    if (!Array.isArray(hooks[event])) {
      throw new SddUiError(`${settingsPath} の hooks.${event} が配列ではありません`);
    }
    const groups = hooks[event] as unknown[];
    if (hasCommand(groups, command)) continue;
    const entry: Record<string, unknown> = matcher
      ? { matcher, hooks: [{ type: "command", command }] }
      : { hooks: [{ type: "command", command }] };
    groups.push(entry);
    added++;
  }

  if (added > 0) {
    mkdirSync(path.dirname(settingsPath), { recursive: true });
    writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  }
  return added;
}

function relatedMarks(
  marks: MarkEntry[],
  own: Set<string>,
  children: Map<string, Set<string>>,
): MarkEntry[] {
  const related = new Set(own);
  const pending = Array.from(own);
  while (pending.length > 0) {
    const cur = pending.pop()!;
    for (const child of children.get(cur) ?? []) {
      if (!related.has(child)) {
        related.add(child);
        pending.push(child);
      }
    }
  }
  return marks.filter((mark) => related.has(mark.uid));
}

function handlePostToolUse(store: string, data: Record<string, unknown>): string {
  const toolInput =
    data.tool_input && typeof data.tool_input === "object"
      ? (data.tool_input as Record<string, unknown>)
      : {};
  const filePath = typeof toolInput.file_path === "string" ? toolInput.file_path : "";
  if (!filePath) return "";
  const repo = path.dirname(store);
  let docPath: string;
  try {
    docPath = normalizeDocumentPath(filePath, repo);
  } catch {
    return "";
  }
  const prov = openProvenance(store, repo);
  if (!prov.config().documents.some((entry) => entry.path === docPath)) {
    return "";
  }
  const saved = syncDocuments(prov, [docPath]);
  const result = runCheck(prov);
  const nodes = prov.nodes();
  const own = new Set<string>();
  for (const node of nodes.values()) {
    if (node.path === docPath) own.add(node.id);
  }
  const children = buildChildrenMap(nodes);
  const marks = relatedMarks(result.marks, own, children);
  if (saved.length === 0 && marks.length === 0) {
    return "";
  }
  const lines = [`sdd-ui: ${docPath} を同期・検査しました。`, ...saved.map((l) => `  ${l}`)];
  if (marks.length > 0) {
    lines.push(
      `  ⚠ この変更により ${marks.length} 件のノードが失効しています: ${marks.map((m) => m.uid).join(", ")}`,
    );
    lines.push(
      "  → `sdd-ui serve` または `sdd-ui check` で影響を確認し、再有効化・親付け替え・破棄を判断してください。",
    );
  }
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: lines.join("\n"),
    },
  });
}

function handleStop(store: string): string {
  const prov = openProvenance(store, path.dirname(store));
  const result = runCheck(prov);
  const invalidated = result.marks.map((m) => m.uid);
  const proposed = result.reports.filter((r) => r.kind === REPORT_PROPOSED).map((r) => r.uid);
  const lines: string[] = [];
  if (invalidated.length > 0) {
    lines.push(
      `⚠ 失効ノードが ${invalidated.length} 件あります（正の仕様として使用不可）: ${invalidated.join(", ")}`,
    );
  }
  if (proposed.length > 0) {
    lines.push(`● 未承認の提案ノードが ${proposed.length} 件あります: ${proposed.join(", ")}`);
  }
  if (lines.length > 0) {
    lines.push("→ `sdd-ui serve` で差分と影響ツリーを確認し、承認・再有効化・破棄を行ってください。");
    return JSON.stringify({ systemMessage: lines.join("\n") });
  }
  return "";
}

/**
 * Execute an AI harness hook. Always returns a JSON string (or empty string) without throwing so hooks never disrupt workflow.
 */
export function runHook(name: string, stdinText: string): string {
  try {
    const parsed: unknown = stdinText.trim() ? JSON.parse(stdinText) : {};
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new SddUiError("標準入力が JSON オブジェクトではありません");
    }
    const data = parsed as Record<string, unknown>;
    const cwd = typeof data.cwd === "string" && data.cwd ? data.cwd : process.cwd();
    let store: string;
    try {
      store = findStore(null, {}, cwd);
    } catch {
      return "";
    }
    try {
      checkSchema(store);
    } catch (err) {
      return JSON.stringify({ systemMessage: (err as Error).message });
    }
    if (name === "post-tool-use") {
      return handlePostToolUse(store, data);
    }
    if (name === "stop") {
      return handleStop(store);
    }
    throw new SddUiError(`不明なフックイベントです: ${name}`);
  } catch (err) {
    return JSON.stringify({
      systemMessage: `sdd-ui hook ${name} の処理に失敗しました: ${(err as Error).message}`,
    });
  }
}

export function hookMain(name: string, stdinText?: string): number {
  const input = stdinText ?? readFileSync(0, "utf8");
  const output = runHook(name, input);
  if (output) {
    process.stdout.write(`${output}\n`);
  }
  return 0;
}
