from sdd_ui import history, journal
from sdd_ui.config import find_document_entry, normalize_document_path, save_config
from sdd_ui.errors import LedgerError
from sdd_ui.marks import run_check
from sdd_ui.provenance import normalize_replaced_by
from sdd_ui.spec_parser import append_replacement_to_markdown
from sdd_ui.vocab import (
    APPROVAL,
    KIND_ANSWER,
    KIND_QUESTION,
    KIND_SPEC,
    OBSERVED,
    ORGANIZED,
    PREFIX_QA,
    PREFIX_SPEC,
    PRIMARY,
    ROLE_PREMISE,
    ROLE_TARGET,
    STATUS_ACTIVE,
    STATUS_DISCARDED,
    STATUS_PROPOSED,
    SUPPLEMENT,
)


def doc_add(prov, path):
    """管理対象の定義文書一覧に文書を登録する。"""
    path = normalize_document_path(path, prov.repo)
    config = prov.config()
    if any(entry.get("path") == path for entry in config["documents"]):
        raise LedgerError(f"文書はすでに登録されています: {path}")
    if not prov.inside_repo(path):
        raise LedgerError(f"文書がリポジトリの外を指しています: {path}")
    if not (prov.repo / path).is_file():
        raise LedgerError(f"文書ファイルが存在しません: {prov.repo / path}")
    config["documents"].append({"path": path})
    save_config(prov.store, config)
    return path


def baseline_set(prov, commit=None):
    """導入時点のベースラインコミットを設定に記録する。"""
    resolved = history.resolve_commit(prov.repo, commit or "HEAD")
    if resolved is None:
        raise LedgerError(f"コミットを解決できません: {commit or 'HEAD'}")
    config = prov.config()
    config["baseline_commit"] = resolved
    save_config(prov.store, config)
    journal.append(prov.store, "baseline", "", None, {"baseline_commit": resolved})
    return resolved


def ask(prov, text, premises=(), doc=None, uid=None):
    """AIの質問・提案ノード（kind=question, origin=補完, status=proposed）を登録する。"""
    path = _registered_path(prov, doc) if doc else ""
    parents = _dedupe([(pid, ROLE_PREMISE) for pid in premises])
    node = prov.create_node(
        kind=KIND_QUESTION,
        origin=SUPPLEMENT,
        text=text,
        parents=parents,
        op="ask",
        prefix=PREFIX_QA,
        uid=uid,
        path=path,
        actor="ai",
    )
    return node.id


def answer(
    prov,
    origin,
    text,
    to=(),
    premises=(),
    doc=None,
    verbatim_ref="",
    said_at=None,
    replaces=None,
    op="answer",
    ref=None,
    thread=None,
    uid=None,
    actor="human",
):
    """ユーザー回答・承認ノードを保存する。replaces 指定時は旧回答を破棄する。"""
    if origin not in (PRIMARY, APPROVAL):
        raise LedgerError(f"回答の出所は {PRIMARY} か {APPROVAL} を指定してください: {origin}")
    if origin == APPROVAL and not to and not said_at:
        raise LedgerError("承認には対象（--to）を1つ以上指定してください")
    old = _replaced_answer(prov, replaces, to, premises) if replaces else None
    stamp = history.parse_said_at(said_at) if said_at else ""
    parents = _dedupe([(pid, ROLE_TARGET) for pid in to] + [(pid, ROLE_PREMISE) for pid in premises])
    path = ""
    if doc:
        path = _registered_path(prov, doc)
    elif thread:
        path = normalize_document_path(thread, prov.repo)
    if old:
        _check_not_below(prov, old, parents)
    # 事前検証: 親の存在確認と、昇格対象（proposed）が破棄親・失効親を持たないことを先に検査する
    all_nodes = prov.nodes()
    for pid, _ in parents:
        prov.node(pid)
    proposed_targets = []
    chosen_targets = set(to)
    marked = {m["uid"] for m in run_check(prov).marks}
    for target_id in _unique(to):
        target = prov.node(target_id)
        if target.status == STATUS_PROPOSED:
            for link in target.parents:
                p = all_nodes.get(link.id)
                if p is None:
                    raise LedgerError(f"{target.id} の親 {link.id} が見つかりません")
                if p.status == STATUS_DISCARDED:
                    raise LedgerError(f"{target.id} の親 {link.id} は破棄済みのため承認できません（rebind または discard を使用してください）")
                if link.id in marked and link.id not in chosen_targets:
                    raise LedgerError(f"{target.id} の親 {link.id} が失効しています（先に親を再有効化してください）")
            proposed_targets.append(target)

    # 親→子順で昇格してから回答ノードを作成し、複数 --to 指定時の自己失効を防止する
    for target in _parents_first(proposed_targets):
        prov.approve_proposal(
            target,
            reason=f"回答（{origin}）により承認",
            ref=ref or verbatim_ref or None,
            actor=actor,
        )
    node = prov.create_node(
        kind=KIND_ANSWER,
        origin=origin,
        text=text,
        parents=parents,
        op=op,
        prefix=PREFIX_QA,
        uid=uid,
        status=STATUS_ACTIVE,
        path=path,
        verbatim_ref=verbatim_ref or "",
        baseline=bool(stamp),
        said_at=stamp,
        ref=ref or verbatim_ref or None,
        actor=actor,
    )
    if old:
        prov.discard(old, reason=text, ref=verbatim_ref or None, replaced_by=[node.id], actor=actor)
    return node.id


