from pathlib import Path

from sdd_ui.config import SCHEMA

NODES_DIR = "nodes"
PROPOSALS_DIR = "proposals"
LOG_DIR = "log"
TOOL_VERSION = "0.1.0"

CONFIG_TEXT = f"""schema: {SCHEMA}
tool_version: "{TOOL_VERSION}"
baseline_commit: null
documents: []
"""


def init_store(store, repo=None):
    """ノードの保存場所（.sdd-ui/）を初期化する。既存ファイルは上書きしない。"""
    store = Path(store)
    created = []
    store.mkdir(parents=True, exist_ok=True)

    config = store / "config.yml"
    if not config.exists():
        config.write_text(CONFIG_TEXT, encoding="utf-8")
        created.append("config.yml")

    for dirname in (NODES_DIR, LOG_DIR, PROPOSALS_DIR):
        directory = store / dirname
        if not directory.is_dir():
            directory.mkdir()
            created.append(f"{dirname}/")

    repo = Path(repo) if repo else store.parent
    relative = _relative_to_repo(repo, store)
    if relative is not None:
        ignored = [f"{relative}/.clone-id", f"{relative}/.view/", f"{relative}/proposals/"]
        if _add_lines(repo / ".gitignore", ignored):
            created.append(".gitignore")
        if _add_lines(repo / ".gitattributes", [f"{relative}/** linguist-generated=true"]):
            created.append(".gitattributes")
    return created


def _relative_to_repo(repo, store):
    try:
        return store.resolve().relative_to(repo.resolve()).as_posix()
    except ValueError:
        return None


def _add_lines(path, wanted):
    text = path.read_text(encoding="utf-8") if path.exists() else ""
    present = set(text.splitlines())
    missing = [line for line in wanted if line not in present]
    if not missing:
        return False
    if text and not text.endswith("\n"):
        text += "\n"
    path.write_text(text + "\n".join(missing) + "\n", encoding="utf-8")
    return True
