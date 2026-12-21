import re
from dataclasses import dataclass

from sdd_ui.vocab import OBSERVED, ORGANIZED, SUPPLEMENT

# 宣言的仕様アイテムの記法:
# 1. 見出しスタイル:
#    ### [SPEC-auth-01] タイトル
#    <!-- ledger: origin=整理 parents=REQ-01,Q1 -->
#    本文...
#
#    または AI-DLC 永続ID見出し:
#    ### FR-1: 失効した仕様はゲート検査でブロックする
#    本文...
#
# 2. 箇条書きスタイル:
#    - [SPEC-02] 失効状態は検査時に親ハッシュの比較から動的に算出する
#    - **FR-1.1**: 執筆時の検査は非ブロッキング通知にとどめる

_FENCE = re.compile(r"^\s*(`{3,}|~{3,})")
_HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
_BRACKET_ID = re.compile(r"^\[([A-Za-z][A-Za-z0-9._-]{1,63})\](?!\()\s*(.*)$")
_AIDLC_ID = re.compile(r"^(?:\*\*)?((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)(?:\*\*)?[:\s—–-]+(.*)$")
# 箇条書きでは「- FR-1.1 の補足: ...」のような文中参照を誤認しないよう、
# ID直後に区切り記号（: / ： / — / –）または太字（**ID**）がある場合のみ仕様定義とみなす
_AIDLC_BULLET_ID = re.compile(
    r"^(?:\*\*((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)\*\*[:：\s—–-]+|((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)[:：—–-]\s*)(.*)$"
)
_AIDLC_EXACT_ID = re.compile(r"^((?:FR|NFR|AC|BR|ADR|SC|US)-?\d+(?:\.\d+)*[a-z]?)$")
# Kiro / cc-sdd & GitHub Spec Kit 標準記法
_KIRO_REQ_HEADING = re.compile(r"^Requirement\s+(\d+(?:\.\d+)*)(?:\s*[:：—–-]\s*(.*))?$", re.IGNORECASE)
_SPECKIT_US_HEADING = re.compile(r"^User\s+Story\s+(\d+)(?:\s*[-—–:：]\s*(.*))?$", re.IGNORECASE)
_SPECKIT_DECISION_HEADING = re.compile(r"^Decision\s*[:：—–-]\s*(.+)$", re.IGNORECASE)
_NUMBERED_HEADING = re.compile(r"^(\d+)\.\s+(.*)$")
_SPECKIT_TASK_BULLET = re.compile(r"^\s*[-*+]\s+\[[ xX]\]\s+(T\d{2,4}[a-z]?)\b\s*(.*)$")
_KIRO_TASK_BULLET = re.compile(r"^\s*[-*+]\s+\[[ xX]\]\s+(\d+\.\d+)\s+(.*)$")
_KIRO_COMP_REQ_ROW = re.compile(r"^\|\s*\**Requirements\**\s*\|", re.IGNORECASE)
_ENTITY_FIELD_HINT = re.compile(
    r"^(?:[-*+]\s+\*\*(?:Description|Key\s+fields|Fields|Attributes)\*\*|\|\s*\**Field\**\s*\|)",
    re.IGNORECASE,
)
_TABLE_SEP = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$")
_TABLE_ID_HEADER = re.compile(
    r"^(?:(?:req|rule|spec|adr|br|fr|nfr|ac)[ _-]*)?id$|^番号$|^識別子$",
    re.IGNORECASE,
)
_BULLET = re.compile(r"^\s*(?:[-*+]|\d{1,9}[.)])\s+(.*)$")
_LEDGER_COMMENT = re.compile(r"<!--\s*ledger:\s*(.*?)\s*-->")


@dataclass(frozen=True)
class SpecItem:
    id: str
    title: str
    body: str
    origin: str | None
    parents: tuple[str, ...]
    line: int  # 1-indexed
    end_line: int = 0  # 1-indexed inclusive
    status: str = ""
    heading_level: int = 0  # 0 for bullet, 1..6 for heading