def register(prov, doc, origin, text, parents=(), uid=None, anchor="", baseline=False):
    """仕様・決定・観測ノード（kind=spec）を登録する。"""
    if origin not in (ORGANIZED, SUPPLEMENT, OBSERVED) and not (baseline and origin == ""):
        raise LedgerError(f"仕様の出所は {ORGANIZED} / {SUPPLEMENT} / {OBSERVED} のいずれかを指定してください: {origin}")
    if origin == ORGANIZED and not parents:
        raise LedgerError("整理ノードには親（--parent）を1つ以上指定してください")
    path = _registered_path(prov, doc) if doc else ""
    deduped = _dedupe([(pid, ROLE_PREMISE) for pid in parents])
    node = prov.create_node(
        kind=KIND_SPEC,
        origin=origin,
        text=text,
        parents=deduped,
        op="register",
        prefix=PREFIX_SPEC,
        uid=uid,
        path=path,
        anchor=anchor or (uid or ""),
        baseline=baseline,
        actor="ai",
    )
    if not node.anchor:
        node.anchor = node.id
        prov._write_node(node)
    return node.id


def approve(prov, uids, *, reason="", ref=None, actor="human"):
    """提案中（proposed）のノードをユーザー承認により有効（active）へ昇格する。"""
    uids = _unique(uids)
    if not uids:
        raise LedgerError("承認するノードIDを指定してください")
    nodes = [prov.node(uid) for uid in uids]
    chosen = set(uids)
    marked = {m["uid"] for m in run_check(prov).marks}
    for node in nodes:
        if node.status == STATUS_DISCARDED:
            raise LedgerError(f"{node.id} は破棄済みのため承認できません")
        if node.status != STATUS_PROPOSED:
            raise LedgerError(f"{node.id} は提案中ではありません（失効の再有効化は revalidate を使ってください）")
        for link in node.parents:
            parent = prov.nodes().get(link.id)
            if parent is None:
                raise LedgerError(f"{node.id} の親 {link.id} が見つかりません")
            if parent.status == STATUS_DISCARDED:
                raise LedgerError(f"{node.id} の親 {link.id} は破棄済みのため承認できません（rebind または discard を使用してください）")
            if link.id in marked and link.id not in chosen:
                raise LedgerError(f"{node.id} の親 {link.id} が失効しています（先に親を再有効化してください）")
    ordered = _parents_first(nodes)
    for node in ordered:
        prov.approve_proposal(node, reason=reason, ref=ref, actor=actor)
    return [node.id for node in ordered]


def revalidate(prov, uids, *, reason="", ref=None, actor="human"):
    """失効したノードを上位から順に再有効化する。"""
    uids = _unique(uids)
    if not uids:
        raise LedgerError("再有効化するノードIDを指定してください")
    nodes = [prov.node(uid) for uid in uids]
    chosen = set(uids)
    marked = {m["uid"] for m in run_check(prov).marks}
    for node in nodes:
        if node.status == STATUS_DISCARDED:
            raise LedgerError(f"{node.id} は破棄済みのため再有効化できません")
        if not node.parents:
            raise LedgerError(f"{node.id} は親を持たないため再有効化の対象外です")
        for link in node.parents:
            parent = prov.nodes().get(link.id)
            if parent is None:
                raise LedgerError(f"{node.id} の親 {link.id} が見つかりません")
            if parent.status == STATUS_DISCARDED:
                raise LedgerError(f"{node.id} の親 {link.id} は破棄済みです（新しい親へ rebind するか破棄してください）")
            if link.id in marked and link.id not in chosen:
                raise LedgerError(f"{node.id} の親 {link.id} も失効しています（親を先に、または同時に再有効化してください）")
    ordered = _parents_first(nodes)
    for node in ordered:
        prov.revalidate(node, reason=reason, ref=ref, actor=actor)
    return [node.id for node in ordered]


