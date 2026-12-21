import json
import re
from collections import defaultdict
from pathlib import Path, PurePosixPath

import yaml

from sdd_ui import history, records
from sdd_ui.config import normalize_document_path
from sdd_ui.errors import LedgerError
from sdd_ui.spec_parser import parse_spec_items
from sdd_ui.vocab import (
    APPROVAL,
    KIND_ANSWER,
    KIND_QUESTION,
    KIND_SPEC,
    ORGANIZED,
    PREFIX_QA,
    PRIMARY,
    ROLE_PREMISE,
    ROLE_TARGET,
    STATUS_ACTIVE,
    STATUS_DISCARDED,
    SUPPLEMENT,
)

_QUESTION_HEADING = re.compile(
    r"^(#{2,3})\s+(?:"
    r"Question\s+(?:([QR])-?(\d+)|(\d+))"
    r"|([QR])-?(\d+)(?:\.(?=\s|$)|(?=\s|$))"
    r")(?:\s*(.*?))?\s*$"
)
_ANY_HEADING = re.compile(r"^(#{1,6})\s")
_OPTION = re.compile(r"^\s*(?:[-*]\s+)?([A-Z])\.\s+(.+?)\s*$")
_ANSWER_TAG = re.compile(r"^\[Answer\]:[ \t]*(.*)$")
_CHOICE = re.compile(r"([A-Z](?:\s*,\s*[A-Z])*)(?:\.(?=\s|$)|$)")
_RULE = re.compile(r"^\s*-{3,}\s*$")
_FIELD = re.compile(r"^\*\*([^*]+)\*\*:[ \t]*(.*)$")
_BLOCK_END = re.compile(r"\n---[ \t]*(?:\n|$)")
_QUESTION_TOKEN = re.compile(r"(?:^|,)\s*Q(\d+)\s*:")
_QUESTION_UID = re.compile(r"\[([A-Za-z][A-Za-z0-9._-]{1,63})\]")
_PREMISE_COMMENT = re.compile(r"<!--\s*ledger:\s*parents?=([^\s>]+)\s*-->")
_YAML_SOT_BLOCK = re.compile(r"```yaml\s+source-of-truth\s*\n(.*?)```", re.DOTALL)
_CLAIM_TAGS = re.compile(r"\[(desc|scope|assumption|Q\d+|memory:[A-Za-z0-9._-]+)\]")

_HARNESS_DIRS = (".claude", ".codex", ".kiro", ".cursor")
_NOT_PHASES = ("audit", "verification")


def parse_questions(text):
    """質問ファイルを `## Q<n>.` / `## Q-<n>` / `## Question <n>` / `## Question Q-<n>` / `### Question R-<n>` 等の見出しごとに分解する。
    `Question L1/L2`（振り返りの学び）や `Question Plan Approval`（まとめ承認ゲート）等の運用メタ質問は対象外とする。
    """
    questions = []
    current = None
    for line in text.splitlines():
        heading = _QUESTION_HEADING.match(line)
        if heading:
            prefix = (heading.group(2) or heading.group(5) or "Q").upper()
            number = int(heading.group(3) or heading.group(4) or heading.group(6))
            raw_title = (heading.group(7) or "").strip()
            current = {
                "level": len(heading.group(1)),
                "tag": f"{prefix}{number}",
                "number": number,
                "title": raw_title,
                "body": [],
                "options": [],
                "answer_lines": None,
                "premises": [],
            }
            questions.append(current)
        elif current is not None:
            hm = _ANY_HEADING.match(line)
            if hm and len(hm.group(1)) <= current["level"]:
                current = None
            else:
                _add_line(current, line)
    for question in questions:
        question.pop("level", None)
        answer = "\n".join(question.pop("answer_lines") or []).strip()
        question["answer"] = None if re.fullmatch(r"_*", answer) else answer
        if not question["title"] and question["body"]:
            question["title"] = question["body"].pop(0)
        elif question["title"].startswith(("（", "(")) and question["body"]:
            question["title"] = f"{question['body'].pop(0)} {question['title']}"
    return questions


