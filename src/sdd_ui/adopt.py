import json
import re
from pathlib import PurePosixPath

from sdd_ui.vocab import (
    KIND_ANSWER,
    KIND_QUESTION,
    KIND_SPEC,
    STATUS_DISCARDED,
    STATUS_PROPOSED,
)

# 本文中に現れる既知仕様IDへの参照候補を抽出するパターン
_UNICODE_HYPHENS = str.maketrans("\u2010\u2011\u2012\u2013\u2014", "-----")
_ID_REF = re.compile(r"\b((?:FR|NFR|AC|BR|ADR|SC|REQ|US)-?\d+(?:\.\d+)*[a-z]?)\b")
_CROSS_QA_REF = re.compile(
    r"([A-Za-z0-9._/-]+-questions\.md)[`」』）\s]*(?:の|\s+|#)\s*([QR])-?(\d+)\b"
)
_SAME_STAGE_QA_REF = re.compile(r"(?<![A-Za-z0-9_-])([QR])-?(\d+)(?![A-Za-z0-9_.-])")
# Kiro / cc-sdd & GitHub Spec Kit の明示的トレーサビリティ参照
_KIRO_REQ_LIST = re.compile(r"(?:_Requirements:\s*([^_\n]+)_|\|\s*\**Requirements\**\s*\|\s*([^|\n]+)\|)", re.IGNORECASE)
_SPECKIT_US_TAG = re.compile(r"\[US(\d+)\]", re.IGNORECASE)
_SPECKIT_DEPENDS_ON = re.compile(r"depends\s+on\s+([^\n;.)]+)", re.IGNORECASE)
_SPECKIT_TASK_ID = re.compile(r"\b(T\d{2,4}[a-z]?)\b")
# 日本語・英数字の主要キーワード抽出（同一ステージ Q&A / 上流仕様照合用）
_TOKEN = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{2,}|[一-龥ァ-ヶー]{2,}")
_STOPWORDS = {
    "する", "した", "して", "こと", "もの", "ため", "場合", "以下", "以上",
    "必要", "対象", "既存", "新規", "設計", "仕様", "要件", "対応", "確認",
    "方針", "範囲", "内容", "構成", "実装", "変更", "追加", "削除", "利用",
    "決定", "選択", "選択肢", "前提", "理由", "扱い", "扱う", "行う", "持つ",
    "Other", "please", "specify",
}

_STAGE_RANKS = (
    ("intent-capture", 0),
    ("market-research", 0),
    ("feasibility", 0),
    ("scope-definition", 0),
    ("approval-handoff", 0),
    ("reverse-engineering", 0),
    ("practices-discovery", 0),
    ("requirements-analysis", 1),
    ("requirements", 1),
    ("user-stories", 1),
    ("domain-design", 2),
    ("application-design", 2),
    ("contract-design", 2),
    ("units-generation", 3),
    ("delivery-planning", 4),
    ("functional-design", 5),
    ("construction", 5),
    ("nfr-requirements", 5),
    ("nfr-design", 5),
    ("infrastructure-design", 5),
    ("verification", 6),
    ("operation", 6),
)


_SDD_FILE_RANKS = {
    "requirements.md": 1,
    "spec.md": 1,
    "research.md": 2,
    "data-model.md": 3,
    "design.md": 3,
    "plan.md": 3,
    "tasks.md": 4,
}


def _stage_rank(path):
    norm = str(path or "").replace("\\", "/")
    for key, rank in _STAGE_RANKS:
        if f"/{key}/" in norm or norm.startswith(f"{key}/"):
            return rank
    fname = PurePosixPath(norm).name.lower() if norm else ""
    if fname in _SDD_FILE_RANKS:
        return _SDD_FILE_RANKS[fname]
    return 3