def rebind(prov, uid, new_parents, *, role=ROLE_PREMISE, reason="", ref=None, actor="human"):
    """ノードの親リンクを新しい有効ノードへ付け替えて再有効化する（循環・破棄親を禁止）。"""
    node = prov.node(uid)
    if node.status == STATUS_DISCARDED:
        raise LedgerError(f"{node.id} は破棄済みのため親を付け替えられません")
    parent_ids = _unique(new_parents)
    if not parent_ids:
        raise LedgerError("付け替え先の親ノードIDを1つ以上指定してください")
    desc = prov.descendants(node.id)
    marked = {m["uid"] for m in run_check(prov).marks}
    pairs = []
    for pid in parent_ids:
        if pid == node.id:
            raise LedgerError("自分自身を親には指定できません")
        if pid in desc:
            raise LedgerError(f"子孫ノード {pid} は親に指定できません（循環参照になります）")
        parent = prov.node(pid)
        if parent.status == STATUS_DISCARDED:
            raise LedgerError(f"破棄済みノード {pid} は親に指定できません")
        if pid in marked:
            raise LedgerError(f"失効中のノード {pid} は付け替え先にできません（先に親を再有効化してください）")
        existing_role = node.role_of(pid) or role
        pairs.append((pid, existing_role))
    prov.rebind(node, pairs, reason=reason, ref=ref, actor=actor)
    return node.id


def discard(prov, uids, *, reason="", ref=None, replaced_by=(), discarded_by=(), actor="human"):
    """ノードを破棄（discarded）にする。replaced_by は後継ID、discarded_by は破棄根拠ノードID（下流観測・Q&A等）を受け付ける。"""
    uids = _unique(uids)
    if not uids:
        raise LedgerError("破棄するノードIDを指定してください")
    nodes = [prov.node(uid) for uid in uids]
    for node in nodes:
        if node.status == STATUS_DISCARDED:
            raise LedgerError(f"{node.id} はすでに破棄済みです")
    repl_ids = normalize_replaced_by(replaced_by)
    if repl_ids:
        if len(nodes) != 1:
            raise LedgerError("--replaced-by は破棄するノードが1つのときのみ指定できます")
        desc = prov.descendants(nodes[0].id)
        for rid in repl_ids:
            target = prov.node(rid)
            if target.id == nodes[0].id:
                raise LedgerError("置き換え先に破棄ノード自身は指定できません")
            if target.status == STATUS_DISCARDED:
                raise LedgerError(f"置き換え先 {rid} は破棄済みのため指定できません")
            if target.id in desc:
                raise LedgerError(f"置き換え先 {rid} は {nodes[0].id} の子孫のため指定できません")
    dby_ids = normalize_replaced_by(discarded_by)
    for did in dby_ids:
        prov.node(did)
    for node in nodes:
        prov.discard(node, reason=reason, ref=ref, replaced_by=repl_ids, discarded_by=dby_ids, actor=actor)
    return [node.id for node in nodes]


