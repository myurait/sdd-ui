#!/usr/bin/env python3
"""Build a self-contained static GitHub Pages demo bundle for sdd-ui.

Usage:
    uv run python scripts/build_pages_demo.py \\
        --out demo \\
        --project sdd-ui-aidlc="AI-DLC (Dogfooding) — SDD-UI":/path/to/sdd-ui \\
        ...
"""

import argparse
import json
from pathlib import Path

from sdd_ui.provenance import open_provenance
from sdd_ui.store import STORE_DIRNAME
from sdd_ui.ui_server import UI_ASSETS_DIR, build_ui_state


def export_project(repo_path: Path, project_id: str, label: str) -> dict:
    store = repo_path / STORE_DIRNAME
    if not store.is_dir():
        alt = repo_path / "provenance"
        if alt.is_dir():
            store = alt
        else:
            raise FileNotFoundError(f"No {STORE_DIRNAME}/ store found in {repo_path}")
    with open_provenance(store, repo_path) as prov:
        state = build_ui_state(prov)
    state["project_id"] = project_id
    state["name"] = label
    return state


def build_demo(out_dir: Path, project_specs: list[tuple[str, str, Path]]) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    data_dir = out_dir / "demo-data"
    data_dir.mkdir(parents=True, exist_ok=True)

    projects_meta = []
    for pid, label, repo_path in project_specs:
        state = export_project(repo_path.resolve(), pid, label)
        (data_dir / f"{pid}.json").write_text(
            json.dumps(state, ensure_ascii=False, separators=(",", ":")),
            encoding="utf-8",
        )
        projects_meta.append({"id": pid, "name": label})

    manifest = {
        "default": projects_meta[0]["id"] if projects_meta else "",
        "projects": projects_meta,
    }
    (data_dir / "projects.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    canvas_html = (UI_ASSETS_DIR / "canvas.html").read_text(encoding="utf-8")
    demo_boot = "<script>window.SDD_UI_DEMO = true;</script>\n<script>"
    assert "<script>" in canvas_html
    index_html = canvas_html.replace("<script>", demo_boot, 1)
    (out_dir / "index.html").write_text(index_html, encoding="utf-8")
    (out_dir / ".nojekyll").write_text("", encoding="utf-8")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build static GitHub Pages demo for sdd-ui")
    parser.add_argument("--out", default="demo", help="Output directory (default: demo)")
    parser.add_argument(
        "--project",
        action="append",
        required=True,
        metavar="ID=LABEL:PATH",
        help="Project entry in ID=Display Label:/abs/path format (repeatable)",
    )
    args = parser.parse_args()
    specs = []
    for raw in args.project:
        pid, rest = raw.split("=", 1)
        label, path_str = rest.rsplit(":", 1)
        specs.append((pid.strip(), label.strip(), Path(path_str.strip())))
    build_demo(Path(args.out), specs)
    print(f"Built static demo in {args.out}/ with {len(specs)} project(s).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
