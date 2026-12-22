#!/usr/bin/env node
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { adoptUnparented, formatAdoptText } from "./adopt.js";
import { importRecord } from "./aidlc.js";
import { exportZeroConfigHtml, parseSyncFormat, syncDirectory } from "./auto-view.js";
import { buildContext, formatContextMarkdown } from "./context.js";
import { SddUiError } from "./errors.js";
import { evaluateWorkspace, formatEvalText } from "./eval-metrics.js";
import { EVENTS, hookMain, installHooks } from "./hooks.js";
import { ACTION_ALIASES, normalizeAction, normalizeOrigin, ORIGIN_ALIASES } from "./i18n.js";
import { initStore } from "./init-store.js";
import { runCheck } from "./marks.js";
import { openProvenance, type Provenance } from "./provenance.js";
import {
  answer,
  approve,
  ask,
  baselineSet,
  discard,
  docAdd,
  rebind,
  register,
  replace,
  revalidate,
  type ReplaceItemInput,
} from "./records.js";
import { findStore, STORE_DIRNAME, STORE_ENV, targetStore } from "./store.js";
import { syncDocuments } from "./sync.js";
import { exportStaticHtml, normalizeAllowedHost, serveUi } from "./ui-server.js";
import {
  buildTree,
  formatDocuments,
  formatShow,
  formatTree,
  listDocuments,
  showNode,
} from "./views.js";
import { APPROVAL, OBSERVED, ORGANIZED, PRIMARY, SUPPLEMENT, TOOL_VERSION } from "./vocab.js";

type OptionKind = "boolean" | "string" | "multi-string" | "list";

interface OptionSpec {
  kind: OptionKind;
  short?: string;
}

interface ParsedArgs {
  positionals: string[];
  values: Record<string, unknown>;
}

const LOCATION_OPTIONS: Record<string, OptionSpec> = {
  store: { kind: "string" },
  repo: { kind: "string" },
};

function parseCommandArgs(
  argv: string[],
  specs: Record<string, OptionSpec>,
): ParsedArgs {
  const shortMap = new Map<string, string>();
  const values: Record<string, unknown> = {};
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.short) shortMap.set(spec.short, name);
    if (spec.kind === "boolean") values[name] = false;
    else if (spec.kind === "multi-string" || spec.kind === "list") values[name] = [];
  }

  const positionals: string[] = [];
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-h" || token === "--help") {
      values.help = true;
      i++;
      continue;
    }
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      const optName = eq >= 0 ? token.slice(2, eq) : token.slice(2);
      const inlineVal = eq >= 0 ? token.slice(eq + 1) : undefined;
      const spec = specs[optName];
      if (!spec) {
        throw new SddUiError(`不明なオプションです: --${optName}`);
      }
      if (spec.kind === "boolean") {
        if (inlineVal !== undefined) {
          throw new SddUiError(`--${optName} には値を指定できません`);
        }
        values[optName] = true;
        i++;
      } else if (spec.kind === "string") {
        const val = inlineVal !== undefined ? inlineVal : argv[++i];
        if (val === undefined) {
          throw new SddUiError(`--${optName} には値が必要です`);
        }
        values[optName] = val;
        i++;
      } else if (spec.kind === "multi-string") {
        const val = inlineVal !== undefined ? inlineVal : argv[++i];
        if (val === undefined) {
          throw new SddUiError(`--${optName} には値が必要です`);
        }
        (values[optName] as string[]).push(val);
        i++;
      } else if (spec.kind === "list") {
        const arr = values[optName] as string[];
        if (inlineVal !== undefined) {
          arr.push(inlineVal);
          i++;
        } else {
          i++;
          let count = 0;
          while (i < argv.length && !argv[i].startsWith("-")) {
            arr.push(argv[i]);
            i++;
            count++;
          }
          if (count === 0) {
            throw new SddUiError(`--${optName} には1つ以上の値が必要です`);
          }
        }
      }
      continue;
    }
    if (token.startsWith("-") && token.length === 2) {
      const shortKey = token.slice(1);
      const optName = shortMap.get(shortKey);
      if (!optName) {
        throw new SddUiError(`不明なオプションです: ${token}`);
      }
      const spec = specs[optName];
      if (spec.kind === "boolean") {
        values[optName] = true;
        i++;
      } else {
        const val = argv[++i];
        if (val === undefined) {
          throw new SddUiError(`${token} には値が必要です`);
        }
        if (spec.kind === "string") {
          values[optName] = val;
        } else {
          (values[optName] as string[]).push(val);
        }
        i++;
      }
      continue;
    }
    positionals.push(token);
    i++;
  }

  return { positionals, values };
}

