import json
from collections import defaultdict

from sdd_ui import journal
from sdd_ui.marks import effective_status, index_recorded, one_line, reason_lines, recorded_entry, run_check
from sdd_ui.vocab import STATUS_ACTIVE, STATUS_DISCARDED, STATUS_LABELS, STATUS_PROPOSED

TREE_TEXT_LIMIT = 56


def to_json(data):
    return json.dumps(data, ensure_ascii=False, indent=2)


def _marks_by_uid(prov):
    return {mark["uid"]: mark for mark in run_check(prov).marks}


def _children_map(nodes):
    children = defaultdict(set)
    for node in nodes.values():
        for link in node.parents:
            children[link.id].add(node.id)
    return children


def tree(prov, uid, up=False):
    """選択したノードから下流（up=Trueなら上流）の因果ツリーを構築する。"""
    nodes = prov.nodes()
    prov.node(uid)
    marks = _marks_by_uid(prov)
    invalidated = set(marks)
    children = _children_map(nodes)

    def neighbours(current):
        if up:
            return sorted({link.id for link in nodes[current].parents if link.id in nodes})
        return sorted(children.get(current, ()))

    def build(current, branch):
        node = nodes[current]
        eff = effective_status(node, invalidated)
        entry = {
            "uid": current,
            "kind": node.kind,
            "origin": node.origin,
            "status": node.status,
            "effective_status": eff,
            "text": prov.body_of(node),
            "mark": marks.get(current),
            "repeated": current in branch,
            "children": [],
        }
        if not entry["repeated"]:
            entry["children"] = [build(child, branch | {current}) for child in neighbours(current)]
        return entry

    return {"direction": "up" if up else "down", "root": build(uid, frozenset())}


def _tree_line(entry):
    label = entry["origin"] or "導入前"
    eff = entry["effective_status"]
    text = " ".join(str(entry["text"]).split())
    if len(text) > TREE_TEXT_LIMIT:
        text = text[:TREE_TEXT_LIMIT] + "…"
    badge = ""
    if eff == "invalidated":
        badge = "   ⚠ 失効"
    elif eff == STATUS_PROPOSED:
        badge = "   ● 提案中"
    elif eff == STATUS_DISCARDED:
        badge = "   × 破棄"
    repeated = "   （既出）" if entry["repeated"] else ""
    return f"{entry['uid']} [{label}] {text}{badge}{repeated}"


def format_tree(data):
    lines = [_tree_line(data["root"])]

    def walk(entry, indent):
        for index, child in enumerate(entry["children"]):
            last = index == len(entry["children"]) - 1
            lines.append(f"{indent}{'└─ ' if last else '├─ '}{_tree_line(child)}")
            walk(child, indent + ("   " if last else "│  "))

    walk(data["root"], "")
    return "\n".join(lines)


def show(prov, uid):
    """ノードの詳細情報（親差分・子ノード・履歴）を返す。"""
    nodes = prov.nodes()
    node = prov.node(uid)
    marks = _marks_by_uid(prov)
    rows = journal.read_all(prov.store)
    recorded = index_recorded(rows)
    children = _children_map(nodes)
    eff = effective_status(node, set(marks))

    parents = []
    for link in node.parents:
        entry = recorded_entry(recorded, uid, link.id, link.hash)
        parent = nodes.get(link.id)
        parents.append(
            {
                "uid": link.id,
                "role": link.role,
                "origin": parent.origin if parent is not None else "",
                "status": effective_status(parent, set(marks)) if parent is not None else "missing",
                "recorded_text": entry.get("text") if entry else None,
                "current_text": prov.body_of(parent) if parent is not None else None,
            }
        )

    data = {
        "uid": uid,
        "kind": node.kind,
        "origin": node.origin,
        "status": node.status,
        "effective_status": eff,
        "location": {"path": node.path, "anchor": node.anchor},
        "verbatim_ref": node.verbatim_ref,
        "recorded_at": node.recorded_at,
        "text": prov.body_of(node),
        "parents": parents,
        "mark": marks.get(uid),
        "children": sorted(children.get(uid, ())),
        "journal": [
            {"ts": row["ts"], "op": row["op"], "actor": row.get("actor", ""), "reason": row.get("reason", "")}
            for row in rows
            if row["uid"] == uid
        ],
    }
    if node.said_at:
        data["said_at"] = node.said_at
    if node.replaced_by:
        data["replaced_by"] = node.replaced_by
    return data


def format_show(data):
    origin = data["origin"] or "導入前"
    eff_label = STATUS_LABELS.get(data["effective_status"], data["effective_status"])
    location = data["location"]["path"] or "なし"
    if data["location"]["anchor"]:
        location += f" #{data['location']['anchor']}"
    lines = [
        data["uid"],
        f"  種別: {data['kind']} / 出所: {origin}",
        f"  状態: {eff_label}（保存状態: {data['status']}）",
        f"  場所: {location}",
        f"  参照元: {data['verbatim_ref'] or 'なし'}",
        f"  記録時刻: {data['recorded_at']}",
    ]
    if data.get("said_at"):
        lines.append(f"  発言時刻: {data['said_at']}")
    if data.get("replaced_by"):
        repl = ", ".join(data["replaced_by"]) if isinstance(data["replaced_by"], list) else str(data["replaced_by"])
        lines.append(f"  後継ノード: {repl}")
    lines.append(f"  本文: {data['text']}")
    if data["parents"]:
        lines.append("  親:")
        for parent in data["parents"]:
            lines.append(f"    {parent['uid']}（{parent['role']}）")
            lines.append(f"      記録時点: {one_line(parent['recorded_text'])}")
            lines.append(f"      現在: {one_line(parent['current_text'])}")
    else:
        lines.append("  親: なし")
    mark = data["mark"]
    if mark:
        lines.append("  失効: あり")
        for reason in mark["reasons"]:
            lines.extend(f"    {line}" for line in reason_lines(reason))
    else:
        lines.append("  失効: なし")
    lines.append(f"  子: {', '.join(data['children']) if data['children'] else 'なし'}")
    lines.append("  履歴:")
    for row in data["journal"]:
        suffix = f" ({row['reason']})" if row.get("reason") else ""
        lines.append(f"    {row['ts']} {row['op']}{suffix}")
    return "\n".join(lines)


def documents(prov):
    """文書ごとの4状態（有効・失効・提案中・破棄）のノード集計を返す。"""
    marks = set(_marks_by_uid(prov))
    nodes = prov.nodes()
    result = []
    for entry in prov.config()["documents"]:
        path = entry["path"]
        own = [node for node in nodes.values() if node.path == path]
        counts = {STATUS_ACTIVE: 0, "invalidated": 0, STATUS_PROPOSED: 0, STATUS_DISCARDED: 0}
        for node in own:
            eff = effective_status(node, marks)
            counts[eff] = counts.get(eff, 0) + 1
        result.append(
            {
                "path": path,
                "total": len(own),
                "active": counts[STATUS_ACTIVE],
                "invalidated": counts["invalidated"],
                "proposed": counts[STATUS_PROPOSED],
                "discarded": counts[STATUS_DISCARDED],
            }
        )
    return {"documents": result}


def format_documents(data):
    lines = []
    for entry in data["documents"]:
        lines.append(f"文書 {entry['path']}（計 {entry['total']}件）")
        lines.append(
            f"  有効: {entry['active']} / 失効: {entry['invalidated']} / 提案中: {entry['proposed']} / 破棄: {entry['discarded']}"
        )
    return "\n".join(lines) if lines else "管理対象の文書がありません。"
