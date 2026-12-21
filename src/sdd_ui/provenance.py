import base64
import hashlib
import json
import re
import secrets
import string
import time
from collections import defaultdict
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

import yaml

from sdd_ui import journal
from sdd_ui.config import check_schema, load_config
from sdd_ui.errors import LedgerError
from sdd_ui.init_store import NODES_DIR, PROPOSALS_DIR
from sdd_ui.spec_parser import find_spec_item
from sdd_ui.vocab import (
    KIND_SPEC,
    OBSERVED,
    ORGANIZED,
    STATUS_ACTIVE,
    STATUS_DISCARDED,
    STATUS_PROPOSED,
    SUPPLEMENT,
)

_ALPHABET = string.ascii_lowercase + string.digits
_VALID_ID = re.compile(r"^[A-Za-z][A-Za-z0-9._@-]{0,63}$")


def normalize_replaced_by(value):
    """単一文字列またはリストの replaced_by を重複なし list[str] に正規化する。"""
    if not value:
        return []
    if isinstance(value, str):
        items = [part.strip() for part in value.split(",") if part.strip()]
    elif isinstance(value, (list, tuple)):
        items = [str(item).strip() for item in value if str(item).strip()]
    else:
        items = [str(value).strip()]
    return list(dict.fromkeys(items))


def new_uid(prefix):
    """衝突しにくいノードID（<PREFIX>-<8文字>）を生成する。"""
    seed = hashlib.sha256(f"{time.time_ns()}:{secrets.token_hex(16)}".encode()).digest()
    number = int.from_bytes(seed, "big")
    chars = []
    for _ in range(8):
        number, index = divmod(number, len(_ALPHABET))
        chars.append(_ALPHABET[index])
    chars[0] = string.ascii_lowercase[_ALPHABET.index(chars[0]) % 26]
    return f"{prefix}-{''.join(chars)}"


def validate_uid(uid):
    value = str(uid or "").strip()
    if not _VALID_ID.fullmatch(value):
        raise LedgerError(f"ノードIDの形式が不正です: {uid}")
    return value