def replace(prov, old_uid, new_items, *, reason="", ref=None, actor="human", write_markdown=True):
    """既存ノードを破棄しつつ後継ノード（1件=修正差し替え / 複数件=分割）を作成し、子要素を強制的に親破棄失効へ移す。"""
    old_node = prov.node(old_uid)
    if old_node.status == STATUS_DISCARDED:
        raise LedgerError(f"{old_node.id} はすでに破棄済みのため差し替えできません")
    if not isinstance(new_items, list) or not new_items:
        raise LedgerError("後継ノードの定義を1件以上指定してください")

    marked = {m["uid"] for m in run_check(prov).marks}
    desc = prov.descendants(old_node.id)
    default_parents = [
        link.id
        for link in old_node.parents
        if link.id in prov.nodes()
        and prov.nodes()[link.id].status != STATUS_DISCARDED
        and link.id not in marked
    ]

    prepared = []
    for spec in new_items:
        text = str(spec.get("text") or "").strip()
        if not text:
            raise LedgerError("後継ノードの本文が空です")
        parent_ids = _unique(spec.get("parents") or default_parents)
        for pid in parent_ids:
            if pid == old_node.id:
                raise LedgerError(f"旧ノード自身 {pid} は後継ノードの親にできません")
            parent = prov.node(pid)
            if parent.status == STATUS_DISCARDED:
                raise LedgerError(f"破棄済みノード {pid} は後継ノードの親にできません")
            if pid in marked:
                raise LedgerError(f"失効中のノード {pid} は後継ノードの親にできません（先に親を確定してください）")
        origin = spec.get("origin") or (old_node.origin if old_node.origin in (ORGANIZED, OBSERVED) else ORGANIZED)
        if origin == ORGANIZED and not parent_ids:
            origin = SUPPLEMENT
        prepared.append(
            {
                "uid": spec.get("uid") or None,
                "text": text,
                "parents": [(pid, ROLE_PREMISE) for pid in parent_ids],
                "parent_ids": parent_ids,
                "origin": origin,
                "path": spec.get("path") or old_node.path,
            }
        )

    from sdd_ui.aidlc import is_aidlc_managed_path

    aidlc_managed = bool(old_node.path and is_aidlc_managed_path(old_node.path))
    base_anchor = old_node.anchor or old_node.id.split("@", 1)[0]

    created_nodes = []
    new_status = STATUS_ACTIVE if actor == "human" else STATUS_PROPOSED
    for item in prepared:
        target_uid = item["uid"]
        if not target_uid and old_node.path and len(prepared) == 1:
            target_uid = prov.next_generation_uid(old_node.id)
        is_gen_uid = bool(target_uid and target_uid.startswith(f"{base_anchor}@"))
        target_anchor = (
            base_anchor
            if (old_node.path and len(prepared) == 1 and (not item["uid"] or is_gen_uid))
            else (target_uid or "")
        )
        node = prov.create_node(
            kind=KIND_SPEC,
            origin=item["origin"],
            text=item["text"],
            parents=item["parents"],
            op="replace",
            prefix=PREFIX_SPEC,
            uid=target_uid,
            status=new_status,
            path=item["path"],
            anchor=target_anchor,
            ref=ref,
            actor=actor,
        )
        if not node.anchor:
            node.anchor = node.id
            prov._write_node(node)
        created_nodes.append((node, item))

    new_uids = [node.id for node, _ in created_nodes]
    prov.discard(
        old_node,
        reason=reason or f"{', '.join(new_uids)} へ差し替え",
        ref=ref,
        replaced_by=new_uids,
        actor=actor,
    )

    # 完全非侵襲 Sidecar 原則（OWNER-16）: AI-DLC か汎用設計書かを問わず、
    # sdd-ui から元の Markdown 文書へ直接書き戻し・コメント挿入は行わない
    markdown_written = False
    markdown_skipped_reason = ""
    if write_markdown and old_node.path and prov.inside_repo(old_node.path):
        markdown_skipped_reason = "aidlc_managed" if aidlc_managed else "non_invasive_policy"

    result = {"discarded": old_node.id, "created": new_uids, "markdown_written": markdown_written}
    if markdown_skipped_reason:
        result["markdown_skipped_reason"] = markdown_skipped_reason
    return result


def _replaced_answer(prov, uid, to, premises):
    old = prov.node(uid)
    if old.kind != KIND_ANSWER:
        raise LedgerError(f"--replaces には回答・承認ノードを指定してください: {uid}")
    if old.status == STATUS_DISCARDED:
        raise LedgerError(f"{uid} はすでに破棄済みのため置き換えできません")
    if uid in {str(item) for item in (*to, *premises)}:
        raise LedgerError(f"--to / --premise に置き換え対象の {uid} は指定できません")
    return old


def _check_not_below(prov, old, parents):
    below = prov.descendants(old.id)
    bad = [pid for pid, _ in parents if pid in below]
    if bad:
        raise LedgerError(f"{old.id} の子孫 {'、'.join(bad)} は新しい回答の親にできません")


def _unique(uids):
    return list(dict.fromkeys(str(uid) for uid in uids))


def _parents_first(nodes):
    remaining = list(nodes)
    ordered = []
    while remaining:
        waiting = {node.id for node in remaining}
        ready = [
            node
            for node in remaining
            if not ({link.id for link in node.parents} & (waiting - {node.id}))
        ]
        step = ready[:1] or remaining[:1]
        ordered += step
        remaining = [node for node in remaining if node not in step]
    return ordered


def _registered_path(prov, doc):
    path = normalize_document_path(doc, prov.repo)
    find_document_entry(prov.config(), path)
    return path


def _dedupe(parents):
    seen = set()
    result = []
    for uid, role in parents:
        key = str(uid)
        if key not in seen:
            seen.add(key)
            result.append((key, role))
    return result