def parse_spec_items(text):
    """Markdown 文書から宣言的な仕様・決定アイテムだけを抽出する。一般の説明段落は無視する。"""
    lines = text.splitlines()
    items = []
    index = _front_matter_end(lines)
    fence = None
    active_group = None  # (level, label) for body-less container headings (e.g. ### FR-1 機能カテゴリ)
    active_h2 = ""

    while index < len(lines):
        line = lines[index]
        stripped = line.strip()
        if fence:
            if stripped.startswith(fence):
                fence = None
            index += 1
            continue
        fence_match = _FENCE.match(line)
        if fence_match:
            fence = fence_match.group(1)
            index += 1
            continue

        heading = _HEADING.match(line)
        if heading:
            level = len(heading.group(1))
            if active_group and level <= active_group[0]:
                active_group = None
            h_text = heading.group(2).strip()
            if level <= 2:
                active_h2 = h_text.lower() if level == 2 else ""
            parsed_id = _extract_id(h_text)
            if not parsed_id:
                parsed_id = _extract_sdd_heading_id(h_text, level, lines, index, active_h2=active_h2)
            if parsed_id:
                item_id, title_raw = parsed_id
                title, meta = _extract_inline_meta(title_raw)
                start_line = index + 1
                index += 1
                body_lines = []
                inner_fence = None
                while index < len(lines):
                    cur = lines[index]
                    cur_stripped = cur.strip()
                    if inner_fence:
                        body_lines.append(cur)
                        if cur_stripped.startswith(inner_fence):
                            inner_fence = None
                        index += 1
                        continue
                    fm = _FENCE.match(cur)
                    if fm:
                        inner_fence = fm.group(1)
                        body_lines.append(cur)
                        index += 1
                        continue
                    next_h = _HEADING.match(cur)
                    if next_h and (len(next_h.group(1)) <= level or _extract_id(next_h.group(2).strip())):
                        break
                    next_b = _BULLET.match(cur)
                    if next_b and _extract_id(next_b.group(1).strip(), for_bullet=True):
                        break
                    if _is_spec_table_start(lines, index):
                        break
                    if not body_lines and _LEDGER_COMMENT.fullmatch(cur_stripped):
                        m = _LEDGER_COMMENT.fullmatch(cur_stripped)
                        meta = {**meta, **_parse_meta(m.group(1))}
                        index += 1
                        continue
                    body_lines.append(cur)
                    index += 1
                body_text = "\n".join(body_lines).strip()
                # 単体成文の原則（DOM-01）: 本文を持たずメタデータもない見出しラベル（例: ### FR-1 機能カテゴリ）は
                # 単体で仕様の成文として成立しないため独立ノードにせず、配下の子仕様のグループ文脈タイトルとして引き継ぐ
                if not body_text and not meta:
                    active_group = (level, f"{item_id} {title}".strip())
                    continue
                full_body = f"{title}\n{body_text}".strip() if title and body_text else (title or body_text)
                items.append(
                    SpecItem(
                        id=item_id,
                        title=title,
                        body=full_body,
                        origin=_normalize_origin(meta.get("origin")),
                        parents=tuple(meta.get("parents", ())),
                        line=start_line,
                        end_line=index,
                        status=meta.get("status", ""),
                        heading_level=level,
                    )
                )
                continue

        if _is_spec_table_start(lines, index):
            headers = _split_table_row(lines[index])
            index += 2  # skip header + separator
            while index < len(lines) and lines[index].strip().startswith("|"):
                row_line = lines[index]
                row_num = index + 1
                index += 1
                cells = _split_table_row(row_line)
                if len(cells) < 2:
                    continue
                first_cell = cells[0].strip().strip("*` ")
                id_match = _AIDLC_EXACT_ID.match(first_cell)
                if not id_match:
                    continue
                item_id = id_match.group(1)
                meta = {}
                cleaned_cells = []
                for cell in cells[1:]:
                    cleaned, cell_meta = _extract_inline_meta(cell)
                    meta.update(cell_meta)
                    cleaned_cells.append(cleaned)
                primary = cleaned_cells[0]
                if not primary:
                    continue
                extra_sections = []
                for col_idx, val in enumerate(cleaned_cells[1:], start=2):
                    if not val or val in {"-", "—", "–", "なし", "N/A"}:
                        continue
                    col_name = headers[col_idx].strip("*` ") if col_idx < len(headers) else ""
                    extra_sections.append(f"**{col_name}**: {val}" if col_name else val)
                body_text = "\n\n".join([primary, *extra_sections])
                title_text = _summarize_table_title(primary, active_group[1] if active_group else "")
                items.append(
                    SpecItem(
                        id=item_id,
                        title=title_text,
                        body=body_text,
                        origin=_normalize_origin(meta.get("origin")),
                        parents=tuple(meta.get("parents", ())),
                        line=row_num,
                        end_line=row_num,
                        status=meta.get("status", ""),
                        heading_level=0,
                    )
                )
            continue

        # Spec Kit / Kiro チェックボックスタスク項目（子箇条書きを含む1ブロックを1タスクノードとして抽出）
        sk_task = _SPECKIT_TASK_BULLET.match(line)
        kiro_task = _KIRO_TASK_BULLET.match(line) if not sk_task else None
        if sk_task or kiro_task:
            start_line = index + 1
            base_indent = len(line) - len(line.lstrip())
            if sk_task:
                item_id = sk_task.group(1)
                first_rest = sk_task.group(2).strip()
            else:
                item_id = f"TASK-{kiro_task.group(1)}"
                first_rest = kiro_task.group(2).strip()
            body_lines = [first_rest]
            index += 1
            while index < len(lines):
                cur = lines[index]
                if not cur.strip():
                    # 空行の次がさらに深いインデントなら継続、そうでなければタスク終了
                    if index + 1 < len(lines) and (len(lines[index + 1]) - len(lines[index + 1].lstrip())) > base_indent and lines[index + 1].strip():
                        body_lines.append("")
                        index += 1
                        continue
                    break
                cur_indent = len(cur) - len(cur.lstrip())
                if cur_indent <= base_indent:
                    break
                body_lines.append(cur.strip())
                index += 1
            raw_body = "\n".join(body_lines).strip()
            cleaned_body, meta = _extract_inline_meta(raw_body)
            title_text = _summarize_table_title(first_rest, item_id)
            items.append(
                SpecItem(
                    id=item_id,
                    title=title_text,
                    body=cleaned_body,
                    origin=_normalize_origin(meta.get("origin")),
                    parents=tuple(meta.get("parents", ())),
                    line=start_line,
                    end_line=index,
                    status=meta.get("status", ""),
                    heading_level=0,
                )
            )
            continue

        bullet = _BULLET.match(line)
        if bullet:
            parsed_id = _extract_id(bullet.group(1).strip(), for_bullet=True)
            if parsed_id:
                item_id, rest = parsed_id
                body_text, meta = _extract_inline_meta(rest)
                start_line = index + 1
                index += 1
                if index < len(lines) and _LEDGER_COMMENT.fullmatch(lines[index].strip()):
                    m = _LEDGER_COMMENT.fullmatch(lines[index].strip())
                    meta = {**meta, **_parse_meta(m.group(1))}
                    index += 1
                item_title = active_group[1] if active_group else body_text
                items.append(
                    SpecItem(
                        id=item_id,
                        title=item_title,
                        body=body_text,
                        origin=_normalize_origin(meta.get("origin")),
                        parents=tuple(meta.get("parents", ())),
                        line=start_line,
                        end_line=index,
                        status=meta.get("status", ""),
                        heading_level=0,
                    )
                )
                continue

        index += 1

    return items