def _add_line(question, line):
    premise_m = _PREMISE_COMMENT.search(line)
    if premise_m:
        question["premises"].extend(p.strip() for p in premise_m.group(1).split(",") if p.strip())
        return
    tag = _ANSWER_TAG.match(line)
    if tag:
        question["answer_lines"] = [tag.group(1)]
    elif question["answer_lines"] is not None:
        if not (line.strip().startswith("**Mode:**") or _RULE.match(line)):
            question["answer_lines"].append(line)
    elif _OPTION.match(line):
        question["options"].append(_OPTION.match(line).groups())
    elif line.strip():
        question["body"].append(line.strip())


def question_text(question):
    parts = [p for p in [question["title"], *question["body"], *(f"{letter}. {label}" for letter, label in question["options"])] if p]
    return "\n".join(parts)


def answer_origin(answer, options):
    match = _CHOICE.match(answer.strip())
    if not match:
        return PRIMARY
    letters = {item.strip() for item in match.group(1).split(",")}
    known = {letter for letter, _ in options}
    if "X" in letters or (known and not letters <= known):
        return PRIMARY
    return APPROVAL


def parse_audit(text, file):
    rows = []
    for block in _BLOCK_END.split(text.replace("\r\n", "\n")):
        fields = {}
        for line in block.splitlines():
            field = _FIELD.match(line)
            if field and field.group(1) not in fields:
                fields[field.group(1)] = field.group(2).strip()
        if "Timestamp" in fields and "Event" in fields:
            rows.append({"file": file, "timestamp": fields["Timestamp"], "event": fields["Event"], "fields": fields})
    return sorted(rows, key=lambda row: row["timestamp"])


def person_reply(row):
    value = row["fields"].get("Person Reply") if row else None
    return value.replace("\\n", "\n") if value else None


def stage_defined(repo, phase, stage):
    return any(
        (Path(repo) / harness / "aidlc-common" / "stages" / phase / f"{stage}.md").is_file() for harness in _HARNESS_DIRS
    )


class _Record:
    def __init__(self, prov, record_dir):
        self.prov = prov
        self.dir = record_dir
        self.rel = normalize_document_path(str(record_dir), prov.repo)
        self.stages = {}
        self.artifacts = {}
        self._defined = {}
        for phase in _folders(record_dir):
            if phase.name in _NOT_PHASES:
                continue
            for folder in _folders(phase):
                for unit, stage in self._stage_dirs(phase.name, folder):
                    where = (phase.name, stage.name, unit)
                    self.stages[normalize_document_path(str(stage.resolve()), prov.repo)] = where
                    for file in _stage_artifacts(stage):
                        path = normalize_document_path(str(file), prov.repo)
                        self.artifacts[path] = where

    def _stage_dirs(self, phase, folder):
        if not self.defined(phase, folder.name):
            inside = [item for item in _folders(folder) if self.defined(phase, item.name)]
            if inside:
                return [(folder.name, stage) for stage in inside]
        return [(None, folder)]

    def defined(self, phase, stage):
        if (phase, stage) not in self._defined:
            self._defined[(phase, stage)] = stage_defined(self.prov.repo, phase, stage)
        return self._defined[(phase, stage)]

    def stage_dir(self, path):
        for parent in PurePosixPath(path).parents:
            if str(parent) in self.stages:
                return str(parent)
        return None

    def stage_of(self, path):
        return self.stages.get(self.stage_dir(path))

    def listed(self):
        return [entry["path"] for entry in self.prov.config()["documents"]]


def _folders(directory):
    return sorted(item for item in directory.iterdir() if item.is_dir() and not item.name.startswith("."))


def _stage_artifacts(stage_dir):
    files = []
    for file in sorted(stage_dir.rglob("*.md")):
        folders = file.relative_to(stage_dir).parts[:-1]
        if "reviews" in folders or any(part.startswith(".") for part in folders):
            continue
        if file.name == "memory.md" or file.name.endswith("-questions.md") or file.name.startswith("review-iteration-"):
            continue
        files.append(file.resolve())
    return files