function requireString(values: Record<string, unknown>, key: string): string {
  const val = values[key];
  if (typeof val !== "string") {
    throw new SddUiError(`--${key} は必須です`);
  }
  return val;
}

function optionalString(values: Record<string, unknown>, key: string): string | undefined {
  const val = values[key];
  return typeof val === "string" ? val : undefined;
}

function stringList(values: Record<string, unknown>, key: string): string[] {
  return (values[key] as string[] | undefined) ?? [];
}

function boolFlag(values: Record<string, unknown>, key: string): boolean {
  return Boolean(values[key]);
}

function printLine(text: string): void {
  process.stdout.write(`${text}\n`);
}

function printHelp(): void {
  printLine(`sdd-ui ${TOOL_VERSION} — Interactive DAG and approval UI for Spec-Driven Development

Usage:
  sdd-ui                         Auto-launch (serve if .sdd-ui/ exists, else zero-config view)
  sdd-ui <command> [options]

Daily Commands:
  view [dir] [-o <path>] [--no-open] [--format aidlc|kiro|speckit]
                                 Open a standalone single-file HTML view (no server; zero-config capable)
  serve [--port 8765] [--no-open] [--add-repo <path>] [--allow-host <host[:port]>]
                                 Start local interactive approval Web UI (127.0.0.1)
  init [--hooks]                 Initialize .sdd-ui/ sidecar store
  sync [dir|paths...] [--format aidlc|kiro|speckit]
                                 Import an AI-DLC / Kiro / Spec Kit directory or re-sync registered docs
  check [--strict] [--scope ...] [--json]
                                 Check dynamic invalidations and consistency

Agent / Automation Commands:
  adopt [--scope ...] [--dry-run] [--json]
                                 Infer deterministic parent candidates as proposals
  propose <uid> --action <action> --text <text>
                                 Create an AI proposal for the approval UI
  context [--doc ...] [--json]   Output active/invalidated/proposed/discarded AI context
  eval [--json]                  Evaluate graph integrity metrics
  baseline set [commit]          Record baseline git commit (default: HEAD)
  doc add <path>                 Register a Markdown specification document
  ask --text <text>              Create a question node (proposed)
  answer --origin <origin> --text <text> [--to ...] [--premise ...]
                                 Record a user answer or approval node
  register --origin <origin> --text <text> [--doc ...] [--uid ...] [--parent ...]
                                 Register a spec, decision, or observation node
  approve <uids...>              Approve proposed node(s)
  revalidate <uids...>           Revalidate invalidated node(s)
  rebind <uid> --parent <uids...> Rebind parent links and revalidate
  replace <uid> --text <text>... Replace a node with one or more successors
  discard <uids...>              Discard node(s) while preserving history
  tree <uid> [--up] [--json]     Display upstream or downstream causal tree
  show <uid> [--json]            Show node details, parent diff, and history
  docs [--json]                  Show per-document 4-state counts
  aidlc check --record <dir> [--mode write|gate] [--scope ...] [--json]
                                 Sync and run AI-DLC sensor check
  hook <post-tool-use|stop>      Run AI harness hook
  version                        Show version`);
}

