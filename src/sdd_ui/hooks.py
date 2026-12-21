import contextlib
import io
import json
import sys
from pathlib import Path

from sdd_ui.config import check_schema, normalize_document_path
from sdd_ui.errors import LedgerError
from sdd_ui.marks import run_check
from sdd_ui.provenance import open_provenance
from sdd_ui.reports import REPORT_PROPOSED
from sdd_ui.store import find_store
from sdd_ui.sync import sync_documents
from sdd_ui.views import _children_map

MISSING_MESSAGE = "sdd-ui が入っていないため、仕様の因果同期と失効検査をスキップしました"
WRITE_MATCHER = "Write|Edit|MultiEdit"
# v0.3: UserPromptSubmit（.inbox監視フック）を廃止。軽量な同期通知とターン終了サマリーのみ提供。
EVENTS = {
    "post-tool-use": ("PostToolUse", WRITE_MATCHER),
    "stop": ("Stop", None),
}


def hook_command(name):
    missing = json.dumps({"systemMessage": MISSING_MESSAGE}, ensure_ascii=False)
    return (
        f"if command -v sdd-ui >/dev/null 2>&1; then sdd-ui hook {name}; "
        f"else echo '{missing}'; fi"
    )


def install_hooks(repo):
    """repo/.claude/settings.json に軽量フック（PostToolUse / Stop）を追加する。"""
    path = Path(repo) / ".claude" / "settings.json"
    settings = {}
    if path.is_file():
        try:
            settings = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise LedgerError(f"{path} を JSON として読み込めません: {error}") from None
        if not isinstance(settings, dict):
            raise LedgerError(f"{path} の内容が JSON オブジェクトではありません")
    hooks = settings.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise LedgerError(f"{path} の hooks がオブジェクトではありません")
    added = 0
    for name, (event, matcher) in EVENTS.items():
        command = hook_command(name)
        groups = hooks.setdefault(event, [])
        if not isinstance(groups, list):
            raise LedgerError(f"{path} の hooks.{event} が配列ではありません")
        if _has_command(groups, command):
            continue
        group = {"hooks": [{"type": "command", "command": command}]}
        if matcher:
            group = {"matcher": matcher, **group}
        groups.append(group)
        added += 1
    if added:
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(settings, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return added


def _has_command(groups, command):
    return any(
        isinstance(group, dict)
        and any(isinstance(hook, dict) and hook.get("command") == command for hook in group.get("hooks") or [])
        for group in groups
    )


def run_hook(name, stdin_text):
    """フック出力を返す。作業を止めないよう常に終了コード0で返す。"""
    try:
        data = json.loads(stdin_text) if stdin_text.strip() else {}
        if not isinstance(data, dict):
            raise LedgerError("標準入力が JSON オブジェクトではありません")
        cwd = data.get("cwd") or Path.cwd()
        try:
            store = find_store(None, {}, cwd)
        except LedgerError:
            return ""
        try:
            check_schema(store)
        except LedgerError as error:
            return json.dumps({"systemMessage": str(error)}, ensure_ascii=False)
        with contextlib.redirect_stdout(io.StringIO()):
            return _HANDLERS[name](store, data)
    except Exception as error:
        message = f"sdd-ui hook {name} の処理に失敗しました: {error}"
        return json.dumps({"systemMessage": message}, ensure_ascii=False)


def _post_tool_use(store, data):
    file_path = (data.get("tool_input") or {}).get("file_path")
    if not file_path:
        return ""
    repo = store.parent
    try:
        path = normalize_document_path(file_path, repo)
    except LedgerError:
        return ""
    with open_provenance(store, repo) as prov:
        if not any(entry.get("path") == path for entry in prov.config()["documents"]):
            return ""
        saved = sync_documents(prov, [path])
        result = run_check(prov)
        nodes = prov.nodes()
        own = {node.id for node in nodes.values() if node.path == path}
        children = _children_map(nodes)
    marks = _related_marks(result.marks, own, children)
    if not saved and not marks:
        return ""
    lines = [f"ledger: {path} を同期・検査しました。"]
    lines += [f"  {line}" for line in saved]
    if marks:
        lines.append(f"  ⚠ この変更により {len(marks)} 件のノードが失効しています: {', '.join(m['uid'] for m in marks)}")
        lines.append("  → `sdd-ui ui` または `sdd-ui check` で影響を確認し、再有効化・親付け替え・破棄を判断してください。")
    output = {"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": "\n".join(lines)}}
    return json.dumps(output, ensure_ascii=False)


def _related_marks(marks, own, children):
    related = set(own)
    pending = list(own)
    while pending:
        for child in children.get(pending.pop(), ()):
            if child not in related:
                related.add(child)
                pending.append(child)
    return [mark for mark in marks if mark["uid"] in related]


def _stop(store, data):
    with open_provenance(store, store.parent) as prov:
        result = run_check(prov)
    invalidated = [m["uid"] for m in result.marks]
    proposed = [r["uid"] for r in result.reports if r["kind"] == REPORT_PROPOSED]
    lines = []
    if invalidated:
        lines.append(f"⚠ 失効ノードが {len(invalidated)} 件あります（正の仕様として使用不可）: {', '.join(invalidated)}")
    if proposed:
        lines.append(f"● 未承認の提案ノードが {len(proposed)} 件あります: {', '.join(proposed)}")
    if lines:
        lines.append("→ `sdd-ui ui` で差分と影響ツリーを確認し、承認・再有効化・破棄を行ってください。")
    return json.dumps({"systemMessage": "\n".join(lines)}, ensure_ascii=False) if lines else ""


_HANDLERS = {"post-tool-use": _post_tool_use, "stop": _stop}


def hook_main(name):
    output = run_hook(name, sys.stdin.buffer.read().decode("utf-8", errors="replace"))
    if output:
        print(output)
    return 0
