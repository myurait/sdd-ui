export const TOOL_VERSION = "0.1.0";

// Origins (出所)
export const PRIMARY = "一次回答";
export const ORGANIZED = "整理";
export const SUPPLEMENT = "補完";
export const APPROVAL = "承認";
export const OBSERVED = "観測";
export const ORIGINS = [PRIMARY, ORGANIZED, SUPPLEMENT, APPROVAL, OBSERVED] as const;
export type Origin = (typeof ORIGINS)[number];

// Proposal action constants (canonical values consumed by canvas.html)
export const ACTION_APPROVE = "承認";
export const ACTION_REVALIDATE = "再有効化";
export const ACTION_REBIND = "親付け替え";
export const ACTION_REPLACE = "差し替え";
export const ACTION_DISCARD = "破棄";
export const PROPOSAL_ACTIONS = [
  ACTION_APPROVE,
  ACTION_REVALIDATE,
  ACTION_REBIND,
  ACTION_REPLACE,
  ACTION_DISCARD,
] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];

// Node kinds
export const KIND_QUESTION = "question";
export const KIND_ANSWER = "answer";
export const KIND_SPEC = "spec";
export const KINDS = [KIND_QUESTION, KIND_ANSWER, KIND_SPEC] as const;
export type NodeKind = (typeof KINDS)[number];

// Parent link roles
export const ROLE_TARGET = "対象";
export const ROLE_PREMISE = "前提";
export const ROLES = [ROLE_TARGET, ROLE_PREMISE] as const;
export type LinkRole = (typeof ROLES)[number];

// Persisted statuses (invalidated is dynamically computed)
export const STATUS_PROPOSED = "proposed";
export const STATUS_ACTIVE = "active";
export const STATUS_DISCARDED = "discarded";
export const STATUSES = [STATUS_PROPOSED, STATUS_ACTIVE, STATUS_DISCARDED] as const;
export type NodeStatus = (typeof STATUSES)[number];

// Dynamically computed status
export const STATE_INVALIDATED = "invalidated";
export type EffectiveStatus = NodeStatus | typeof STATE_INVALIDATED;

// Direct invalidation causes
export const CAUSE_REVISED = "parent_revised";
export const CAUSE_DISCARDED = "parent_discarded";
export const CAUSE_REVALIDATED = "parent_revalidated";
export type InvalidationCause =
  | typeof CAUSE_REVISED
  | typeof CAUSE_DISCARDED
  | typeof CAUSE_REVALIDATED;

export const CAUSE_LABELS: Record<InvalidationCause, string> = {
  [CAUSE_REVISED]: "本文の改定",
  [CAUSE_DISCARDED]: "親の破棄",
  [CAUSE_REVALIDATED]: "親の再有効化",
};

export const STATUS_LABELS: Record<EffectiveStatus, string> = {
  [STATUS_PROPOSED]: "提案中",
  [STATUS_ACTIVE]: "有効",
  [STATUS_DISCARDED]: "破棄",
  [STATE_INVALIDATED]: "失効",
};

export const PREFIX_QA = "QA";
export const PREFIX_SPEC = "SPEC";