function runWithProvenance(command: string, rest: string[], prov: Provenance): number {
  switch (command) {
    case "doc": {
      const [sub, ...subRest] = rest;
      if (sub !== "add") {
        throw new SddUiError("使い方: sdd-ui doc add <path>");
      }
      const parsed = parseCommandArgs(subRest, LOCATION_OPTIONS);
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui doc add <path>");
      }
      printLine(`文書を登録しました: ${docAdd(prov, parsed.positionals[0])}`);
      return 0;
    }

    case "baseline": {
      const [sub, ...subRest] = rest;
      if (sub !== "set") {
        throw new SddUiError("使い方: sdd-ui baseline set [commit]");
      }
      const parsed = parseCommandArgs(subRest, LOCATION_OPTIONS);
      const commit = parsed.positionals[0] ?? null;
      printLine(`ベースラインコミットを保存しました: ${baselineSet(prov, commit)}`);
      return 0;
    }

    case "sync": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        format: { kind: "string" },
      });
      const fmt = parseSyncFormat(optionalString(parsed.values, "format"));
      if (parsed.positionals.length === 1) {
        const candidate = path.resolve(prov.repo, parsed.positionals[0]);
        if (existsSync(candidate) && statSync(candidate).isDirectory()) {
          const lines = syncDirectory(prov, candidate, fmt);
          printLine(lines.length > 0 ? lines.join("\n") : "変更はありませんでした。");
          return 0;
        }
      }
      const registered = new Set(prov.config().documents.map((e) => e.path));
      for (const rawTarget of parsed.positionals) {
        const candidate = path.resolve(prov.repo, rawTarget);
        if (!existsSync(candidate)) {
          const norm = rawTarget.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
          if (!registered.has(norm)) {
            throw new SddUiError(
              `Path not found: ${rawTarget}. Specify a path relative to the repository root (${prov.repo}).`,
            );
          }
        }
      }
      if (fmt) {
        throw new SddUiError(
          "--format can only be used with a directory path: sdd-ui sync <dir> --format aidlc|kiro|speckit",
        );
      }
      const lines = syncDocuments(prov, parsed.positionals);
      printLine(lines.length > 0 ? lines.join("\n") : "変更はありませんでした。");
      return 0;
    }

    case "adopt": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        scope: { kind: "multi-string" },
        "dry-run": { kind: "boolean" },
        json: { kind: "boolean" },
      });
      const res = adoptUnparented(prov, {
        scopes: stringList(parsed.values, "scope"),
        dryRun: boolFlag(parsed.values, "dry-run"),
      });
      printLine(
        boolFlag(parsed.values, "json") ? JSON.stringify(res, null, 2) : formatAdoptText(res),
      );
      return 0;
    }

    case "ask": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        doc: { kind: "string" },
        uid: { kind: "string" },
        text: { kind: "string" },
        premise: { kind: "list" },
      });
      const text = requireString(parsed.values, "text");
      printLine(
        ask(
          prov,
          text,
          stringList(parsed.values, "premise"),
          optionalString(parsed.values, "doc"),
          optionalString(parsed.values, "uid"),
        ),
      );
      return 0;
    }

    case "answer": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        origin: { kind: "string" },
        text: { kind: "string" },
        uid: { kind: "string" },
        to: { kind: "list" },
        premise: { kind: "list" },
        doc: { kind: "string" },
        "verbatim-ref": { kind: "string" },
        "said-at": { kind: "string" },
        replaces: { kind: "string" },
      });
      const rawOrigin = requireString(parsed.values, "origin");
      const origin = normalizeOrigin(rawOrigin, [PRIMARY, APPROVAL]);
      if (!origin) {
        const choices = Object.keys(ORIGIN_ALIASES)
          .filter((k) => ORIGIN_ALIASES[k] === PRIMARY || ORIGIN_ALIASES[k] === APPROVAL)
          .sort()
          .join(", ");
        throw new SddUiError(`回答の出所が不正です: ${rawOrigin}（指定可能: ${choices}）`);
      }
      const text = requireString(parsed.values, "text");
      if (!text.trim()) {
        throw new SddUiError("回答・承認の本文が空です");
      }
      printLine(
        answer(prov, {
          origin,
          text,
          to: stringList(parsed.values, "to"),
          premises: stringList(parsed.values, "premise"),
          doc: optionalString(parsed.values, "doc"),
          verbatimRef: optionalString(parsed.values, "verbatim-ref") ?? "",
          saidAt: optionalString(parsed.values, "said-at"),
          replaces: optionalString(parsed.values, "replaces"),
          uid: optionalString(parsed.values, "uid"),
        }),
      );
      return 0;
    }

    case "register": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        doc: { kind: "string" },
        origin: { kind: "string" },
        text: { kind: "string" },
        uid: { kind: "string" },
        parent: { kind: "list" },
      });
      const rawOrigin = requireString(parsed.values, "origin");
      const origin = normalizeOrigin(rawOrigin, [ORGANIZED, SUPPLEMENT, OBSERVED]);
      if (!origin) {
        const choices = Object.keys(ORIGIN_ALIASES)
          .filter(
            (k) =>
              ORIGIN_ALIASES[k] === ORGANIZED ||
              ORIGIN_ALIASES[k] === SUPPLEMENT ||
              ORIGIN_ALIASES[k] === OBSERVED,
          )
          .sort()
          .join(", ");
        throw new SddUiError(`仕様の出所が不正です: ${rawOrigin}（指定可能: ${choices}）`);
      }
      const text = requireString(parsed.values, "text");
      printLine(
        register(prov, {
          doc: optionalString(parsed.values, "doc"),
          origin,
          text,
          parents: stringList(parsed.values, "parent"),
          uid: optionalString(parsed.values, "uid"),
        }),
      );
      return 0;
    }

    case "approve": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        reason: { kind: "string" },
        ref: { kind: "string" },
      });
      const uids = approve(prov, parsed.positionals, {
        reason: optionalString(parsed.values, "reason") ?? "",
        ref: optionalString(parsed.values, "ref") || null,
      });
      printLine(uids.join("\n"));
      return 0;
    }

    case "revalidate": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        reason: { kind: "string" },
        ref: { kind: "string" },
      });
      const uids = revalidate(prov, parsed.positionals, {
        reason: optionalString(parsed.values, "reason") ?? "",
        ref: optionalString(parsed.values, "ref") || null,
      });
      printLine(uids.join("\n"));
      return 0;
    }

    case "rebind": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        parent: { kind: "list" },
        reason: { kind: "string" },
        ref: { kind: "string" },
      });
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui rebind <UID> --parent <UID...>");
      }
      printLine(
        rebind(prov, parsed.positionals[0], stringList(parsed.values, "parent"), {
          reason: optionalString(parsed.values, "reason") ?? "",
          ref: optionalString(parsed.values, "ref") || null,
        }),
      );
      return 0;
    }

    case "replace": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        text: { kind: "multi-string" },
        "new-uid": { kind: "multi-string" },
        parent: { kind: "list" },
        reason: { kind: "string" },
        ref: { kind: "string" },
        "no-markdown": { kind: "boolean" },
      });
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui replace <UID> --text <TEXT>...");
      }
      const texts = stringList(parsed.values, "text");
      if (texts.length === 0) {
        throw new SddUiError("--text は必須です");
      }
      const newUids = stringList(parsed.values, "new-uid");
      const parents = stringList(parsed.values, "parent");
      const newItems: ReplaceItemInput[] = texts.map((text, idx) => ({
        uid: idx < newUids.length ? newUids[idx] : null,
        text,
        parents,
      }));
      const res = replace(prov, parsed.positionals[0], newItems, {
        reason: optionalString(parsed.values, "reason") ?? "",
        ref: optionalString(parsed.values, "ref") || null,
        writeMarkdown: !boolFlag(parsed.values, "no-markdown"),
      });
      printLine(JSON.stringify(res));
      return 0;
    }

    case "discard": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        reason: { kind: "string" },
        ref: { kind: "string" },
        "replaced-by": { kind: "list" },
        "discarded-by": { kind: "list" },
      });
      const uids = discard(prov, parsed.positionals, {
        reason: optionalString(parsed.values, "reason") ?? "",
        ref: optionalString(parsed.values, "ref") || null,
        replacedBy: stringList(parsed.values, "replaced-by"),
        discardedBy: stringList(parsed.values, "discarded-by"),
      });
      printLine(uids.join("\n"));
      return 0;
    }

    case "propose": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        action: { kind: "string" },
        text: { kind: "string" },
        "suggested-text": { kind: "string" },
        "suggested-uid": { kind: "string" },
        "suggest-parent": { kind: "list" },
      });
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui propose <UID> --action <ACTION> --text <TEXT>");
      }
      const rawAction = requireString(parsed.values, "action");
      const action = normalizeAction(rawAction);
      if (!action) {
        const choices = Object.keys(ACTION_ALIASES).sort().join(", ");
        throw new SddUiError(`アクションが不正です: ${rawAction}（指定可能: ${choices}）`);
      }
      const text = requireString(parsed.values, "text");
      const uid = parsed.positionals[0];
      const entry = prov.saveProposal(
        uid,
        action,
        text,
        stringList(parsed.values, "suggest-parent"),
        optionalString(parsed.values, "suggested-text") ?? "",
        optionalString(parsed.values, "suggested-uid") ?? "",
      );
      printLine(JSON.stringify({ [uid]: entry }));
      return 0;
    }

    case "check": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        strict: { kind: "boolean" },
        scope: { kind: "list" },
        json: { kind: "boolean" },
      });
      const result = runCheck(prov, stringList(parsed.values, "scope"));
      printLine(boolFlag(parsed.values, "json") ? result.toJson() : result.formatText());
      return boolFlag(parsed.values, "strict") && result.gateBlocked ? 2 : 0;
    }

    case "context": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        doc: { kind: "string" },
        json: { kind: "boolean" },
      });
      const data = buildContext(prov, optionalString(parsed.values, "doc"));
      printLine(
        boolFlag(parsed.values, "json")
          ? JSON.stringify(data, null, 2)
          : formatContextMarkdown(data),
      );
      return 0;
    }

    case "tree": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        up: { kind: "boolean" },
        json: { kind: "boolean" },
      });
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui tree <UID> [--up] [--json]");
      }
      const data = buildTree(prov, parsed.positionals[0], boolFlag(parsed.values, "up"));
      printLine(boolFlag(parsed.values, "json") ? JSON.stringify(data, null, 2) : formatTree(data));
      return 0;
    }

    case "show": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        json: { kind: "boolean" },
      });
      if (parsed.positionals.length !== 1) {
        throw new SddUiError("使い方: sdd-ui show <UID> [--json]");
      }
      const data = showNode(prov, parsed.positionals[0]);
      printLine(boolFlag(parsed.values, "json") ? JSON.stringify(data, null, 2) : formatShow(data));
      return 0;
    }

    case "docs": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        json: { kind: "boolean" },
      });
      const data = listDocuments(prov);
      printLine(
        boolFlag(parsed.values, "json") ? JSON.stringify(data, null, 2) : formatDocuments(data),
      );
      return 0;
    }

    case "eval": {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        json: { kind: "boolean" },
      });
      const report = evaluateWorkspace(prov);
      printLine(
        boolFlag(parsed.values, "json") ? JSON.stringify(report, null, 2) : formatEvalText(report),
      );
      return 0;
    }

    case "aidlc": {
      const [sub, ...subRest] = rest;
      if (sub !== "check") {
        throw new SddUiError("Usage: sdd-ui aidlc check --record <DIR> [--mode write|gate] [--json]");
      }
      const parsed = parseCommandArgs(subRest, {
        ...LOCATION_OPTIONS,
        record: { kind: "string" },
        mode: { kind: "string" },
        scope: { kind: "list" },
        json: { kind: "boolean" },
      });
      const record = requireString(parsed.values, "record");
      const importLines = importRecord(prov, record);
      const syncLines = syncDocuments(prov);
      const mode = optionalString(parsed.values, "mode") ?? "write";
      if (mode !== "write" && mode !== "gate") {
        throw new SddUiError(`--mode は write または gate を指定してください: ${mode}`);
      }
      const result = runCheck(prov, stringList(parsed.values, "scope"));
      const gateReports = importLines.filter((l) => l.startsWith("報告:"));
      const payload = {
        mode,
        gate_blocked: result.gateBlocked,
        synced: [...importLines, ...syncLines].filter((l) => !l.startsWith("報告:")),
        import_reports: gateReports,
        marks: result.marks,
        reports: result.reports,
      };
      printLine(
        boolFlag(parsed.values, "json") ? JSON.stringify(payload, null, 2) : result.formatText(),
      );
      return mode === "gate" && result.gateBlocked ? 2 : 0;
    }

    default:
      throw new SddUiError(`不明なコマンドです: ${command}`);
  }
}

