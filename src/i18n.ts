import {
  ACTION_APPROVE,
  ACTION_DISCARD,
  ACTION_REBIND,
  ACTION_REPLACE,
  ACTION_REVALIDATE,
  APPROVAL,
  OBSERVED,
  ORGANIZED,
  PRIMARY,
  SUPPLEMENT,
  type Origin,
  type ProposalAction,
} from "./vocab.js";

export const SUPPORTED_LANGS = ["en", "ja", "zh"] as const;
export type SupportedLang = (typeof SUPPORTED_LANGS)[number];
export const DEFAULT_LANG: SupportedLang = "en";

export const ACTION_ALIASES: Record<string, ProposalAction> = {
  // English
  approve: ACTION_APPROVE,
  revalidate: ACTION_REVALIDATE,
  rebind: ACTION_REBIND,
  replace: ACTION_REPLACE,
  discard: ACTION_DISCARD,
  // Japanese (canonical)
  [ACTION_APPROVE]: ACTION_APPROVE,
  [ACTION_REVALIDATE]: ACTION_REVALIDATE,
  [ACTION_REBIND]: ACTION_REBIND,
  [ACTION_REPLACE]: ACTION_REPLACE,
  [ACTION_DISCARD]: ACTION_DISCARD,
  // Simplified Chinese
  批准: ACTION_APPROVE,
  重新生效: ACTION_REVALIDATE,
  重绑: ACTION_REBIND,
  重绑父节点: ACTION_REBIND,
  替换: ACTION_REPLACE,
  废弃: ACTION_DISCARD,
};

export const ORIGIN_ALIASES: Record<string, Origin> = {
  // English
  primary: PRIMARY,
  organized: ORGANIZED,
  supplement: SUPPLEMENT,
  approval: APPROVAL,
  observed: OBSERVED,
  // Japanese (canonical)
  [PRIMARY]: PRIMARY,
  [ORGANIZED]: ORGANIZED,
  [SUPPLEMENT]: SUPPLEMENT,
  [APPROVAL]: APPROVAL,
  [OBSERVED]: OBSERVED,
  // Simplified Chinese
  原始回答: PRIMARY,
  补充: SUPPLEMENT,
  批准: APPROVAL,
  观测: OBSERVED,
};

export function normalizeLang(raw?: string | null, env: NodeJS.ProcessEnv = process.env): SupportedLang {
  const val = (raw ?? env.SDD_UI_LANG ?? DEFAULT_LANG).trim().toLowerCase();
  if (val.startsWith("ja")) return "ja";
  if (val.startsWith("zh")) return "zh";
  return "en";
}

export function normalizeAction(raw?: string | null): ProposalAction | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  return ACTION_ALIASES[trimmed.toLowerCase()] ?? ACTION_ALIASES[trimmed] ?? null;
}

export function normalizeOrigin(raw?: string | null, allowed?: readonly Origin[]): Origin | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  const val = ORIGIN_ALIASES[trimmed.toLowerCase()] ?? ORIGIN_ALIASES[trimmed] ?? null;
  if (!val) return null;
  if (allowed && !allowed.includes(val)) return null;
  return val;
}
