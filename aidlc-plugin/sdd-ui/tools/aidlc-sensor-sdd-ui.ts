// Self-contained single sensor worker shared by both sdd-ui-write (advisory) and sdd-ui-gate (blocking).
import { spawnSync } from "node:child_process";

const COMMAND_TIMEOUT_MS = 60_000;
// AI-DLC records exit code 127 as a pass for a tool that is not installed.
const EXIT_NOT_INSTALLED = 127;

interface Result {
  pass: boolean;
  findings: string[];
  findings_count: number;
}

interface Flags {
  outputPath?: string;
  mode: "write" | "gate";
}

interface Reason {
  parent?: string;
  role?: string;
  cause_label?: string;
  cause?: string;
  recorded_text?: string | null;
  current_text?: string | null;
}

interface Mark {
  uid: string;
  origin?: string;
  reasons?: Reason[];
}

interface Report {
  kind: string;
  uid?: string;
  detail?: string;
}

interface CheckPayload {
  gate_blocked?: boolean;
  import_reports?: string[];
  marks?: Mark[];
  reports?: Report[];
}

const failed = (message: string): Result => ({ pass: false, findings: [message], findings_count: 1 });
const oneLine = (text: unknown): string => String(text ?? "").split(/\s+/).filter(Boolean).join(" ");

function parseFlags(argv: string[]): Flags {
  const out: Flags = { mode: "write" };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--output-path") out.outputPath = argv[++i];
    else if (argv[i] === "--mode" && (argv[i + 1] === "write" || argv[i + 1] === "gate")) {
      out.mode = argv[++i] as "write" | "gate";
    }
  }
  return out;
}

export function recordDirOf(outputPath: string): string | undefined {
  const normalized = outputPath.replace(/\\/g, "/");
  const match = /(?:^|\/)aidlc\/spaces\/[^/]+\/intents\/[^/]+(?=\/|$)/.exec(normalized);
  if (!match) return undefined;
  return normalized.slice(0, match.index + match[0].length);
}

function isEngineInternal(outputPath: string): boolean {
  const normalized = outputPath.replace(/\\/g, "/");
  return /(?:^|\/)(?:\.aidlc-engine|audit)\//.test(normalized);
}

function reasonText(reason: Reason): string {
  const label = reason.cause_label ?? reason.cause ?? "";
  const recorded = reason.recorded_text == null ? "（記録なし）" : oneLine(reason.recorded_text);
  const current = reason.current_text == null ? "（取得不可）" : oneLine(reason.current_text);
  return `親 ${reason.parent}（${reason.role ?? ""} / ${label}）: 「${recorded}」→「${current}」`;
}

function markLine(mark: Mark): string {
  const head = `失効: ${mark.uid} [${mark.origin || "導入前"}]`;
  const reasons = (mark.reasons ?? []).map(reasonText);
  return reasons.length > 0 ? `${head} — ${reasons.join(" / ")}` : head;
}

function reportLine(report: Report): string {
  const subject = report.uid ? `${report.uid} ` : "";
  return `報告（${report.kind}）: ${subject}${oneLine(report.detail)}`;
}

function print(result: Result): void {
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

export function main(argv: string[]): void {
  const flags = parseFlags(argv);
  if (!flags.outputPath) {
    print({ pass: true, findings: [], findings_count: 0 });
    return;
  }
  if (isEngineInternal(flags.outputPath)) {
    print({ pass: true, findings: [], findings_count: 0 });
    return;
  }

  const record = recordDirOf(flags.outputPath);
  const args = record
    ? ["aidlc", "check", "--record", record, "--mode", flags.mode, "--json"]
    : ["check", "--json"];

  const child = spawnSync("sdd-ui", args, { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS });
  if (child.error) {
    const code = (child.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      process.exitCode = EXIT_NOT_INSTALLED;
      return;
    }
    print(failed(`sdd-ui 起動エラー: ${child.error.message}`));
    return;
  }
  // exit code 0 (OK) or 2 (gate_blocked) both return valid JSON on stdout
  if (child.status !== 0 && child.status !== 2) {
    print(failed(`sdd-ui 実行エラー: ${oneLine(child.stderr || child.stdout || `exit ${child.status}`)}`));
    return;
  }

  let parsed: CheckPayload;
  try {
    parsed = JSON.parse(child.stdout);
  } catch {
    print(failed("sdd-ui の JSON 出力を解釈できませんでした"));
    return;
  }

  const marks = (parsed.marks ?? []).map(markLine);
  const reports = (parsed.reports ?? []).map(reportLine);
  const importReports = parsed.import_reports ?? [];

  if (flags.mode === "write") {
    // write モードは作業を邪魔しないよう、失効と未承認提案の簡潔な通知のみ返す
    const concise = [...marks, ...reports.filter((line) => line.includes("未承認の提案"))];
    if (concise.length > 0) {
      concise.push("→ `sdd-ui serve` で差分と影響ツリーを確認し、再有効化・親付け替え・破棄を判断してください。");
    }
    print({ pass: concise.length === 0, findings: concise, findings_count: concise.length });
    return;
  }

  // gate モードは sdd-ui 側の gate_blocked（未処理の失効・未承認提案）のみで合否を判定し、
  // 書式警告（ID未付与）などの advisory 報告単体ではゲートをブロックしない
  const blockingReports = (parsed.reports ?? [])
    .filter((r) => r.kind !== "書式警告（ID未付与）")
    .map(reportLine);
  const findings = [...importReports, ...marks, ...blockingReports];
  if (parsed.gate_blocked) {
    findings.push("ゲート遮断: 未処理の失効ノードまたは未承認提案が残っています。`sdd-ui serve` で確定してから再実行してください。");
  }
  const pass = !parsed.gate_blocked;
  print({ pass, findings, findings_count: findings.length });
}

if (import.meta.main) main(process.argv.slice(2));