@dataclass(frozen=True)
class UntaggedSection:
    line: int  # 1-indexed
    level: int
    heading: str
    preview: str
    reason: str


def find_untagged_sections(text):
    """永続ID・宣言タグが付与されていない見出しセクション（H2〜H4）を1件ずつ抽出する。

    - H1（文書タイトル）は除外する
    - すでに抽出された SpecItem の本文範囲内に含まれる小見出しは除外する
    - 配下に1件以上の SpecItem を含む親見出し（章見出し）は除外する
    - 本文が空の見出しは除外する
    """
    items = parse_spec_items(text)
    lines = text.splitlines()
    start_idx = _front_matter_end(lines)

    # 1. コードフェンス外の見出しをすべて収集
    headings = []
    fence = None
    for idx in range(start_idx, len(lines)):
        line = lines[idx]
        stripped = line.strip()
        if fence:
            if stripped.startswith(fence):
                fence = None
            continue
        fm = _FENCE.match(line)
        if fm:
            fence = fm.group(1)
            continue
        hm = _HEADING.match(line)
        if hm:
            headings.append((idx + 1, len(hm.group(1)), hm.group(2).strip()))

    # 2. 各見出しのセクション範囲（同じか上位レベルの見出し直前まで）を算出
    untagged = []
    for pos, (line_no, level, title) in enumerate(headings):
        if level < 2 or level > 4:
            continue
        if _extract_id(title):
            continue
        # 既存 SpecItem の本体範囲内に含まれる小見出しはスキップ
        if any(it.heading_level > 0 and it.line <= line_no <= it.end_line for it in items):
            continue
        section_end = len(lines)
        for next_line, next_level, _ in headings[pos + 1 :]:
            if next_level <= level:
                section_end = next_line - 1
                break
        # 配下に SpecItem を含むコンテナ見出し（章見出し等）はスキップ
        if any(line_no <= it.line <= section_end for it in items):
            continue
        # 配下に下位見出し（H3/H4）があり、直接の本文がないコンテナ見出しはスキップ
        direct_end = headings[pos + 1][0] - 1 if pos + 1 < len(headings) and headings[pos + 1][0] <= section_end else section_end
        body_lines = [
            ln.strip()
            for ln in lines[line_no:direct_end]
            if ln.strip() and not _LEDGER_COMMENT.fullmatch(ln.strip()) and not ln.strip().startswith("```")
        ]
        if not body_lines:
            continue
        flat = " ".join(body_lines)
        preview = flat if len(flat) <= 64 else flat[:64] + "…"
        untagged.append(
            UntaggedSection(
                line=line_no,
                level=level,
                heading=title,
                preview=preview,
                reason="永続ID（FR-/NFR-/AC-/BR-/ADR-）または宣言タグ（[ID]）がないため取り込み対象外",
            )
        )
    return untagged


