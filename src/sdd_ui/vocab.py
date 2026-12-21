# 出所（origin）の5区分（一次回答 / 整理 / 補完 / 承認 / 観測）
PRIMARY = "一次回答"
ORGANIZED = "整理"
SUPPLEMENT = "補完"
APPROVAL = "承認"
OBSERVED = "観測"
ORIGINS = (PRIMARY, ORGANIZED, SUPPLEMENT, APPROVAL, OBSERVED)

# AI復旧提案アクション
ACTION_REPLACE = "差し替え"

# ノード種別（kind）
KIND_QUESTION = "question"
KIND_ANSWER = "answer"
KIND_SPEC = "spec"
KINDS = (KIND_QUESTION, KIND_ANSWER, KIND_SPEC)

# 親リンクの役割（role）
ROLE_TARGET = "対象"
ROLE_PREMISE = "前提"
ROLES = (ROLE_TARGET, ROLE_PREMISE)

# 永続状態（status）— 失効（invalidated）は動的算出
STATUS_PROPOSED = "proposed"
STATUS_ACTIVE = "active"
STATUS_DISCARDED = "discarded"
STATUSES = (STATUS_PROPOSED, STATUS_ACTIVE, STATUS_DISCARDED)

# 動的算出状態
STATE_INVALIDATED = "invalidated"

# 直接失効の原因（cause）
CAUSE_REVISED = "parent_revised"
CAUSE_DISCARDED = "parent_discarded"
CAUSE_REVALIDATED = "parent_revalidated"

CAUSE_LABELS = {
    CAUSE_REVISED: "本文の改定",
    CAUSE_DISCARDED: "親の破棄",
    CAUSE_REVALIDATED: "親の再有効化",
}

STATUS_LABELS = {
    STATUS_PROPOSED: "提案中",
    STATUS_ACTIVE: "有効",
    STATUS_DISCARDED: "破棄",
    STATE_INVALIDATED: "失効",
}

PREFIX_QA = "QA"
PREFIX_SPEC = "SPEC"
