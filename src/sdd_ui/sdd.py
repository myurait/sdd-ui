"""Kiro / cc-sdd および GitHub Spec Kit などの SDD 成果物ディレクトリを取り込むアダプタ。

完全非侵襲 Sidecar 原則に基づき、元の Markdown 成果物は一切変更せず、
文書登録・Clarifications Q&A 取り込み・宣言的同期のみを行う。
"""

import re
from pathlib import Path

from sdd_ui import records
from sdd_ui.config import find_document_entry, load_config, normalize_document_path
from sdd_ui.errors import LedgerError
from sdd_ui.sync import sync_documents
from sdd_ui.vocab import KIND_ANSWER, PREFIX_QA, PRIMARY, STATUS_ACTIVE

_CLARIFY_HEADING = re.compile(r"^#{2,3}\s+Clarifications\b", re.IGNORECASE)
_ANY_HEADING = re.compile(r"^(#{1,6})\s+")
_CLARIFY_QA_LINE = re.compile(r"^\s*[-*+]\s+Q:\s*(.+?)\s*(?:→|->)\s*A:\s*(.+)$")

_KIRO_ORDER = ("requirements.md", "research.md", "design.md", "tasks.md")
_SPECKIT_ORDER = ("spec.md", "research.md", "data-model.md", "plan.md", "tasks.md")


def detect_sdd_format(spec_dir):
    """指定ディレクトリが Kiro / cc-sdd か GitHub Spec Kit かを自動判別する。"""
    root = Path(spec_dir).resolve()
    if not root.is_dir():
        raise LedgerError(f"SDD 仕様ディレクトリがありません: {spec_dir}")
    names = {p.name for p in root.glob("*.md")}
    if "spec.md" in names and ({"plan.md", "tasks.md", "research.md", "data-model.md"} & names):
        return "speckit"
    if "requirements.md" in names and (
        {"design.md", "tasks.md", "research.md"} & names or (root / "spec.json").is_file()
    ):
        return "kiro"
    if "spec.md" in names:
        return "speckit"
    if "requirements.md" in names:
        return "kiro"
    raise LedgerError(f"Kiro / GitHub Spec Kit の標準ファイル（requirements.md / spec.md）が見つかりません: {spec_dir}")


def parse_clarifications(text):
    """GitHub Spec Kit の `## Clarifications` 節から `- Q: ... → A: ...` を抽出する。"""
    entries = []
    in_section = False
    section_level = 0
    for line in text.splitlines():
        hm = _ANY_HEADING.match(line)
        if hm:
            lv = len(hm.group(1))
            if _CLARIFY_HEADING.match(line):
                in_section = True
                section_level = lv
                continue
            if in_section and lv <= section_level:
                in_section = False
            continue
        if not in_section:
            continue
        m = _CLARIFY_QA_LINE.match(line)
        if m:
            entries.append({"question": m.group(1).strip(), "answer": m.group(2).strip()})
    return entries


def _ordered_sdd_files(root, fmt):
    order = _KIRO_ORDER if fmt == "kiro" else _SPECKIT_ORDER
    order_map = {name: i for i, name in enumerate(order)}
    files = []
    for name in order:
        p = root / name
        if p.is_file():
            files.append(p.resolve())
    for p in sorted(root.glob("*.md")):
        if p.name not in order_map and p.name != "quickstart.md":
            files.append(p.resolve())
    return files


def import_sdd(prov, spec_dir):
    """Kiro / cc-sdd または GitHub Spec Kit の仕様ディレクトリを非侵襲で取り込み同期する。"""
    root = Path(spec_dir).resolve()
    fmt = detect_sdd_format(root)
    files = _ordered_sdd_files(root, fmt)
    lines = [f"SDD 形式を検出しました: {fmt}（{normalize_document_path(str(root), prov.repo)}）"]

    config = load_config(prov.store)
    listed = {entry.get("path") for entry in config.get("documents", [])}
    for file in files:
        rel = normalize_document_path(str(file), prov.repo)
        if rel not in listed:
            records.doc_add(prov, rel)
            listed.add(rel)
            lines.append(f"文書を登録しました: {rel}")

    # Spec Kit の `## Clarifications`（Q → A）を回答済み1ノード決定として取り込む
    spec_md = root / "spec.md"
    if fmt == "speckit" and spec_md.is_file():
        path = normalize_document_path(str(spec_md.resolve()), prov.repo)
        existing_anchors = {
            n.anchor
            for n in prov.nodes().values()
            if n.kind == KIND_ANSWER and n.path == path
        }
        for idx, item in enumerate(parse_clarifications(spec_md.read_text(encoding="utf-8")), start=1):
            tag = f"CL-{idx}"
            if tag in existing_anchors:
                continue
            unified = f"【論点】{item['question']}\n\n【決定・回答】\n{item['answer']}"
            node = prov.create_node(
                kind=KIND_ANSWER,
                origin=PRIMARY,
                text=unified,
                parents=[],
                op="import",
                prefix=PREFIX_QA,
                status=STATUS_ACTIVE,
                path=path,
                anchor=tag,
                verbatim_ref=f"{path}#{tag}",
                ref={"file": path, "position": tag},
                actor="human",
            )
            lines.append(f"Clarification 決定を登録しました: {node.id}（{path}#{tag}）")

    lines += sync_documents(prov)
    return lines
