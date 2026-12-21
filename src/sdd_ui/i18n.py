"""Multilingual helpers (en / ja / zh) for CLI input normalization and locale selection."""

import os

from sdd_ui.vocab import APPROVAL, OBSERVED, ORGANIZED, PRIMARY, SUPPLEMENT

SUPPORTED_LANGS = ("en", "ja", "zh")
DEFAULT_LANG = "en"

ACTION_ALIASES = {
    # English
    "approve": "承認",
    "revalidate": "再有効化",
    "rebind": "親付け替え",
    "replace": "差し替え",
    "discard": "破棄",
    # Japanese (canonical)
    "承認": "承認",
    "再有効化": "再有効化",
    "親付け替え": "親付け替え",
    "差し替え": "差し替え",
    "破棄": "破棄",
    # Simplified Chinese
    "批准": "承認",
    "重新生效": "再有効化",
    "重绑": "親付け替え",
    "重绑父节点": "親付け替え",
    "替换": "差し替え",
    "废弃": "破棄",
}

ORIGIN_ALIASES = {
    # English
    "primary": PRIMARY,
    "organized": ORGANIZED,
    "supplement": SUPPLEMENT,
    "approval": APPROVAL,
    "observed": OBSERVED,
    # Japanese (canonical)
    PRIMARY: PRIMARY,
    ORGANIZED: ORGANIZED,
    SUPPLEMENT: SUPPLEMENT,
    APPROVAL: APPROVAL,
    OBSERVED: OBSERVED,
    # Simplified Chinese
    "原始回答": PRIMARY,
    "补充": SUPPLEMENT,
    "批准": APPROVAL,
    "观测": OBSERVED,
}


def normalize_lang(raw=None):
    val = (raw or os.environ.get("SDD_UI_LANG") or DEFAULT_LANG).strip().lower()
    if val.startswith("ja"):
        return "ja"
    if val.startswith("zh"):
        return "zh"
    return "en"


def normalize_action(raw):
    key = (raw or "").strip().lower()
    return ACTION_ALIASES.get(key) or ACTION_ALIASES.get((raw or "").strip())


def normalize_origin(raw, *, allowed=None):
    key = (raw or "").strip().lower()
    val = ORIGIN_ALIASES.get(key) or ORIGIN_ALIASES.get((raw or "").strip())
    if val is None:
        return None
    if allowed is not None and val not in allowed:
        return None
    return val
