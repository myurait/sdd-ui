"""Kiro / cc-sdd および GitHub Spec Kit アダプタと整合度評価メトリクスの回帰テスト。"""

from pathlib import Path

from sdd_ui import adopt, eval_metrics, sdd
from sdd_ui.init_store import init_store
from sdd_ui.provenance import Provenance
from sdd_ui.vocab import KIND_ANSWER, STATUS_ACTIVE


def test_kiro_sdd_sync_adopt_and_eval_metrics(tmp_path: Path):
    spec_dir = tmp_path / ".kiro" / "specs" / "demo-service"
    spec_dir.mkdir(parents=True)
    (spec_dir / "requirements.md").write_text(
        "# Requirements Document\n\n"
        "## Requirements\n\n"
        "### Requirement 1: 注文受付API\n"
        "**Objective:** 顧客からの注文を受け付ける。\n\n"
        "#### Acceptance Criteria\n"
        "1. POST /orders で注文を登録できること。\n\n"
        "### Requirement 2: 監査ログ出力\n"
        "**Objective:** すべての注文操作を監査ログへ記録する。\n",
        encoding="utf-8",
    )
    (spec_dir / "design.md").write_text(
        "# Technical Design Document\n\n"
        "## Components and Interfaces\n\n"
        "#### OrderEndpoint\n\n"
        "| Field | Detail |\n"
        "|---|---|\n"
        "| Intent | 注文リクエストの受付と検証を行う |\n"
        "| Requirements | 1, 2 |\n",
        encoding="utf-8",
    )
    (spec_dir / "tasks.md").write_text(
        "# Implementation Plan\n\n"
        "## 1. API 実装\n\n"
        "- [ ] 1.1 注文エンドポイントの実装\n"
        "  - POST /orders ハンドラを作成する\n"
        "  - _Requirements: 1_\n\n"
        "- [ ] 1.2 監査ログミドルウェアの組み込み\n"
        "  - 構造化ログを出力する\n"
        "  - _Requirements: 1, 2_\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    sdd.import_sdd(prov, spec_dir)

    nodes = prov.nodes()
    assert {"REQ-1", "REQ-2", "COMP-OrderEndpoint", "TASK-1.1", "TASK-1.2"} <= set(nodes)

    res = adopt.adopt_unparented(prov)
    assert res["proposed_count"] == 3
    props = prov.load_proposals()
    assert props["COMP-OrderEndpoint"]["suggested_parents"] == ["REQ-1", "REQ-2"]
    assert props["TASK-1.1"]["suggested_parents"] == ["REQ-1"]
    assert props["TASK-1.2"]["suggested_parents"] == ["REQ-1", "REQ-2"]

    metrics = eval_metrics.evaluate_workspace(prov)
    assert metrics["dag_acyclic"] is True
    assert metrics["downstream_linkage_rate"] == 1.0
    assert metrics["self_contained_rate"] == 1.0
    assert metrics["max_depth"] >= 2
    assert metrics["deterministic_score"] == 100


def test_speckit_sdd_sync_clarifications_and_task_dependencies(tmp_path: Path):
    spec_dir = tmp_path / "specs" / "001-notifier"
    spec_dir.mkdir(parents=True)
    (spec_dir / "spec.md").write_text(
        "# Feature Specification: Notifier\n\n"
        "## User Scenarios & Testing\n\n"
        "### User Story 1 - Send Notification (Priority: P1)\n"
        "Notify users on job completion.\n\n"
        "## Requirements\n\n"
        "- **FR-001**: The system MUST deliver notifications asynchronously via queue.\n"
        "- **FR-002**: Delivery attempts MUST be idempotent.\n\n"
        "## Success Criteria\n\n"
        "- **SC-001**: Notifications arrive within 5 seconds.\n\n"
        "## Clarifications\n\n"
        "### Session 2026-04-05\n"
        "- Q: Should failed deliveries retry automatically? → A: Yes, defer retries to queue DLQ (FR-001).\n",
        encoding="utf-8",
    )
    (spec_dir / "research.md").write_text(
        "# Research\n\n"
        "## 1. Queue Broker Selection\n\n"
        "### Decision\n"
        "Use managed pub/sub topic for at-least-once delivery.\n",
        encoding="utf-8",
    )
    (spec_dir / "tasks.md").write_text(
        "# Tasks\n\n"
        "- [x] T001 [US1] Create notification domain model\n"
        "- [x] T002 [US1] Implement idempotent handler (FR-002); depends on T001\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    sdd.import_sdd(prov, spec_dir)

    nodes = prov.nodes()
    assert {"US-1", "FR-001", "FR-002", "SC-001", "RES-1", "T001", "T002"} <= set(nodes)
    clarifications = [n for n in nodes.values() if n.kind == KIND_ANSWER]
    assert len(clarifications) == 1
    assert clarifications[0].status == STATUS_ACTIVE

    adopt.adopt_unparented(prov)
    props = prov.load_proposals()
    assert "US-1" in props["T001"]["suggested_parents"]
    assert {"US-1", "T001", "FR-002"} <= set(props["T002"]["suggested_parents"])
    assert "FR-001" in props[clarifications[0].id]["suggested_parents"]

    metrics = eval_metrics.evaluate_workspace(prov)
    assert metrics["dag_acyclic"] is True
    assert metrics["max_depth"] >= 3


def test_sdd_real_world_patterns_suffix_ids_decisions_entities_and_links(tmp_path):
    """実運用 SDD で現れる枝番ID・Markdownリンク非誤認・Decision見出し・Entities・Summary-onlyを検証する。"""
    spec_dir = tmp_path / "specs" / "002-sync-engine"
    spec_dir.mkdir(parents=True)
    (spec_dir / "spec.md").write_text(
        "# Feature Specification: Sync Engine\n\n"
        "## Related Specs\n\n"
        "- [legacy-sync](../legacy-sync/) — superseded by this spec\n\n"
        "## User Scenarios & Testing\n\n"
        "### User Story 1 - Sync items (Priority: P1)\n"
        "Users synchronize items across nodes.\n\n"
        "## Requirements\n\n"
        "- **FR-001**: System MUST validate payloads.\n"
        "- **FR-001b**: System MUST reject malformed headers.\n\n"
        "## Clarifications\n\n"
        "### Session 2026-04-10\n"
        "- Q: Which rule blocks bad headers? → A: Enforce FR\u2011001b strictly.\n",
        encoding="utf-8",
    )
    (spec_dir / "research.md").write_text(
        "# Research\n\n"
        "## Decisions\n\n"
        "### Decision: Use delta checkpoints\n"
        "- **Rationale**: Keeps payloads compact.\n",
        encoding="utf-8",
    )
    (spec_dir / "data-model.md").write_text(
        "# Data Model\n\n"
        "## Entities\n\n"
        "### Checkpoint\n"
        "- **Description**: Incremental sync cursor.\n"
        "- **Key fields**: cursor_id, updated_at.\n",
        encoding="utf-8",
    )
    (spec_dir / "tasks.md").write_text(
        "# Tasks\n\n"
        "- [x] T001 [US1] Implement validator\n"
        "- [x] T001a [US1] Enforce header check (FR-001b); depends on T001\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    sdd.import_sdd(prov, spec_dir)

    nodes = prov.nodes()
    assert "legacy-sync" not in nodes
    assert {"US-1", "FR-001", "FR-001b", "T001", "T001a"} <= set(nodes)
    assert any(uid.startswith("RES-") for uid in nodes)
    assert "ENT-Checkpoint" in nodes

    adopt.adopt_unparented(prov)
    props = prov.load_proposals()
    assert {"US-1", "T001", "FR-001b"} <= set(props["T001a"]["suggested_parents"])
    qa_nodes = [n for n in nodes.values() if n.kind == KIND_ANSWER]
    assert len(qa_nodes) == 1
    assert "FR-001b" in props[qa_nodes[0].id]["suggested_parents"]


def test_kiro_summary_only_component_extraction(tmp_path):
    """Kiro design.md の Components 配下にある Summary-only コンポーネントを抽出できる。"""
    spec_dir = tmp_path / ".kiro" / "specs" / "ui-panel"
    spec_dir.mkdir(parents=True)
    (spec_dir / "requirements.md").write_text(
        "# Requirements\n\n### Requirement 1: Settings Form\nUsers edit settings.\n",
        encoding="utf-8",
    )
    (spec_dir / "design.md").write_text(
        "# Design\n\n"
        "## Components and Interfaces\n\n"
        "### client / SettingsPanel\n\n"
        "Summary-only. Renders the settings form and submits dirty fields.\n",
        encoding="utf-8",
    )

    store = tmp_path / ".sdd-ui"
    init_store(store)
    prov = Provenance(store, tmp_path)
    sdd.import_sdd(prov, spec_dir)
    assert "COMP-client-SettingsPanel" in prov.nodes()