def fingerprint_of(uid, body, status, parents):
    """ノードのフィンガープリント（SHA-256 / URL-safe Base64）を計算する。"""
    normalized_parents = sorted([p.id if isinstance(p, ParentLink) else p[0], p.hash if isinstance(p, ParentLink) else p[1]] for p in parents)
    payload = json.dumps([uid, str(body).strip(), status, normalized_parents], ensure_ascii=False)
    digest = hashlib.sha256(payload.encode("utf-8")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii")


@dataclass
class ParentLink:
    id: str
    role: str
    hash: str


@dataclass
class Node:
    id: str
    kind: str
    origin: str
    status: str
    text: str
    parents: list[ParentLink] = field(default_factory=list)
    path: str = ""
    anchor: str = ""
    verbatim_ref: str = ""
    recorded_at: str = ""
    said_at: str = ""
    replaced_by: list[str] = field(default_factory=list)
    discarded_by: list[str] = field(default_factory=list)
    baseline: bool = False

    def __post_init__(self):
        self.replaced_by = normalize_replaced_by(self.replaced_by)
        self.discarded_by = normalize_replaced_by(self.discarded_by)

    @property
    def uid(self):
        return self.id

    @property
    def parent_ids(self):
        return [link.id for link in self.parents]

    def role_of(self, parent_id):
        for link in self.parents:
            if link.id == parent_id:
                return link.role
        return ""

    def to_yaml_dict(self):
        data = {
            "id": self.id,
            "kind": self.kind,
            "origin": self.origin,
            "status": self.status,
            "location": {"path": self.path, "anchor": self.anchor},
            "parents": [{"id": p.id, "role": p.role, "hash": p.hash} for p in self.parents],
            "text": self.text,
            "recorded_at": self.recorded_at,
            "verbatim_ref": self.verbatim_ref,
            "replaced_by": self.replaced_by,
            "baseline": self.baseline,
        }
        if self.discarded_by:
            data["discarded_by"] = self.discarded_by
        if self.said_at:
            data["said_at"] = self.said_at
        return data

    @classmethod
    def from_yaml_dict(cls, data, fallback_id=""):
        location = data.get("location") or {}
        raw_parents = data.get("parents") or []
        parents = [
            ParentLink(
                id=str(item.get("id", "")),
                role=str(item.get("role", "")),
                hash=str(item.get("hash", "")),
            )
            for item in raw_parents
            if isinstance(item, dict) and item.get("id")
        ]
        return cls(
            id=str(data.get("id") or fallback_id),
            kind=str(data.get("kind") or KIND_SPEC),
            origin=str(data.get("origin") or ""),
            status=str(data.get("status") or STATUS_ACTIVE),
            text=str(data.get("text") or "").strip(),
            parents=parents,
            path=str(location.get("path") or ""),
            anchor=str(location.get("anchor") or ""),
            verbatim_ref=str(data.get("verbatim_ref") or ""),
            recorded_at=str(data.get("recorded_at") or ""),
            said_at=str(data.get("said_at") or ""),
            replaced_by=normalize_replaced_by(data.get("replaced_by")),
            discarded_by=normalize_replaced_by(data.get("discarded_by")),
            baseline=bool(data.get("baseline", False)),
        )


class Provenance:
    """Doorstop非依存の軽量YAMLノードストア。"""

    def __init__(self, store, repo):
        self.store = Path(store)
        self.repo = Path(repo)
        self._nodes = None
        self._documents = {}

    @property
    def nodes_dir(self):
        return self.store / NODES_DIR

    @property
    def proposals_dir(self):
        return self.store / PROPOSALS_DIR

    def config(self):
        return load_config(self.store)

    def nodes(self):
        if self._nodes is None:
            self._nodes = {}
            if self.nodes_dir.is_dir():
                for file in sorted(self.nodes_dir.glob("*.yml")):
                    if file.name.startswith("."):
                        continue
                    data = yaml.safe_load(file.read_text(encoding="utf-8")) or {}
                    if isinstance(data, dict):
                        node = Node.from_yaml_dict(data, fallback_id=file.stem)
                        self._nodes[node.id] = node
        return self._nodes

    def node(self, uid):
        try:
            return self.nodes()[str(uid)]
        except KeyError:
            raise LedgerError(f"ノードが見つかりません: {uid}") from None

    def inside_repo(self, path):
        try:
            return (self.repo / path).resolve().is_relative_to(self.repo.resolve())
        except (OSError, ValueError):
            return False

    def document_text(self, path):
        if path not in self._documents:
            file = self.repo / path
            readable = bool(path) and self.inside_repo(path) and file.is_file()
            self._documents[path] = file.read_text(encoding="utf-8") if readable else None
        return self._documents[path]

    def _is_stale_predecessor_text(self, node, doc_body):
        """完全非侵襲 Sidecar（OWNER-16）で replace された後継ノードに対し、元文書がまだ
        破棄済み前任ノードの旧本文のままであるかを判定する。"""
        if not node.anchor or not node.path or node.text == doc_body:
            return False
        for other in self.nodes().values():
            if (
                other.id != node.id
                and other.status == STATUS_DISCARDED
                and other.path == node.path
                and other.anchor == node.anchor
                and other.text == doc_body
            ):
                return True
        return False

    def body_of(self, node):
        """フィンガープリント計算に使う本文。
        - 破棄済みノードは履歴保全のため保存済みスナップショット（node.text）を返す
        - replace 後の後継ノードで元文書が旧前任本文のまま未更新なら node.text を優先する
        - それ以外で文書上にアンカーが見つかれば最新本文を使う
        """
        if node.status == STATUS_DISCARDED:
            return node.text
        if node.anchor and node.path:
            text = self.document_text(node.path)
            if text is not None:
                found = find_spec_item(text, node.anchor)
                if found:
                    if self._is_stale_predecessor_text(node, found.body):
                        return node.text
                    return found.body
        return node.text

    def fingerprint(self, node):
        return fingerprint_of(node.id, self.body_of(node), node.status, node.parents)

    def descendants(self, uid):
        children = defaultdict(set)
        for node in self.nodes().values():
            for link in node.parents:
                children[link.id].add(node.id)
        found, queue = set(), [uid]
        while queue:
            for child in children.get(queue.pop(), ()):
                if child not in found:
                    found.add(child)
                    queue.append(child)
        return found

    def ancestors(self, uid):
        nodes = self.nodes()
        found, queue = set(), [uid]
        while queue:
            current = queue.pop()
            node = nodes.get(current)
            if not node:
                continue
            for link in node.parents:
                if link.id not in found and link.id in nodes:
                    found.add(link.id)
                    queue.append(link.id)
        return found

    def _write_node(self, node):
        self.nodes_dir.mkdir(parents=True, exist_ok=True)
        file = self.nodes_dir / f"{node.id}.yml"
        rendered = yaml.safe_dump(
            node.to_yaml_dict(),
            allow_unicode=True,
            sort_keys=False,
            default_flow_style=False,
        )
        file.write_text(rendered, encoding="utf-8")
        self.nodes()[node.id] = node

    def next_generation_uid(self, current_uid):
        """AI-DLC 文書側の永続ID（anchor）を変えずに、sdd-ui 内部の次世代ノードID（例: FR-1.2@2）を採番する。"""
        base = str(current_uid).split("@", 1)[0]
        existing = self.nodes()
        gen = 2
        while f"{base}@{gen}" in existing:
            gen += 1
        return f"{base}@{gen}"

    def _allocate_uid(self, prefix, explicit_id=None):
        if explicit_id:
            uid = validate_uid(explicit_id)
            if uid in self.nodes() or (self.nodes_dir / f"{uid}.yml").exists():
                raise LedgerError(f"ノードIDがすでに存在します: {uid}")
            return uid
        for _ in range(100):
            uid = new_uid(prefix)
            if uid not in self.nodes() and not (self.nodes_dir / f"{uid}.yml").exists():
                return uid
        raise LedgerError("一意なノードIDを採番できませんでした")

    def create_node(
        self,
        *,
        kind,
        origin,
        text,
        parents=(),
        op="register",
        prefix=None,
        uid=None,
        status=None,
        path="",
        anchor="",
        verbatim_ref="",
        baseline=False,
        said_at="",
        ref=None,
        actor="ai",
    ):
        parent_nodes = [(self.node(pid), role) for pid, role in parents]
        links = [
            ParentLink(id=parent.id, role=role, hash=self.fingerprint(parent))
            for parent, role in parent_nodes
        ]
        if status is None:
            if origin == SUPPLEMENT or (kind == KIND_SPEC and not links and not baseline and origin != OBSERVED):
                status = STATUS_PROPOSED
            else:
                status = STATUS_ACTIVE
        node_id = self._allocate_uid(prefix or ("SPEC" if kind == KIND_SPEC else "QA"), explicit_id=uid)
        node = Node(
            id=node_id,
            kind=kind,
            origin=origin,
            status=status,
            text=str(text).strip(),
            parents=links,
            path=path,
            anchor=anchor,
            verbatim_ref=verbatim_ref,
            recorded_at=journal.recorded_at(),
            said_at=said_at or "",
            baseline=baseline,
        )
        self._write_node(node)
        journal.append(
            self.store,
            op,
            node.id,
            None,
            self._snapshot(node),
            parents=self._parent_entries(parent_nodes, links),
            ref=ref or verbatim_ref or None,
            actor=actor,
        )
        return node

    def update_text(self, node, text, op="sync", actor="tool"):
        before = self._snapshot(node)
        node.text = str(text).strip()
        self._write_node(node)
        journal.append(self.store, op, node.id, before, self._snapshot(node), actor=actor)

    def approve_proposal(self, node, *, reason="", ref=None, actor="human"):
        """提案中（proposed）のノードをユーザー承認により有効（active）へ昇格する。"""
        before = self._snapshot(node)
        parent_nodes = [(self.node(link.id), link.role) for link in node.parents]
        node.parents = [
            ParentLink(id=parent.id, role=role, hash=self.fingerprint(parent))
            for parent, role in parent_nodes
        ]
        node.status = STATUS_ACTIVE
        self._write_node(node)
        self.clear_proposal(node.id)
        journal.append(
            self.store,
            "approve",
            node.id,
            before,
            self._snapshot(node),
            parents=self._parent_entries(parent_nodes, node.parents),
            reason=reason or None,
            ref=ref,
            actor=actor,
        )

    def revalidate(self, node, *, reason="", ref=None, actor="human"):
        """失効ノードの親リンクハッシュを最新に更新し、再有効化する。"""
        before = self._snapshot(node)
        parent_nodes = [(self.node(link.id), link.role) for link in node.parents]
        node.parents = [
            ParentLink(id=parent.id, role=role, hash=self.fingerprint(parent))
            for parent, role in parent_nodes
        ]
        node.text = self.body_of(node)
        if node.status == STATUS_PROPOSED:
            node.status = STATUS_ACTIVE
            if node.kind == KIND_SPEC and node.origin == SUPPLEMENT and node.parents:
                node.origin = ORGANIZED
        self._write_node(node)
        self.clear_proposal(node.id)
        journal.append(
            self.store,
            "revalidate",
            node.id,
            before,
            self._snapshot(node),
            parents=self._parent_entries(parent_nodes, node.parents),
            reason=reason or None,
            ref=ref,
            actor=actor,
        )

    def rebind(self, node, new_parents, *, reason="", ref=None, actor="human"):
        """親リンクを新しい有効ノード群へ付け替えて再有効化する。"""
        before = self._snapshot(node)
        parent_nodes = [(self.node(pid), role) for pid, role in new_parents]
        node.parents = [
            ParentLink(id=parent.id, role=role, hash=self.fingerprint(parent))
            for parent, role in parent_nodes
        ]
        node.text = self.body_of(node)
        if node.status == STATUS_PROPOSED:
            node.status = STATUS_ACTIVE
            if node.kind == KIND_SPEC and node.origin == SUPPLEMENT and node.parents:
                node.origin = ORGANIZED
        self._write_node(node)
        self.clear_proposal(node.id)
        journal.append(
            self.store,
            "rebind",
            node.id,
            before,
            self._snapshot(node),
            parents=self._parent_entries(parent_nodes, node.parents),
            reason=reason or None,
            ref=ref,
            actor=actor,
        )

    def discard(self, node, *, reason="", ref=None, replaced_by=(), discarded_by=(), actor="human"):
        """ノードを破棄（discarded）にする。ファイルと履歴は残す。"""
        before = self._snapshot(node)
        node.status = STATUS_DISCARDED
        repl = normalize_replaced_by(replaced_by)
        if repl:
            node.replaced_by = repl
        dby = normalize_replaced_by(discarded_by)
        if dby:
            node.discarded_by = dby
        self._write_node(node)
        self.clear_proposal(node.id)
        journal.append(
            self.store,
            "discard",
            node.id,
            before,
            self._snapshot(node),
            reason=reason or None,
            ref=ref,
            actor=actor,
        )

    def load_proposals(self):
        """AIが保存した復旧提案（.sdd-ui/proposals/*.json）を読み込む。ノード単位ファイルと従来の proposals.json の両方に対応。"""
        merged = {}
        if self.proposals_dir.is_dir():
            for file in sorted(self.proposals_dir.glob("*.json")):
                try:
                    data = json.loads(file.read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    continue
                if not isinstance(data, dict):
                    continue
                # 単一ノード形式（{"uid": "...", "action": "...", "text": "..."}）とマップ形式の両方を受理
                if "action" in data and "text" in data:
                    uid = str(data.get("uid") or file.stem)
                    merged[uid] = {k: v for k, v in data.items() if k != "uid"}
                else:
                    merged.update(data)
        return merged

    def save_proposal(self, uid, action, text, suggested_parents=(), suggested_text="", suggested_uid=""):
        """UI表示用のAI復旧提案をノード単位の JSON（.sdd-ui/proposals/<UID>.json）に保存し、ブランチ競合を抑える。"""
        self.node(uid)
        self.proposals_dir.mkdir(parents=True, exist_ok=True)
        entry = {"uid": uid, "action": action, "text": text}
        if suggested_parents:
            entry["suggested_parents"] = list(suggested_parents)
        if suggested_text:
            entry["suggested_text"] = suggested_text
        if suggested_uid:
            entry["suggested_uid"] = suggested_uid
        path = self.proposals_dir / f"{uid}.json"
        path.write_text(json.dumps(entry, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        return {k: v for k, v in entry.items() if k != "uid"}

    def clear_proposal(self, uid):
        """解決・却下されたノードの AI 提案ファイル（.sdd-ui/proposals/<UID>.json）を削除する。"""
        path = self.proposals_dir / f"{uid}.json"
        if path.is_file():
            path.unlink()
            return True
        return False

    def _parent_entries(self, parent_nodes, links):
        hashes = {link.id: link.hash for link in links}
        return [
            {"uid": parent.id, "role": role, "text": self.body_of(parent), "fingerprint": hashes[parent.id]}
            for parent, role in parent_nodes
        ]

    @staticmethod
    def _snapshot(node):
        return {
            "text": node.text,
            "status": node.status,
            "parents": [{"id": p.id, "role": p.role, "hash": p.hash} for p in node.parents],
            **({"replaced_by": node.replaced_by} if node.replaced_by else {}),
            **({"discarded_by": node.discarded_by} if node.discarded_by else {}),
        }


@contextmanager
def open_provenance(store, repo=None):
    store = Path(store).resolve()
    check_schema(store)
    repo = Path(repo).resolve() if repo else store.parent
    yield Provenance(store, repo)