def adopt_unparented(prov, *, scopes=(), dry_run=False):
    """途中導入で親が未設定の仕様ノード（proposed）および下流ステージの質問ノードに対し、
    ID階層・上流ステージ参照・同ステージQ&Aから親候補を推論し、確定はせず
    「親付け替え」提案（.sdd-ui/proposals/<UID>.json）として登録する。

    - 同ステージ・同文書内の単なる関連参照（例: ADR間の相互参照）は親にしない
    - 下流ステージの質問にも上流の要件・設計を親候補として提案し、多階層ツリーを復元する
    - ユーザーは `sdd-ui ui`（または `sdd-ui rebind`）で確認・承認して新規導入と同一状態へ収束する
    """
    nodes = prov.nodes()
    scope_list = [str(s).strip() for s in (scopes or ()) if str(s).strip()]

    # 1. 親未設定の proposed 仕様ノード（必須提案）
    # 2. 下流ステージ（rank >= 2）の親未設定 Q&A ノード（明示的な上流仕様 ID 言及がある場合のみ任意提案）
    targets = []
    for uid in sorted(nodes):
        n = nodes[uid]
        if n.status == STATUS_DISCARDED or n.parents or not _matches_scope(n, scope_list):
            continue
        if n.kind == KIND_SPEC and n.status == STATUS_PROPOSED:
            targets.append(n)
        elif n.kind in (KIND_QUESTION, KIND_ANSWER) and (_stage_rank(n.path) >= 2 or (n.anchor or "").startswith("CL-")):
            targets.append(n)

    # 上流ステージから順に推論する（Q&A → 仕様の順で循環を抑止）
    targets.sort(key=lambda n: (_stage_rank(n.path), 0 if n.kind in (KIND_QUESTION, KIND_ANSWER) else 1, n.id))

    planned_parents = {uid: {link.id for link in node.parents} for uid, node in nodes.items()}
    proposed = []
    unresolved = []

    for node in targets:
        if node.kind in (KIND_QUESTION, KIND_ANSWER):
            candidates, reasons = _infer_question_explicit_parents(prov, node, nodes, planned_parents)
        else:
            candidates, reasons = _infer_spec_parents(prov, node, nodes, planned_parents)

        if not candidates:
            if node.kind == KIND_SPEC:
                unresolved.append(
                    {
                        "uid": node.id,
                        "path": node.path,
                        "reason": "ID階層・上流参照・同ステージQ&Aから親候補を推論できませんでした（手動で親を指定するか破棄・補完承認してください）",
                    }
                )
            continue

        planned_parents[node.id] |= set(candidates)
        rationale = "【途中導入の親推論】" + " / ".join(reasons) + "。確認のうえ親リンクを確定してください。"
        if not dry_run:
            prov.save_proposal(
                node.id,
                "親付け替え",
                rationale,
                suggested_parents=candidates,
            )
        proposed.append(
            {
                "uid": node.id,
                "kind": node.kind,
                "path": node.path,
                "suggested_parents": candidates,
                "reasons": reasons,
                "rationale": rationale,
            }
        )

    return {
        "dry_run": dry_run,
        "total_targets": len(targets),
        "proposed_count": len(proposed),
        "unresolved_count": len(unresolved),
        "proposed": proposed,
        "unresolved": unresolved,
    }