def import_record(prov, record):
    """AI-DLC の intent 記録ディレクトリから文書・質問/回答・traceability.json・BR・Intent Captureタグを統合取り込みする。"""
    record_dir = Path(record).resolve()
    if not record_dir.is_dir():
        raise LedgerError(f"記録ディレクトリがありません: {record}")
    rec = _Record(prov, record_dir)

    rows = []
    audit_dir = record_dir / "audit"
    if audit_dir.is_dir():
        for file in sorted(audit_dir.glob("*.md")):
            file_rel = normalize_document_path(str(file.resolve()), prov.repo)
            rows += parse_audit(file.read_text(encoding="utf-8"), file_rel)
    answered_rows = _answer_rows(rows)

    lines = _register_documents(rec)
    # 1. 質問ファイルと回答の取り込み
    q_answer_map = {}
    for file in sorted(record_dir.rglob("*-questions.md")):
        if any(part.startswith(".") for part in file.relative_to(record_dir).parts):
            continue
        q_lines, q_map = _import_questions(rec, file, answered_rows)
        lines += q_lines
        q_answer_map.update(q_map)

    # 2. Intent Capture の出所タグ（[desc], [Q<n>], [assumption]）の取り込み
    lines += _import_intent_capture(rec, q_answer_map)

    # 3. traceability.json（FR/NFR ID + of + upstream->target coverage）の取り込み
    lines += _import_traceability(rec)

    # 4. functional-design の rules.md（yaml source-of-truth ブロックの BR ルール）の取り込み
    lines += _import_business_rules(rec)

    # 5. ゲート承認の未記録報告
    for row in rows:
        if row["event"] == "GATE_APPROVED":
            lines += _import_gate(rec, row)
    return lines


def _register_documents(rec):
    listed = set(rec.listed())
    lines = []
    # 上流フェーズ・ステージ順に登録し、正本定義（requirements.md 等）が下流文書より常に先になるようにする
    phase_order = {"ideation": 0, "inception": 1, "construction": 2, "operation": 3}
    stage_order = {
        "intent-capture": 0,
        "reverse-engineering": 1,
        "requirements-analysis": 2,
        "requirements": 2,
        "user-stories": 3,
        "application-design": 4,
        "units-generation": 5,
        "delivery-planning": 6,
        "functional-design": 7,
        "nfr-requirements": 8,
        "nfr-design": 9,
        "infrastructure-design": 10,
        "code-generation": 11,
        "verification": 12,
    }
    ordered_paths = sorted(
        rec.artifacts,
        key=lambda p: (
            phase_order.get(rec.artifacts[p][0], 9),
            stage_order.get(rec.artifacts[p][1], 99),
            p,
        ),
    )
    for path in ordered_paths:
        if path not in listed:
            records.doc_add(rec.prov, path)
            lines.append(f"文書を登録しました: {path}")
    return lines


def _answer_rows(rows):
    found = {}
    for row in rows:
        if row["event"] != "QUESTION_ANSWERED":
            continue
        numbers = {int(number) for number in _QUESTION_TOKEN.findall(row["fields"].get("Details", ""))}
        for number in numbers:
            found[(row["fields"].get("Stage"), _unit_of(row), number)] = (row, len(numbers) == 1)
    return found


def _unit_of(row):
    unit = row["fields"].get("Unit")
    return None if unit in (None, "", "stage-level") else unit