def find_spec_item(text, item_id):
    for item in parse_spec_items(text):
        if item.id == item_id:
            return item
    return None


def append_replacement_to_markdown(text, old_id, new_entries):
    """既存文書を壊さず、旧仕様セクションに破棄マーカーを付与し、直後に後継仕様ブロックを追記する。

    new_entries: list of dicts {"id": str, "text": str, "origin": str, "parents": list[str]}
    """
    item = find_spec_item(text, old_id)
    lines = text.splitlines()
    replaced_ids = ",".join(e["id"] for e in new_entries)
    blocks = []
    heading_prefix = "#" * (item.heading_level if item and item.heading_level > 0 else 3)

    for entry in new_entries:
        body_lines = [ln for ln in str(entry["text"]).strip().splitlines()]
        first_line = body_lines[0] if body_lines else entry["id"]
        rest_lines = body_lines[1:]
        meta_parts = []
        if entry.get("origin"):
            meta_parts.append(f"origin={entry['origin']}")
        if entry.get("parents"):
            meta_parts.append(f"parents={','.join(entry['parents'])}")
        meta_comment = f"<!-- ledger: {' '.join(meta_parts)} -->" if meta_parts else ""
        if item and item.heading_level == 0 and not rest_lines:
            suffix = f" {meta_comment}" if meta_comment else ""
            blocks.append(f"- [{entry['id']}] {first_line}{suffix}")
        else:
            sec = [f"{heading_prefix} [{entry['id']}] {first_line}"]
            if meta_comment:
                sec.append(meta_comment)
            sec.extend(rest_lines)
            blocks.append("\n".join(sec))

    addition = "\n\n".join(blocks)

    if item is None:
        base = text.rstrip()
        return (f"{base}\n\n{addition}\n" if base else f"{addition}\n")

    # 旧セクションへ status=discarded マーカーを付与
    start_idx = item.line - 1
    end_idx = max(item.end_line, item.line)
    marker = f"<!-- ledger: status=discarded replaced_by={replaced_ids} -->"
    if item.heading_level > 0:
        if start_idx + 1 < len(lines) and _LEDGER_COMMENT.fullmatch(lines[start_idx + 1].strip()):
            existing = lines[start_idx + 1]
            if "status=discarded" not in existing:
                lines[start_idx + 1] = existing.replace("-->", f"status=discarded replaced_by={replaced_ids} -->")
        else:
            lines.insert(start_idx + 1, marker)
            end_idx += 1
    else:
        if "status=discarded" not in lines[start_idx]:
            if _LEDGER_COMMENT.search(lines[start_idx]):
                lines[start_idx] = lines[start_idx].replace("-->", f"status=discarded replaced_by={replaced_ids} -->")
            else:
                lines[start_idx] = f"{lines[start_idx]} {marker}"

    # 末尾の空行を詰めた直後に新仕様ブロックを挿入
    insert_at = min(end_idx, len(lines))
    while insert_at > start_idx + 1 and not lines[insert_at - 1].strip():
        insert_at -= 1
    inserted = [""] + addition.splitlines() + [""]
    lines[insert_at:insert_at] = inserted
    return "\n".join(lines).rstrip() + "\n"


