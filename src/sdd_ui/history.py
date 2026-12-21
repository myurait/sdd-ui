import re
import subprocess
from datetime import datetime, time, timezone

from sdd_ui.errors import LedgerError

_DATE = re.compile(r"\d{4}-\d{2}-\d{2}")
_UTC_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
_COMMIT = re.compile(r"[0-9a-f]{7,64}")


def is_commit_hash(value):
    """設定やログから来たコミット値が安全なgit参照ハッシュか検証する。"""
    return isinstance(value, str) and _COMMIT.fullmatch(value) is not None


def parse_said_at(value):
    """ISO 8601 の日付または日時を UTC の `YYYY-MM-DDTHH:MM:SSZ` に正規化する。"""
    text = str(value).strip()
    try:
        if _DATE.fullmatch(text):
            moment = datetime.combine(datetime.fromisoformat(text).date(), time(23, 59, 59))
        else:
            moment = datetime.fromisoformat(text[:-1] + "+00:00" if text.endswith("Z") else text)
    except ValueError:
        raise LedgerError(f"--said-at は ISO 8601 の日付か日時で指定してください: {value}") from None
    if moment.tzinfo is None:
        moment = moment.astimezone()
    return moment.astimezone(timezone.utc).strftime(_UTC_FORMAT)


def git(repo, *args):
    """git コマンドの標準出力を返す。失敗時は None。"""
    try:
        result = subprocess.run(["git", "-C", str(repo), *args], capture_output=True)
    except OSError:
        return None
    return result.stdout.decode("utf-8", errors="replace") if result.returncode == 0 else None


def resolve_commit(repo, name):
    if name.startswith("-"):
        return None
    out = git(repo, "rev-parse", "--verify", "--quiet", f"{name}^{{commit}}")
    return out.strip() or None if out is not None else None


def file_at(repo, commit, path):
    if not is_commit_hash(commit):
        return None
    return git(repo, "show", f"{commit}:./{path}")
