import json
import subprocess
import sys

import pytest


@pytest.fixture
def run_ledger():
    def _run(cwd, *args, check=True):
        result = subprocess.run(
            [sys.executable, "-m", "sdd_ui", *args],
            cwd=cwd,
            capture_output=True,
            text=True,
        )
        if check and result.returncode != 0:
            raise AssertionError(f"ledger {' '.join(args)} failed ({result.returncode}):\n{result.stderr}\n{result.stdout}")
        return result

    return _run


@pytest.fixture
def init_repo(tmp_path, run_ledger):
    repo = tmp_path / "repo"
    repo.mkdir()
    subprocess.run(["git", "init", "-q"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.name", "Test User"], cwd=repo, check=True)
    subprocess.run(["git", "config", "user.email", "test@example.com"], cwd=repo, check=True)
    run_ledger(repo, "init")
    return repo


def parse_json(result):
    return json.loads(result.stdout)