def _extract_id(content, *, for_bullet=False):
    m = _BRACKET_ID.match(content)
    if m:
        return m.group(1), m.group(2).strip()
    if for_bullet:
        m = _AIDLC_BULLET_ID.match(content)
        if m:
            return (m.group(1) or m.group(2)), m.group(3).strip()
        return None
    m = _AIDLC_ID.match(content)
    if m:
        return m.group(1), m.group(2).strip()
    if not for_bullet:
        km = _KIRO_REQ_HEADING.match(content)
        if km:
            return f"REQ-{km.group(1)}", (km.group(2) or f"Requirement {km.group(1)}").strip()
        um = _SPECKIT_US_HEADING.match(content)
        if um:
            return f"US-{um.group(1)}", (um.group(2) or f"User Story {um.group(1)}").strip()
    return None


def _sdd_slug(prefix, text):
    slug = re.sub(r"[^A-Za-z0-9]+", "-", text).strip("-")
    if not slug:
        import hashlib
        slug = hashlib.blake2s(text.encode("utf-8"), digest_size=4).hexdigest()
    elif len(slug) < 8 and any(ord(ch) > 127 for ch in text):
        import hashlib
        h = hashlib.blake2s(text.encode("utf-8"), digest_size=2).hexdigest()
        slug = f"{slug}-{h}"
    return f"{prefix}-{slug[:40].rstrip('-')}"