def _import_questions(rec, file, answered_rows):
    """質問ファイルを取り込む。
    単体成文の原則（DOM-01）に基づき:
    - 回答済みの Q&A は「問い＋回答」を1枚の完結した決定ノード（kind=answer）として登録する
    - 未回答の質問のみオープンな質問ノード（kind=question, status=proposed）として登録する
    """
    prov = rec.prov
    path = normalize_document_path(str(file.resolve()), prov.repo)
    where = rec.stage_of(path)
    lines = []
    q_answer_map = {}
    for question in parse_questions(file.read_text(encoding="utf-8")):
        tag = question.get("tag") or f"Q{question['number']}"
        if question["answer"] is None:
            node = _question_node(prov, question, path, tag)
            if node is None:
                valid_premises = [(pid, ROLE_PREMISE) for pid in question["premises"] if pid in prov.nodes()]
                node = prov.create_node(
                    kind=KIND_QUESTION,
                    origin=SUPPLEMENT,
                    text=question_text(question),
                    parents=valid_premises,
                    op="import",
                    prefix=PREFIX_QA,
                    path=path,
                    anchor=tag,
                    ref={"file": path, "position": tag},
                    actor="tool",
                )
                lines.append(f"未回答の質問を登録しました: {node.id}（{path}#{tag}）")
            continue

        existing_ans = _find_unified_answer_node(prov, path, tag)
        if existing_ans is not None:
            q_answer_map[(where[1] if where else "", tag)] = existing_ans.id
            continue
        # 未回答のまま取り込まれていた旧 question ノードがあれば、回答統合時に前提を引き継いで破棄する
        old_q = _question_node(prov, question, path, tag)
        extra_premises = (
            [link.id for link in old_q.parents if link.role == ROLE_PREMISE]
            if old_q is not None and old_q.status != STATUS_DISCARDED
            else []
        )
        ans_lines, ans_uid = _import_unified_qa_answer(
            rec, question, path, tag, where, answered_rows, extra_premises=extra_premises
        )
        if old_q is not None and old_q.status != STATUS_DISCARDED:
            prov.discard(
                old_q,
                reason=f"回答確定（{ans_uid}）に伴い1ノードへ統合",
                replaced_by=[ans_uid],
                actor="tool",
            )
            ans_lines.append(f"未回答質問 {old_q.id} を {ans_uid} へ統合しました")
        lines += ans_lines
        q_answer_map[(where[1] if where else "", tag)] = ans_uid
    return lines, q_answer_map


def _find_unified_answer_node(prov, path, tag):
    for node in prov.nodes().values():
        if node.kind == KIND_ANSWER and node.path == path and node.anchor == tag:
            return node
    # 旧形式（question -> answer の2枚分割）で既に取り込まれている場合の後方互換
    for node in prov.nodes().values():
        if node.kind == KIND_QUESTION and node.path == path and node.anchor == tag:
            ans = _find_answer_node(prov, node)
            if ans is not None:
                return ans
    return None


def _import_unified_qa_answer(rec, question, path, tag, where, answered_rows, *, extra_premises=()):
    prov = rec.prov
    stage, unit = where[1:] if where else (None, None)
    row, alone = answered_rows.get((stage, unit, question["number"]), (None, False))
    reply = person_reply(row)
    origin = answer_origin(question["answer"], question["options"])
    stamp = _normalized(row["timestamp"]) if row else None
    source = f"{row['file']}#{row['timestamp']}" if reply else f"{path}#{tag}"
    answer_body = reply if reply and alone else question["answer"]

    q_parts = [f"【論点】{question['title']}"]
    if question["body"]:
        q_parts.extend(question["body"])
    if question["options"]:
        q_parts.extend(f"{letter}. {label}" for letter, label in question["options"])
    q_parts.append("")
    q_parts.append("【決定・回答】")
    q_parts.append(answer_body)
    unified_text = "\n".join(q_parts).strip()

    all_premises = list(dict.fromkeys([*question["premises"], *extra_premises]))
    valid_premises = [(pid, ROLE_PREMISE) for pid in all_premises if pid in prov.nodes()]
    node = prov.create_node(
        kind=KIND_ANSWER,
        origin=origin,
        text=unified_text,
        parents=valid_premises,
        op="import",
        prefix=PREFIX_QA,
        status=STATUS_ACTIVE,
        path=path,
        anchor=tag,
        verbatim_ref=source,
        ref={"file": source.split("#")[0], "position": source.split("#", 1)[1], "question": f"{path}#{tag}", "answered_at": stamp},
        actor="human",
    )
    return [f"Q&A決定（{origin}）を登録しました: {node.id}（{path}#{tag}）"], node.id