function extractStoreAndRepo(argv: string[]): { store?: string; repo?: string } {
  let store: string | undefined;
  let repo: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") break;
    if (token === "--store") store = argv[++i];
    else if (token.startsWith("--store=")) store = token.slice("--store=".length);
    else if (token === "--repo") repo = argv[++i];
    else if (token.startsWith("--repo=")) repo = token.slice("--repo=".length);
  }
  return { store, repo };
}

function resolveOptionalStore(
  explicitStore?: string,
  cwd: string = process.cwd(),
): string | null {
  if (explicitStore || process.env[STORE_ENV]) {
    return findStore(explicitStore, process.env, cwd);
  }
  try {
    return findStore(null, process.env, cwd);
  } catch {
    return null;
  }
}

export async function runCli(argv: string[]): Promise<number> {
  if (argv.length > 0 && (argv[0] === "-h" || argv[0] === "--help")) {
    printHelp();
    return 0;
  }

  try {
    if (argv.length === 0) {
      const store = resolveOptionalStore(undefined, process.cwd());
      if (store) {
        await serveUi({
          store,
          repo: path.dirname(store),
          port: 8765,
          openBrowser: true,
        });
        return 0;
      }
      const { outFile } = await exportZeroConfigHtml(process.cwd(), { openBrowser: true });
      printLine(`Exported HTML view: ${outFile}`);
      return 0;
    }

    const [command, ...rest] = argv;
    if (command === "version" || command === "--version" || command === "-V") {
      printLine(`sdd-ui ${TOOL_VERSION}`);
      return 0;
    }
    if (command === "init") {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        hooks: { kind: "boolean" },
      });
      if (boolFlag(parsed.values, "help")) {
        printHelp();
        return 0;
      }
      const store = targetStore(optionalString(parsed.values, "store"), process.env);
      const repo = optionalString(parsed.values, "repo") ?? null;
      const created = initStore(store, repo);
      if (created.length > 0) {
        printLine(`保存場所を初期化しました: ${store}`);
        for (const name of created) {
          printLine(`  作成: ${name}`);
        }
      } else {
        printLine(`保存場所はすでに初期化済みです: ${store}`);
      }
      if (boolFlag(parsed.values, "hooks")) {
        const added = installHooks(repo || path.dirname(store));
        printLine(added > 0 ? "軽量フックを追加しました。" : "軽量フックはすでに設定済みです。");
      }
      return 0;
    }

    if (command === "hook") {
      const event = rest[0];
      if (!event || !(event in EVENTS)) {
        throw new SddUiError(`イベントを指定してください（${Object.keys(EVENTS).sort().join(" | ")}）`);
      }
      return hookMain(event);
    }

    if (command === "serve") {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        "add-repo": { kind: "multi-string" },
        "allow-host": { kind: "multi-string" },
        port: { kind: "string" },
        "no-open": { kind: "boolean" },
      });
      if (boolFlag(parsed.values, "help")) {
        printHelp();
        return 0;
      }
      const store = findStore(optionalString(parsed.values, "store"), process.env);
      const repo = optionalString(parsed.values, "repo") || path.dirname(store);
      const portRaw = optionalString(parsed.values, "port");
      const port = portRaw !== undefined ? Number(portRaw) : 8765;
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new SddUiError(`--port は 0〜65535 の整数を指定してください: ${portRaw}`);
      }
      const extraProjects: Array<[string, string]> = [];
      for (const extra of stringList(parsed.values, "add-repo")) {
        const extraRepo = path.resolve(extra);
        const extraStore = path.join(extraRepo, STORE_DIRNAME);
        if (!existsSync(extraStore) || !statSync(extraStore).isDirectory()) {
          throw new SddUiError(`追加リポジトリに ${STORE_DIRNAME}/ が見つかりません: ${extraRepo}`);
        }
        extraProjects.push([extraStore, extraRepo]);
      }
      const allowedHosts = stringList(parsed.values, "allow-host").map(normalizeAllowedHost);
      await serveUi({
        store,
        repo,
        port,
        openBrowser: !boolFlag(parsed.values, "no-open"),
        extraProjects,
        allowedHosts,
      });
      return 0;
    }

    if (command === "view") {
      const parsed = parseCommandArgs(rest, {
        ...LOCATION_OPTIONS,
        out: { kind: "string", short: "o" },
        "no-open": { kind: "boolean" },
        format: { kind: "string" },
      });
      if (boolFlag(parsed.values, "help")) {
        printHelp();
        return 0;
      }
      if (parsed.positionals.length > 1) {
        throw new SddUiError(
          "Usage: sdd-ui view [dir] [-o <path>] [--no-open] [--format aidlc|kiro|speckit]",
        );
      }
      const explicitDir = parsed.positionals[0] ?? null;
      const fmt = parseSyncFormat(optionalString(parsed.values, "format"));
      const explicitStore = optionalString(parsed.values, "store");
      const explicitRepo = optionalString(parsed.values, "repo");
      const openBrowser = !boolFlag(parsed.values, "no-open");

      if (!explicitDir && !fmt) {
        const store = resolveOptionalStore(explicitStore, explicitRepo || process.cwd());
        if (store) {
          const repo = explicitRepo || path.dirname(store);
          const outFile = exportStaticHtml(store, repo, {
            outPath: optionalString(parsed.values, "out"),
            openBrowser,
          });
          printLine(`Exported HTML view: ${outFile}`);
          return 0;
        }
      }

      const repo = explicitRepo || process.cwd();
      let existingStore: string | null = null;
      try {
        existingStore = findStore(null, {}, repo);
      } catch {
        existingStore = null;
      }
      if (existingStore) {
        process.stderr.write(
          "Note: .sdd-ui/ store exists, but directory/--format preview does not reflect recorded approvals. Run 'sdd-ui view' without a directory to view approved state.\n",
        );
      }
      const { outFile } = await exportZeroConfigHtml(repo, {
        explicitDir,
        format: fmt,
        outPath: optionalString(parsed.values, "out"),
        openBrowser,
      });
      printLine(`Exported HTML view: ${outFile}`);
      return 0;
    }

    // Reject removed / unknown commands before looking up store
    const KNOWN_STORE_COMMANDS = new Set([
      "doc",
      "baseline",
      "sync",
      "adopt",
      "ask",
      "answer",
      "register",
      "approve",
      "revalidate",
      "rebind",
      "replace",
      "discard",
      "propose",
      "check",
      "context",
      "tree",
      "show",
      "docs",
      "eval",
      "aidlc",
    ]);
    if (!KNOWN_STORE_COMMANDS.has(command)) {
      throw new SddUiError(`不明なコマンドです: ${command}`);
    }
    if (rest.includes("-h") || rest.includes("--help")) {
      printHelp();
      return 0;
    }

    const { store: explicitStore, repo: explicitRepo } = extractStoreAndRepo(rest);
    const store = findStore(explicitStore, process.env);
    const prov = openProvenance(store, explicitRepo);
    return runWithProvenance(command, rest, prov);
  } catch (err) {
    if (err instanceof SddUiError) {
      process.stderr.write(`エラー: ${err.message}\n`);
      return 1;
    }
    process.stderr.write(`エラー: ${(err as Error).message}\n`);
    return 1;
  }
}

function isDirectExecution(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isDirectExecution()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
