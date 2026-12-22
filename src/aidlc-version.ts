import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export const TESTED_AIDLC_VERSIONS = ["2.11.5", "2.12.0"] as const;
export const AIDLC_STAMP_PATH = ".claude/tools/data/aidlc-stamp.json";

export function isAidlcManagedPath(docPath: string): boolean {
  const normalized = String(docPath || "").replace(/\\/g, "/").replace(/^\.\//, "");
  return (
    normalized.startsWith("aidlc/spaces/") ||
    normalized.includes("/aidlc/spaces/") ||
    normalized.startsWith("aidlc-docs/") ||
    normalized.includes("/aidlc-docs/") ||
    normalized.startsWith(".aidlc-engine/")
  );
}

/**
 * Returns a warning string if the repository's AI-DLC framework stamp is outside tested versions, or null otherwise.
 */
export function versionProblem(repo: string): string | null {
  const stamp = path.join(repo, AIDLC_STAMP_PATH);
  if (!existsSync(stamp) || !statSync(stamp).isFile()) {
    return null;
  }
  const tested = TESTED_AIDLC_VERSIONS.join("、");
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(stamp, "utf8"));
  } catch {
    return `${AIDLC_STAMP_PATH} を JSON として取得できません。試験済みのバージョン: ${tested}`;
  }
  const version =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>).frameworkVersion
      : null;
  if (typeof version !== "string" || !version) {
    return `${AIDLC_STAMP_PATH} に frameworkVersion がありません。試験済みのバージョン: ${tested}`;
  }
  if ((TESTED_AIDLC_VERSIONS as readonly string[]).includes(version)) {
    return null;
  }
  return `導入先のバージョン: ${version}、試験済みのバージョン: ${tested}`;
}