def _question_node(prov, question, path, tag):
    nodes = prov.nodes()
    for uid in _QUESTION_UID.findall("\n".join([question["title"], *question["body"]])):
        node = nodes.get(uid)
        if node is not None and node.kind == KIND_QUESTION:
            return node
    for node in nodes.values():
        if node.kind == KIND_QUESTION and node.path == path and node.anchor == tag:
            return node
    return None


def _find_answer_node(prov, question_node):
    for node in prov.nodes().values():
        if node.kind == KIND_ANSWER and node.role_of(question_node.id) == ROLE_TARGET:
            return node
    return None


def _import_answer(rec, question_node, question, path, tag, where, answered_rows):
    prov = rec.prov
    stage, unit = where[1:] if where else (None, None)
    row, alone = answered_rows.get((stage, unit, question["number"]), (None, False))
    reply = person_reply(row)
    origin = answer_origin(question["answer"], question["options"])
    stamp = _normalized(row["timestamp"]) if row else None
    source = f"{row['file']}#{row['timestamp']}" if reply else f"{path}#{tag}"
    premises = [link.id for link in question_node.parents if link.role == ROLE_PREMISE]
    uid = records.answer(
        prov,
        origin,
        reply if reply and alone else question["answer"],
        to=[question_node.id],
        premises=premises,
        thread=path,
        verbatim_ref=source,
        op="import",
        ref={"file": source.split("#")[0], "position": source.split("#", 1)[1], "question": f"{path}#{tag}", "answered_at": stamp},
        actor="human",
    )
    return [f"{origin}を登録しました: {uid}（{path}#{tag}）"], uid


def _import_intent_capture(rec, q_answer_map):
    """Intent Capture 成果物内の [desc]/[Q<n>]/[assumption] タグ付き項目を取り込む。"""
    prov = rec.prov
    lines = []
    for path, where in rec.artifacts.items():
        if where[1] != "intent-capture":
            continue
        content = prov.document_text(path)
        if not content:
            continue
        claim_index = 0
        for line in content.splitlines():
            stripped = line.strip()
            if not stripped or stripped.startswith("#"):
                continue
            tags = _CLAIM_TAGS.findall(stripped)
            if not tags:
                continue
            claim_index += 1
            body = _CLAIM_TAGS.sub("", stripped).lstrip("-* ").strip()
            if not body:
                continue
            node_id = f"IC-{Path(path).stem}-{claim_index}"
            if node_id in prov.nodes():
                existing = prov.nodes()[node_id]
                if existing.status != STATUS_DISCARDED and existing.text != body:
                    prov.update_text(existing, body, op="import", actor="tool")
                    lines.append(f"Intent項目を更新しました: {node_id}")
                continue
            parent_pairs = []
            origin = ORGANIZED
            for tag in tags:
                if tag == "assumption":
                    origin = SUPPLEMENT
                elif tag.startswith("Q"):
                    ans_uid = q_answer_map.get(("intent-capture", tag))
                    if ans_uid:
                        parent_pairs.append((ans_uid, ROLE_PREMISE))
            if origin == ORGANIZED and not parent_pairs:
                # [desc] や [scope] 等、外部ルート起点の場合は一次回答相当として active 扱い
                origin = PRIMARY if "desc" in tags else SUPPLEMENT
            created = prov.create_node(
                kind=KIND_SPEC,
                origin=origin,
                text=body,
                parents=parent_pairs,
                op="import",
                uid=node_id,
                status=STATUS_ACTIVE if origin == PRIMARY else None,
                path=path,
                anchor=node_id,
                actor="tool",
            )
            lines.append(f"Intent項目を登録しました: {created.id} [{created.origin}]（{path}）")
    return lines