def _infer_spec_parents(prov, node, nodes, planned_parents):
    body = prov.body_of(node)
    my_rank = _stage_rank(node.path)
    candidates = []
    reasons = []

    def _can_add(pid):
        if pid == node.id or pid in candidates:
            return False
        parent = nodes.get(pid)
        if parent is None or parent.status == STATUS_DISCARDED:
            return False
        return not _creates_cycle(node.id, pid, planned_parents)

    # 1. ID階層（例: FR-1.1 -> FR-1）。ただし親候補が同ステージか上流ステージの場合に限る
    # （下流の story-map 等の同名見出しへの逆流リンクを防ぐ）
    if "." in node.id:
        parent_id = node.id.rsplit(".", 1)[0]
        if _can_add(parent_id) and _stage_rank(nodes[parent_id].path) <= my_rank:
            candidates.append(parent_id)
            reasons.append(f"ID階層: {parent_id} の下位項目")
            return candidates, reasons

    # 1.5 明示的なクロスステージQ&A参照（例: `functional-design-questions.md` の Q-2 による手戻り反映）
    cross_qa = []
    for ref_file, q_prefix, q_num in _CROSS_QA_REF.findall(body):
        ref_tag = f"{q_prefix.upper()}{int(q_num)}"
        norm_ref = ref_file.lstrip("./")
        for ans in nodes.values():
            if ans.kind != KIND_ANSWER or ans.status == STATUS_DISCARDED or not ans.path:
                continue
            if ans.anchor == ref_tag and ans.path.endswith(norm_ref) and _can_add(ans.id):
                cross_qa.append(ans.id)
    if cross_qa:
        for qid in dict.fromkeys(cross_qa):
            candidates.append(qid)
        reasons.append(f"明示的Q&A参照（手戻り反映）: {', '.join(dict.fromkeys(cross_qa))}")

    # 2. 同ステージの確定済み回答（Q&A）との明示的照合のみを行う
    # （一般的な単語重複による機械照合はプロジェクト共通語で大量誤爆するため禁止）
    if node.path:
        stage_dir = str(PurePosixPath(node.path).parent)
        stage_answers = [
            n
            for n in nodes.values()
            if n.kind == KIND_ANSWER
            and n.status != STATUS_DISCARDED
            and n.path
            and str(PurePosixPath(n.path).parent) == stage_dir
        ]
        # 2a. 仕様本文中の明示的な同ステージ Q<n>/R<n> 参照（クロスステージ参照文字列は除外して照合）
        body_without_cross = _CROSS_QA_REF.sub("", body)
        explicit_tags = {f"{p.upper()}{int(num)}" for p, num in _SAME_STAGE_QA_REF.findall(body_without_cross)}
        explicit_qa = []
        for ans in stage_answers:
            if ans.anchor in explicit_tags and _can_add(ans.id):
                explicit_qa.append(ans.id)
        if explicit_qa:
            for qid in explicit_qa[:3]:
                candidates.append(qid)
            reasons.append(f"本文中の同ステージQ&A明示参照: {', '.join(explicit_qa[:3])}")
        else:
            # 2b. 同ステージ Q&A 本文に自ノードIDが直接登場する場合のみ紐づける
            direct_qa = []
            for ans in stage_answers:
                ans_text = _answer_and_question_text(prov, ans, nodes)
                if re.search(rf"\b{re.escape(node.id)}\b", ans_text) and _can_add(ans.id):
                    direct_qa.append(ans.id)
            if direct_qa:
                for qid in direct_qa[:2]:
                    candidates.append(qid)
                reasons.append(f"同ステージQ&Aで直接言及: {', '.join(direct_qa[:2])}")

    # 3. SDD（Kiro / GitHub Spec Kit）の明示的トレーサビリティ参照
    # 3a. Kiro `_Requirements: 1, 3, 7_` / `| Requirements | 1, 3, 7 |`
    kiro_req_hits = []
    for m_req in _KIRO_REQ_LIST.finditer(body):
        raw_list = m_req.group(1) or m_req.group(2) or ""
        for num in re.findall(r"\d+(?:\.\d+)*", raw_list):
            cand = f"REQ-{num}"
            if cand not in nodes and "." in num:
                cand = f"REQ-{num.split('.', 1)[0]}"
            if _can_add(cand) and _stage_rank(nodes[cand].path) < my_rank:
                candidates.append(cand)
                kiro_req_hits.append(cand)
    if kiro_req_hits:
        reasons.append(f"Kiro要件参照: {', '.join(dict.fromkeys(kiro_req_hits))}")

    # 3b. Spec Kit `[US1]` ストーリー参照および `depends on T007, T008` タスク依存
    us_hits = []
    for us_num in dict.fromkeys(_SPECKIT_US_TAG.findall(body)):
        cand = f"US-{int(us_num)}"
        if _can_add(cand) and _stage_rank(nodes[cand].path) < my_rank:
            candidates.append(cand)
            us_hits.append(cand)
    if us_hits:
        reasons.append(f"User Story参照: {', '.join(us_hits)}")

    dep_hits = []
    for dep_seg in _SPECKIT_DEPENDS_ON.findall(body):
        for tid in dict.fromkeys(_SPECKIT_TASK_ID.findall(dep_seg)):
            if _can_add(tid) and _stage_rank(nodes[tid].path) <= my_rank:
                candidates.append(tid)
                dep_hits.append(tid)
    if dep_hits:
        reasons.append(f"明示的タスク依存: {', '.join(dep_hits)}")

    # 4. 厳密に上流ステージ（rank < my_rank）の明示的な仕様ID参照のみを前提親として追加（同層の相互参照は除外）
    norm_body = body.translate(_UNICODE_HYPHENS)
    ref_hits = []
    for ref_id in dict.fromkeys(_ID_REF.findall(norm_body)):
        if not _can_add(ref_id):
            continue
        ref_node = nodes[ref_id]
        if ref_node.kind != KIND_SPEC:
            continue
        if _stage_rank(ref_node.path) >= my_rank:
            continue
        candidates.append(ref_id)
        ref_hits.append(ref_id)
        if len(ref_hits) >= 2:
            break
    if ref_hits:
        reasons.append(f"上流仕様参照: {', '.join(ref_hits)}")

    return candidates, reasons


def _infer_question_explicit_parents(prov, q_node, nodes, planned_parents):
    """下流ステージの Q&A ノードに対し、本文中に明示的な上流仕様 ID（FR-* / ADR-* 等）が
    登場する場合のみ親候補（任意提案）を返す。あいまいな語句照合による誤結合は行わない。"""
    my_rank = _stage_rank(q_node.path)
    q_text = prov.body_of(q_node)
    candidates = []
    ref_hits = []

    allow_same_rank = bool((q_node.anchor or "").startswith("CL-"))

    def _can_add(pid):
        if pid == q_node.id or pid in candidates:
            return False
        parent = nodes.get(pid)
        if parent is None or parent.status == STATUS_DISCARDED or parent.kind != KIND_SPEC:
            return False
        r_rank = _stage_rank(parent.path)
        if (r_rank > my_rank) if allow_same_rank else (r_rank >= my_rank):
            return False
        return not _creates_cycle(q_node.id, pid, planned_parents)

    for ref_id in dict.fromkeys(_ID_REF.findall(q_text.translate(_UNICODE_HYPHENS))):
        if _can_add(ref_id):
            candidates.append(ref_id)
            ref_hits.append(ref_id)
            if len(ref_hits) >= 2:
                break
    if ref_hits:
        return candidates, [f"本文中で上流仕様IDを明示参照: {', '.join(ref_hits)}"]
    return [], []


