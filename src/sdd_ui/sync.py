from sdd_ui.config import find_document_entry, normalize_document_path
from sdd_ui.errors import LedgerError
from sdd_ui.spec_parser import parse_spec_items
from sdd_ui.vocab import (
    KIND_SPEC,
    ORGANIZED,
    ROLE_PREMISE,
    STATUS_DISCARDED,
    SUPPLEMENT,
)


def sync_documents(prov, paths=()):
    """宣言的仕様アイテムを Markdown 文書から読み取り、ノードを一括同期する。"""
    config = prov.config()
    if paths:
        targets = [normalize_document_path(path, prov.repo) for path in paths]
        for path in targets:
            find_document_entry(config, path)
    else:
        targets = [entry["path"] for entry in config["documents"]]

    texts = {}
    for path in targets:
        text = prov.document_text(path)
        if text is None:
            raise LedgerError(f"文書ファイルを読み込めません: {path}")
        texts[path] = text

    lines = []
    # 同一文書内の親参照も解決できるよう、2パスで同期する（未作成親が同ファイル後方にある場合も考慮）
    # 複数文書に同一 ID が現れた場合は、上流側の先頭定義を正本とし、別文書の参照による上書きを防ぐ
    pending_items = []
    seen_ids = set()
    for path, text in texts.items():
        for item in parse_spec_items(text):
            if item.status == STATUS_DISCARDED:
                continue
            if item.id in seen_ids:
                continue
            seen_ids.add(item.id)
            pending_items.append((path, item))

    # 既存ノードの本文更新、および新規ノードの登録（トポロジカル順に解決）
    remaining = list(pending_items)
    for _ in range(len(remaining) + 1):
        if not remaining:
            break
        progressed = False
        next_remaining = []
        nodes = prov.nodes()
        active_by_anchor = {
            (n.path, n.anchor): n
            for n in nodes.values()
            if n.kind == KIND_SPEC and n.status != STATUS_DISCARDED and n.anchor
        }
        for path, item in remaining:
            existing = active_by_anchor.get((path, item.id)) or nodes.get(item.id)
            if existing is not None:
                if (
                    existing.kind == KIND_SPEC
                    and existing.status != STATUS_DISCARDED
                    and (not existing.path or existing.path == path)
                    and existing.text != item.body
                    and not prov._is_stale_predecessor_text(existing, item.body)
                ):
                    prov.update_text(existing, item.body, op="sync", actor="tool")
                    lines.append(f"本文を更新しました: {existing.id}（{path}:{item.line}）")
                progressed = True
                continue
            missing_parents = [pid for pid in item.parents if pid not in nodes]
            if missing_parents:
                next_remaining.append((path, item))
                continue
            origin = item.origin or (ORGANIZED if item.parents else SUPPLEMENT)
            parent_pairs = [(pid, ROLE_PREMISE) for pid in item.parents]
            created = prov.create_node(
                kind=KIND_SPEC,
                origin=origin,
                text=item.body,
                parents=parent_pairs,
                op="sync",
                uid=item.id,
                path=path,
                anchor=item.id,
                actor="tool",
            )
            lines.append(f"仕様を登録しました: {created.id} [{created.origin}/{created.status}]（{path}:{item.line}）")
            progressed = True
        remaining = next_remaining
        if not progressed:
            break

    # 親が見つからなかった項目は、存在する親だけで補完(proposed)として登録するか警告を出す
    for path, item in remaining:
        nodes = prov.nodes()
        valid_parents = [(pid, ROLE_PREMISE) for pid in item.parents if pid in nodes]
        missing = [pid for pid in item.parents if pid not in nodes]
        created = prov.create_node(
            kind=KIND_SPEC,
            origin=SUPPLEMENT,
            text=item.body,
            parents=valid_parents,
            op="sync",
            uid=item.id,
            path=path,
            anchor=item.id,
            actor="tool",
        )
        lines.append(
            f"仕様を仮登録しました（親 {', '.join(missing)} が未登録）: {created.id}（{path}:{item.line}）"
        )

    return lines
