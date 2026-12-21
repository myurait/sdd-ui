import json
from collections import defaultdict
from dataclasses import dataclass

from sdd_ui import journal, reports
from sdd_ui.vocab import (
    CAUSE_DISCARDED,
    CAUSE_LABELS,
    CAUSE_REVALIDATED,
    CAUSE_REVISED,
    STATUS_DISCARDED,
    STATUS_PROPOSED,
)


@dataclass
class CheckResult:
    marks: list
    reports: list

    @property
    def gate_blocked(self):
        """未処理の失効または未承認提案が存在するか（ゲート遮断条件）。"""
        has_proposed = any(r["kind"] == reports.REPORT_PROPOSED for r in self.reports)
        return bool(self.marks or has_proposed)

    def as_dict(self):
        return {
            "gate_blocked": self.gate_blocked,
            "marks": self.marks,
            "reports": self.reports,
        }

    def to_json(self):
        return json.dumps(self.as_dict(), ensure_ascii=False, indent=2)

    def format_text(self):
        if not self.marks and not self.reports:
            return "失効ノードも警告もありません。すべての仕様は整合しています。"
        lines = []
        for mark in self.marks:
            lines.append(f"失効: {mark['uid']} [{mark['origin'] or '導入前'}]")
            for reason in mark["reasons"]:
                lines.extend(f"  {line}" for line in reason_lines(reason))
        for report in self.reports:
            subject = f"{report['uid']} " if report["uid"] else ""
            lines.append(f"報告（{report['kind']}）: {subject}{report['detail']}")
        return "\n".join(lines)


def _matches_scope(node, scopes):
    if not scopes:
        return True
    for raw in scopes:
        token = str(raw).strip()
        if not token:
            continue
        if node.path == token or (node.path and node.path.startswith(token.rstrip("/") + "/")):
            return True
        if node.id == token or node.id.startswith(token):
            return True
    return False


def run_check(prov, *, scopes=()):
    """失効ノードの動的算出と整合性検査を実行する。scopes 指定時は対象文書・IDプレフィックス内のみでゲート判定する。"""
    nodes = prov.nodes()
    fingerprints = {}

    def current(uid):
        if uid not in fingerprints:
            fingerprints[uid] = prov.fingerprint(nodes[uid])
        return fingerprints[uid]

    recorded = index_recorded(journal.read_all(prov.store))
    # 破棄済み以外のすべてのノードが失効計算の対象（parents_approved による除外なし）
    live = {uid for uid, node in nodes.items() if node.status != STATUS_DISCARDED}

    revised = {}
    for uid in live:
        node = nodes[uid]
        reasons = []
        for link in node.parents:
            parent_uid = link.id
            stored = link.hash
            if parent_uid not in nodes:
                continue
            if not stored or stored == current(parent_uid):
                continue
            parent = nodes[parent_uid]
            entry = recorded_entry(recorded, uid, parent_uid, stored)
            recorded_text = entry.get("text") if entry else None
            current_text = prov.body_of(parent)
            if parent.status == STATUS_DISCARDED:
                cause = CAUSE_DISCARDED
            elif recorded_text is not None and recorded_text != current_text:
                cause = CAUSE_REVISED
            else:
                cause = CAUSE_REVALIDATED
            reason_entry = {
                "parent": parent_uid,
                "role": link.role,
                "cause": cause,
                "cause_label": CAUSE_LABELS.get(cause, cause),
                "recorded_text": recorded_text,
                "current_text": current_text,
            }
            if cause == CAUSE_DISCARDED and parent.replaced_by:
                reason_entry["replaced_by"] = list(parent.replaced_by)
                reason_entry["replacement_texts"] = {
                    rid: prov.body_of(nodes[rid]) for rid in parent.replaced_by if rid in nodes
                }
            reasons.append(reason_entry)
        if reasons:
            revised[uid] = sorted(reasons, key=lambda r: r["parent"])

    above = {
        uid: sorted(link.id for link in nodes[uid].parents if link.id in live)
        for uid in live
    }
    inherited = {uid: set() for uid in live}
    changed = True
    while changed:
        changed = False
        for uid in live:
            gained = set()
            for up in above[uid]:
                gained |= inherited[up]
                if up in revised:
                    gained.add(up)
            gained.discard(uid)
            if not gained <= inherited[uid]:
                inherited[uid] |= gained
                changed = True

    scope_list = [s for s in (scopes or ()) if str(s).strip()]
    marks = []
    for uid in sorted(live):
        if uid not in revised and not inherited[uid]:
            continue
        if scope_list and not _matches_scope(nodes[uid], scope_list):
            continue
        marks.append(
            {
                "uid": uid,
                "origin": nodes[uid].origin,
                "status": nodes[uid].status,
                "direct": uid in revised,
                "reasons": revised.get(uid, []),
            }
        )
    all_reports = reports.collect(prov)
    if scope_list:
        def _report_in_scope(rep):
            if rep.get("uid"):
                return rep["uid"] in nodes and _matches_scope(nodes[rep["uid"]], scope_list)
            if rep.get("path"):
                rpath = str(rep["path"])
                return any(
                    rpath == str(s).strip() or rpath.startswith(str(s).strip().rstrip("/") + "/")
                    for s in scope_list
                )
            return True

        all_reports = [rep for rep in all_reports if _report_in_scope(rep)]
    return CheckResult(marks, all_reports)


def effective_status(node, invalidated_uids):
    """4状態（proposed / active / invalidated / discarded）を返す。"""
    if node.status == STATUS_DISCARDED:
        return STATUS_DISCARDED
    if node.id in invalidated_uids:
        return "invalidated"
    if node.status == STATUS_PROPOSED:
        return STATUS_PROPOSED
    return node.status


def index_recorded(rows):
    """(子UID, 親UID) ごとに経緯ログの親記録を収集する。"""
    index = defaultdict(list)
    for row in rows:
        for parent in row.get("parents") or []:
            index[(row["uid"], parent["uid"])].append(parent)
    return index


def recorded_entry(index, uid, parent_uid, stored):
    entries = index.get((uid, parent_uid), [])
    for entry in reversed(entries):
        if entry.get("fingerprint") == stored:
            return entry
    return entries[-1] if entries else None


def reason_lines(reason):
    label = reason.get("cause_label") or CAUSE_LABELS.get(reason["cause"], reason["cause"])
    return [
        f"変更された親: {reason['parent']}（{reason['role']}）原因: {label}",
        f"  記録時点: {one_line(reason['recorded_text'])}",
        f"  現在: {one_line(reason['current_text'])}",
    ]


def one_line(text):
    if text is None:
        return "（履歴に記録がありません）"
    flat = " ".join(str(text).split())
    return flat if len(flat) <= 80 else flat[:80] + "…"