def _infer_question_parents(prov, q_node, nodes, planned_parents):
    """下流ステージの質問ノードに対し、論点の起点となった上流の仕様ノード（1〜2件）を推論する。"""
    my_rank = _stage_rank(q_node.path)
    q_text = prov.body_of(q_node)
    # 回答本文にも参照IDが出ている場合があるため補助テキストに含める
    for n in nodes.values():
        if n.kind == KIND_ANSWER and any(l.id == q_node.id for l in n.parents):
            q_text += "\n" + prov.body_of(n)

    candidates = []
    reasons = []

    allow_same_rank = bool((q_node.anchor or "").startswith("CL-"))

    def _can_add(pid):
        if pid == q_node.id or pid in candidates:
            return False
        parent = nodes.get(pid)
        if parent is None or parent.status == STATUS_DISCARDED or parent.kind != KIND_SPEC:
            return False
        r_rank = _stage_rank(parent.path)
        if (r_rank > my_rank) if allow_same_rank else (r_rank >= my_rank):
            return False
        return not _creates_cycle(q_node.id, pid, planned_parents)

    # 1. 質問・回答本文中の明示的な上流ID参照
    ref_hits = []
    for ref_id in dict.fromkeys(_ID_REF.findall(q_text.translate(_UNICODE_HYPHENS))):
        if _can_add(ref_id):
            candidates.append(ref_id)
            ref_hits.append(ref_id)
            if len(ref_hits) >= 2:
                break
    if ref_hits:
        reasons.append(f"論点起点の上流仕様参照: {', '.join(ref_hits)}")
        return candidates, reasons

    # 2. 上流仕様とのキーワード照合（最も関連度が高い 1 件）
    q_tokens = _extract_tokens(q_text)
    if len(q_tokens) < 2:
        return [], []
    scored = []
    for uid, n in nodes.items():
        if not _can_add(uid):
            continue
        overlap = q_tokens & _extract_tokens(prov.body_of(n))
        if len(overlap) >= 2:
            # より具体的な下流寄り上流（直前ステージ）を優先
            scored.append((len(overlap), _stage_rank(n.path), uid, sorted(overlap)[:3]))
    scored.sort(key=lambda item: (-item[0], -item[1], item[2]))
    if scored:
        _, _, top_uid, top_words = scored[0]
        candidates.append(top_uid)
        reasons.append(f"上流仕様照合（一致語: {', '.join(top_words)}）")

    return candidates, reasons


def _answer_and_question_text(prov, ans, nodes):
    parts = [prov.body_of(ans)]
    for link in ans.parents:
        q = nodes.get(link.id)
        if q is not None:
            parts.append(prov.body_of(q))
    return "\n".join(parts)


def _extract_tokens(text):
    return {t for t in _TOKEN.findall(text or "") if t not in _STOPWORDS and len(t) >= 2}


def _creates_cycle(child_id, candidate_parent_id, planned_parents):
    """candidate_parent_id から親方向へ辿って child_id に到達するなら循環。"""
    stack = [candidate_parent_id]
    visited = set()
    while stack:
        cur = stack.pop()
        if cur == child_id:
            return True
        if cur in visited:
            continue
        visited.add(cur)
        stack.extend(planned_parents.get(cur, ()))
    return False


def _matches_scope(node, scopes):
    if not scopes:
        return True
    for token in scopes:
        if node.path == token or (node.path and node.path.startswith(token.rstrip("/") + "/")):
            return True
        if node.id == token or node.id.startswith(token):
            return True
    return False


def format_adopt_text(result):
    lines = [
        f"途中導入の親推論結果: 対象 {result['total_targets']} 件 / 提案生成 {result['proposed_count']} 件 / 未解決 {result['unresolved_count']} 件"
        + ("（dry-run）" if result["dry_run"] else ""),
    ]
    for item in result["proposed"]:
        parents = ", ".join(item["suggested_parents"])
        lines.append(f"  提案: {item['uid']} ← [{parents}]（{' / '.join(item['reasons'])}）")
    for item in result["unresolved"]:
        lines.append(f"  未解決: {item['uid']}（{item['path'] or '文書未紐付け'}）: {item['reason']}")
    if result["proposed_count"] and not result["dry_run"]:
        lines.append("次の手順: `sdd-ui ui` を開き、推論された親リンクを確認・承認してください。")
    return "\n".join(lines)


def to_json(result):
    return json.dumps(result, ensure_ascii=False, indent=2)
