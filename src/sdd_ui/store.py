import os
from pathlib import Path

from sdd_ui.errors import LedgerError

STORE_DIRNAME = ".sdd-ui"
STORE_ENV = "SDD_UI_STORE"


def find_store(explicit=None, env=None, cwd=None):
    """--store、環境変数、上へたどった .sdd-ui/ の順にノードの保存場所を決める。"""
    env = os.environ if env is None else env
    cwd = Path.cwd() if cwd is None else Path(cwd)
    if explicit:
        return _existing(Path(explicit), "--store")
    if env.get(STORE_ENV):
        return _existing(Path(env[STORE_ENV]), STORE_ENV)
    for directory in [cwd, *cwd.parents]:
        candidate = directory / STORE_DIRNAME
        if candidate.is_dir():
            return candidate.resolve()
    raise LedgerError(
        f"ノードの保存場所（{STORE_DIRNAME}/）が見つかりません。"
        "sdd-ui init で作るか、--store か環境変数 SDD_UI_STORE で指定してください。"
    )


def target_store(explicit=None, env=None, cwd=None):
    """sdd-ui init が作る保存場所。指定が無ければ、実行したディレクトリの .sdd-ui/ にする。"""
    env = os.environ if env is None else env
    cwd = Path.cwd() if cwd is None else Path(cwd)
    if explicit:
        return Path(explicit).resolve()
    if env.get(STORE_ENV):
        return Path(env[STORE_ENV]).resolve()
    return (cwd / STORE_DIRNAME).resolve()


def _existing(path, source):
    if not path.is_dir():
        raise LedgerError(f"{source} で指定されたノードの保存場所がありません: {path}")
    return path.resolve()