def _extract_sdd_heading_id(content, level, lines, index, *, active_h2=""):
    """文脈付き SDD 見出し（Kiro コンポーネント契約 / Spec Kit Research Decision / Data Model Entity）を安全に識別する。"""
    # 1. Kiro design.md のコンポーネント見出し（直後 12 行以内に `| Requirements | ... |` 行、または
    #    `## Components and Interfaces` 配下で `Summary-only` で始まる H3/H4）
    if level in (3, 4):
        lookahead = lines[index + 1 : min(len(lines), index + 13)]
        in_components = "components" in active_h2
        for offset, ln in enumerate(lookahead):
            if _HEADING.match(ln):
                break
            st = ln.strip()
            if _KIRO_COMP_REQ_ROW.match(st):
                return _sdd_slug("COMP", content), content
            if in_components and offset < 4 and st.lower().startswith("summary-only"):
                return _sdd_slug("COMP", content), content
    # 2. Spec Kit research.md の明示的決定見出し（`### Decision: ...` / `## Decision: ...`）
    if level in (2, 3):
        dm = _SPECKIT_DECISION_HEADING.match(content)
        if dm:
            title = dm.group(1).strip()
            return _sdd_slug("RES", title), title
    # 3. Spec Kit research.md の番号付き決定見出し（H2 `## 1. ...` でセクション内に `### Decision` を含む）
    if level == 2:
        nm = _NUMBERED_HEADING.match(content)
        if nm:
            for ln in lines[index + 1 : min(len(lines), index + 25)]:
                hm = _HEADING.match(ln)
                if hm:
                    if len(hm.group(1)) <= 2:
                        break
                    if hm.group(2).strip().lower() == "decision":
                        return f"RES-{nm.group(1)}", nm.group(2).strip()
    # 4. Spec Kit data-model.md のエンティティ定義（`## Entities` 配下の H3 で Description/Fields 行を持つ）
    if level == 3 and active_h2 in ("entities", "domain entities", "data entities", "key entities"):
        for ln in lines[index + 1 : min(len(lines), index + 9)]:
            if _HEADING.match(ln):
                break
            if _ENTITY_FIELD_HINT.match(ln.strip()):
                return _sdd_slug("ENT", content), content
    return None


def _extract_inline_meta(text):
    meta = {}

    def _collect(match):
        meta.update(_parse_meta(match.group(1)))
        return ""

    cleaned = _LEDGER_COMMENT.sub(_collect, text).strip()
    return cleaned, meta


def _split_table_row(line):
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|") and not stripped.endswith(r"\|"):
        stripped = stripped[:-1]
    return [cell.replace(r"\|", "|").strip() for cell in re.split(r"(?<!\\)\|", stripped)]


def _is_spec_table_start(lines, index):
    if index + 1 >= len(lines):
        return False
    cur = lines[index].strip()
    nxt = lines[index + 1].strip()
    if not cur.startswith("|") or not _TABLE_SEP.match(nxt):
        return False
    headers = _split_table_row(cur)
    if len(headers) < 2:
        return False
    first_header = headers[0].strip().strip("*` ")
    return bool(_TABLE_ID_HEADER.match(first_header))


def _summarize_table_title(primary, fallback=""):
    first_sentence = re.split(r"[。！？\n]", primary, maxsplit=1)[0].strip()
    title = first_sentence or primary.strip() or fallback
    if len(title) > 72:
        return title[:71].rstrip() + "…"
    return title


def _parse_meta(raw):
    meta = {}
    for token in raw.split():
        if "=" not in token:
            continue
        key, value = token.split("=", 1)
        key = key.strip().lower()
        value = value.strip()
        if key == "origin":
            meta["origin"] = value
        elif key in ("parent", "parents"):
            meta["parents"] = [part.strip() for part in value.split(",") if part.strip()]
        elif key == "status":
            meta["status"] = value.lower()
        elif key == "replaced_by":
            meta["replaced_by"] = [part.strip() for part in value.split(",") if part.strip()]
    return meta


def _normalize_origin(value):
    if not value:
        return None
    aliases = {
        "organized": ORGANIZED,
        "整理": ORGANIZED,
        "supplement": SUPPLEMENT,
        "補完": SUPPLEMENT,
        "observed": OBSERVED,
        "観測": OBSERVED,
    }
    return aliases.get(value.lower(), value)


def _front_matter_end(lines):
    if lines and lines[0].rstrip() == "---":
        for index in range(1, len(lines)):
            if lines[index].rstrip() in ("---", "..."):
                return index + 1
    return 0
