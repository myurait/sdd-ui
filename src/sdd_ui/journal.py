import json
import re
import secrets
import socket
from datetime import datetime, timezone
from pathlib import Path

CLONE_ID_FILE = ".clone-id"
LOG_DIR = "log"


def timestamp_ms():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def recorded_at():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def clone_label(store):
    """<host>-<clone>。クローン識別子は初回書き込み時に生成する。"""
    path = Path(store) / CLONE_ID_FILE
    clone = path.read_text(encoding="utf-8").strip() if path.is_file() else ""
    if not clone:
        clone = secrets.token_hex(4)
        path.write_text(clone + "\n", encoding="utf-8")
    host = re.sub(r"[^A-Za-z0-9-]", "-", socket.gethostname()).strip("-") or "host"
    return f"{host}-{clone}"


def append(store, op, uid, before, after, parents=None, ref=None, reason=None, actor="tool", ai_recommended=None):
    label = clone_label(store)
    row = {
        "ts": timestamp_ms(),
        "clone": label,
        "op": op,
        "uid": uid,
        "actor": actor,
        "before": before,
        "after": after,
        "parents": parents or [],
        "ref": ref,
    }
    if reason is not None:
        row["reason"] = reason
    if ai_recommended:
        row["ai_recommended"] = ai_recommended
        row["override"] = True
    log_dir = Path(store) / LOG_DIR
    log_dir.mkdir(exist_ok=True)
    with (log_dir / f"{label}.jsonl").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(row, ensure_ascii=False) + "\n")


def read_all(store):
    """log/ 配下の全 JSONL ファイルを時刻順に結合して返す。"""
    rows = []
    log_dir = Path(store) / LOG_DIR
    if log_dir.is_dir():
        for path in sorted(log_dir.glob("*.jsonl")):
            for line in path.read_text(encoding="utf-8").splitlines():
                if line.strip():
                    rows.append(json.loads(line))
    rows.sort(key=lambda row: row["ts"])
    return rows