def is_aidlc_managed_path(path):
    """AI-DLC の管理下成果物（aidlc/spaces/... 等）かどうかを判定する。"""
    normalized = str(path or "").replace("\\", "/").lstrip("./")
    return (
        normalized.startswith("aidlc/spaces/")
        or "/aidlc/spaces/" in normalized
        or normalized.startswith(".aidlc-engine/")
    )


def _import_traceability(rec):
    """AI-DLC の traceability.json から FR/NFR/AC/BR の永続IDと親子関係を直接取り込む。"""
    prov = rec.prov
    lines = []
    # 全ステージ成果物からIDごとの本文マップを構築（上流ステージ優先で先勝ち）
    phase_order = {"ideation": 0, "inception": 1, "construction": 2, "operation": 3}
    stage_order = {
        "intent-capture": 0,
        "reverse-engineering": 1,
        "requirements-analysis": 2,
        "requirements": 2,
        "user-stories": 3,
        "application-design": 4,
        "units-generation": 5,
        "delivery-planning": 6,
        "functional-design": 7,
    }
    ordered_artifacts = sorted(
        rec.artifacts,
        key=lambda p: (
            phase_order.get(rec.artifacts[p][0], 9),
            stage_order.get(rec.artifacts[p][1], 99),
            p,
        ),
    )
    spec_text_map = {}
    for path in ordered_artifacts:
        content = prov.document_text(path)
        if not content:
            continue
        for item in parse_spec_items(content):
            spec_text_map.setdefault(item.id, (path, item))

    trace_files = sorted(rec.dir.rglob("traceability.json"))
    # Pass 1: ids（FR1, FR1.1 of FR1, NFR1 など）を登録
    for trace_file in trace_files:
        rel_trace = normalize_document_path(str(trace_file.resolve()), prov.repo)
        try:
            data = json.loads(trace_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            lines.append(f"報告: traceability.json を読み込めませんでした（互換性フォールバック）: {rel_trace}")
            continue
        if not isinstance(data, dict) or (
            data.get("ids") is not None and not isinstance(data.get("ids"), list)
        ):
            lines.append(f"報告: traceability.json の書式が想定と異なります（互換性フォールバック）: {rel_trace}")
            continue
        for entry in data.get("ids") or []:
            if not isinstance(entry, dict):
                continue
            req_id = entry.get("id")
            if not req_id:
                continue
            parent_of = entry.get("of")
            path, item = spec_text_map.get(req_id, ("", None))
            body = item.body if item else f"{req_id} ({entry.get('kind', 'requirement')})"
            parents = []
            if parent_of and parent_of in prov.nodes():
                parents.append((parent_of, ROLE_PREMISE))
            if item:
                for pid in item.parents:
                    if pid in prov.nodes() and pid != parent_of:
                        parents.append((pid, ROLE_PREMISE))
            if req_id in prov.nodes():
                existing = prov.nodes()[req_id]
                if existing.status != STATUS_DISCARDED and item and existing.text != body:
                    prov.update_text(existing, body, op="import", actor="tool")
                    lines.append(f"要件を更新しました: {req_id}")
                continue
            origin = (item.origin if item and item.origin else (ORGANIZED if parents else SUPPLEMENT))
            created = prov.create_node(
                kind=KIND_SPEC,
                origin=origin,
                text=body,
                parents=parents,
                op="import",
                uid=req_id,
                path=path,
                anchor=req_id,
                actor="tool",
            )
            lines.append(f"AI-DLC IDを登録しました: {created.id} [{created.origin}/{created.status}]")

    # Pass 2: coverage（上流ID -> 下流target ID）の親子リンクを構築
    for trace_file in trace_files:
        rel_trace = normalize_document_path(str(trace_file.resolve()), prov.repo)
        try:
            data = json.loads(trace_file.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        raw_coverage = data.get("coverage")
        if raw_coverage is not None and not isinstance(raw_coverage, list):
            lines.append(f"報告: traceability.json の coverage 書式が想定と異なります（互換性フォールバック）: {rel_trace}")
            continue
        parent_map = defaultdict(list)
        bad_row = False
        for row in raw_coverage or []:
            if not isinstance(row, dict):
                bad_row = True
                continue
            if row.get("status") != "OK":
                continue
            upstream = row.get("id")
            target = row.get("target")
            if isinstance(upstream, str) and isinstance(target, str) and upstream and target and not _looks_like_filepath(target):
                parent_map[target].append(upstream)
        if bad_row:
            lines.append(f"報告: traceability.json の coverage に不正な要素が含まれています（互換性フォールバック）: {rel_trace}")
        for target_id, upstreams in parent_map.items():
            if target_id in prov.nodes():
                continue
            valid_parents = [(u, ROLE_PREMISE) for u in dict.fromkeys(upstreams) if u in prov.nodes()]
            if not valid_parents:
                continue
            path, item = spec_text_map.get(target_id, ("", None))
            body = item.body if item else target_id
            created = prov.create_node(
                kind=KIND_SPEC,
                origin=ORGANIZED,
                text=body,
                parents=valid_parents,
                op="import",
                uid=target_id,
                path=path,
                anchor=target_id,
                actor="tool",
            )
            lines.append(f"トレース項目を登録しました: {created.id} ← {', '.join(u for u, _ in valid_parents)}")
    return lines


def _import_business_rules(rec):
    """functional-design の rules.md（yaml source-of-truth ブロック）から BR ルールを取り込む。"""
    prov = rec.prov
    lines = []
    for path in rec.artifacts:
        if Path(path).name != "rules.md":
            continue
        content = prov.document_text(path)
        if not content:
            continue
        for block in _YAML_SOT_BLOCK.findall(content):
            try:
                parsed = yaml.safe_load(block)
            except yaml.YAMLError:
                continue
            rules = parsed.get("rules") if isinstance(parsed, dict) else parsed
            if not isinstance(rules, list):
                continue
            for rule in rules:
                if not isinstance(rule, dict) or not rule.get("id"):
                    continue
                br_id = str(rule["id"])
                body = str(rule.get("statement") or rule.get("description") or br_id).strip()
                raw_sources = rule.get("source") or []
                if isinstance(raw_sources, str):
                    raw_sources = [s.strip() for s in raw_sources.split(",") if s.strip()]
                parents = [(s, ROLE_PREMISE) for s in raw_sources if s in prov.nodes()]
                if br_id in prov.nodes():
                    existing = prov.nodes()[br_id]
                    if existing.status != STATUS_DISCARDED and existing.text != body:
                        prov.update_text(existing, body, op="import", actor="tool")
                        lines.append(f"業務ルールを更新しました: {br_id}")
                    continue
                created = prov.create_node(
                    kind=KIND_SPEC,
                    origin=ORGANIZED if parents else SUPPLEMENT,
                    text=body,
                    parents=parents,
                    op="import",
                    uid=br_id,
                    path=path,
                    anchor=br_id,
                    actor="tool",
                )
                lines.append(f"業務ルールを登録しました: {created.id}（{path}）")
    return lines


def _import_gate(rec, row):
    fields = row["fields"]
    if "User Input" not in fields or fields.get("Autonomous", "").lower() == "true":
        return []
    where = f"{row['file']}#{row['timestamp']}"
    if _gate_approved(rec.prov, where):
        return []
    return [f"報告: 未紐付けのゲート承認（ステージ {fields.get('Stage', '')}）: {where}"]


def _gate_approved(prov, where):
    return any(
        node.kind == KIND_ANSWER
        and node.origin == APPROVAL
        and node.status == STATUS_ACTIVE
        and node.verbatim_ref == where
        for node in prov.nodes().values()
    )


def _looks_like_filepath(value):
    return "/" in value or "\\" in value or "." in value.split("/")[-1] and not re.match(r"^(FR|NFR|AC|BR|ADR)-?\d", value)


def _normalized(timestamp):
    try:
        return history.parse_said_at(timestamp)
    except LedgerError:
        return None
