import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

import { adoptUnparented } from "../src/adopt.js";
import { evaluateWorkspace } from "../src/eval-metrics.js";
import { importSdd } from "../src/sdd.js";
import { KIND_ANSWER, STATUS_ACTIVE } from "../src/vocab.js";
import { initTempRepo, withTempDir } from "./helpers.js";

test("Kiro SDD sync, adopt, and eval metrics", async () => {
  await withTempDir((dir) => {
    const specDir = path.join(dir, ".kiro/specs/demo-service");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(
      path.join(specDir, "requirements.md"),
      "# Requirements Document\n\n## Requirements\n\n### Requirement 1: 注文受付API\n**Objective:** 顧客からの注文を受け付ける。\n\n#### Acceptance Criteria\n1. POST /orders で注文を登録できること。\n\n### Requirement 2: 監査ログ出力\n**Objective:** すべての注文操作を監査ログへ記録する。\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "design.md"),
      "# Technical Design Document\n\n## Components and Interfaces\n\n#### OrderEndpoint\n\n| Field | Detail |\n|---|---|\n| Intent | 注文リクエストの受付と検証を行う |\n| Requirements | 1, 2 |\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "tasks.md"),
      "# Implementation Plan\n\n## 1. API 実装\n\n- [ ] 1.1 注文エンドポイントの実装\n  - POST /orders ハンドラを作成する\n  - _Requirements: 1_\n\n- [ ] 1.2 監査ログミドルウェアの組み込み\n  - 構造化ログを出力する\n  - _Requirements: 1, 2_\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importSdd(prov, specDir);

    const nodes = prov.nodes();
    for (const id of ["REQ-1", "REQ-2", "COMP-OrderEndpoint", "TASK-1.1", "TASK-1.2"]) {
      assert.ok(nodes.has(id), `Expected node ${id}`);
    }

    const res = adoptUnparented(prov);
    assert.equal(res.proposed_count, 3);
    const props = prov.loadProposals();
    assert.deepEqual(props["COMP-OrderEndpoint"].suggested_parents, ["REQ-1", "REQ-2"]);
    assert.deepEqual(props["TASK-1.1"].suggested_parents, ["REQ-1"]);
    assert.deepEqual(props["TASK-1.2"].suggested_parents, ["REQ-1", "REQ-2"]);

    const metrics = evaluateWorkspace(prov);
    assert.equal(metrics.dag_acyclic, true);
    assert.equal(metrics.downstream_linkage_rate, 1.0);
    assert.equal(metrics.self_contained_rate, 1.0);
    assert.ok(metrics.max_depth >= 2);
    assert.equal(metrics.deterministic_score, 100);
  });
});

test("GitHub Spec Kit sync, clarifications, and task dependencies", async () => {
  await withTempDir((dir) => {
    const specDir = path.join(dir, "specs/001-notifier");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(
      path.join(specDir, "spec.md"),
      "# Feature Specification: Notifier\n\n## User Scenarios & Testing\n\n### User Story 1 - Send Notification (Priority: P1)\nNotify users on job completion.\n\n## Requirements\n\n- **FR-001**: The system MUST deliver notifications asynchronously via queue.\n- **FR-002**: Delivery attempts MUST be idempotent.\n\n## Success Criteria\n\n- **SC-001**: Notifications arrive within 5 seconds.\n\n## Clarifications\n\n### Session 2026-04-05\n- Q: Should failed deliveries retry automatically? → A: Yes, defer retries to queue DLQ (FR-001).\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "research.md"),
      "# Research\n\n## 1. Queue Broker Selection\n\n### Decision\nUse managed pub/sub topic for at-least-once delivery.\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "tasks.md"),
      "# Tasks\n\n- [x] T001 [US1] Create notification domain model\n- [x] T002 [US1] Implement idempotent handler (FR-002); depends on T001\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importSdd(prov, specDir);

    const nodes = prov.nodes();
    for (const id of ["US-1", "FR-001", "FR-002", "SC-001", "RES-1", "T001", "T002"]) {
      assert.ok(nodes.has(id), `Expected node ${id}`);
    }
    const clarifications = Array.from(nodes.values()).filter((n) => n.kind === KIND_ANSWER);
    assert.equal(clarifications.length, 1);
    assert.equal(clarifications[0].status, STATUS_ACTIVE);

    adoptUnparented(prov);
    const props = prov.loadProposals();
    assert.ok(props["T001"].suggested_parents!.includes("US-1"));
    const t2Parents = new Set(props["T002"].suggested_parents);
    assert.ok(t2Parents.has("US-1") && t2Parents.has("T001") && t2Parents.has("FR-002"));
    assert.ok(props[clarifications[0].id].suggested_parents!.includes("FR-001"));

    const metrics = evaluateWorkspace(prov);
    assert.equal(metrics.dag_acyclic, true);
    assert.ok(metrics.max_depth >= 3);
  });
});

test("Spec Kit real-world patterns: suffix IDs, links, Decision headings, Entities", async () => {
  await withTempDir((dir) => {
    const specDir = path.join(dir, "specs/002-sync-engine");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(
      path.join(specDir, "spec.md"),
      "# Feature Specification: Sync Engine\n\n## Related Specs\n\n- [legacy-sync](../legacy-sync/) — superseded by this spec\n\n## User Scenarios & Testing\n\n### User Story 1 - Sync items (Priority: P1)\nUsers synchronize items across nodes.\n\n## Requirements\n\n- **FR-001**: System MUST validate payloads.\n- **FR-001b**: System MUST reject malformed headers.\n\n## Clarifications\n\n### Session 2026-04-10\n- Q: Which rule blocks bad headers? → A: Enforce FR\u2011001b strictly.\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "research.md"),
      "# Research\n\n## Decisions\n\n### Decision: Use delta checkpoints\n- **Rationale**: Keeps payloads compact.\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "data-model.md"),
      "# Data Model\n\n## Entities\n\n### Checkpoint\n- **Description**: Incremental sync cursor.\n- **Key fields**: cursor_id, updated_at.\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "tasks.md"),
      "# Tasks\n\n- [x] T001 [US1] Implement validator\n- [x] T001a [US1] Enforce header check (FR-001b); depends on T001\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importSdd(prov, specDir);

    const nodes = prov.nodes();
    assert.ok(!nodes.has("legacy-sync"));
    for (const id of ["US-1", "FR-001", "FR-001b", "T001", "T001a", "ENT-Checkpoint"]) {
      assert.ok(nodes.has(id), `Expected node ${id}`);
    }
    assert.ok(Array.from(nodes.keys()).some((uid) => uid.startsWith("RES-")));

    adoptUnparented(prov);
    const props = prov.loadProposals();
    const t1aParents = new Set(props["T001a"].suggested_parents);
    assert.ok(t1aParents.has("US-1") && t1aParents.has("T001") && t1aParents.has("FR-001b"));
    const qaNodes = Array.from(nodes.values()).filter((n) => n.kind === KIND_ANSWER);
    assert.equal(qaNodes.length, 1);
    assert.ok(props[qaNodes[0].id].suggested_parents!.includes("FR-001b"));
  });
});

test("Kiro Summary-only component extraction", async () => {
  await withTempDir((dir) => {
    const specDir = path.join(dir, ".kiro/specs/ui-panel");
    mkdirSync(specDir, { recursive: true });
    writeFileSync(
      path.join(specDir, "requirements.md"),
      "# Requirements\n\n### Requirement 1: Settings Form\nUsers edit settings.\n",
      "utf8",
    );
    writeFileSync(
      path.join(specDir, "design.md"),
      "# Design\n\n## Components and Interfaces\n\n### client / SettingsPanel\n\nSummary-only. Renders the settings form and submits dirty fields.\n",
      "utf8",
    );

    const prov = initTempRepo(dir);
    importSdd(prov, specDir);
    assert.ok(prov.nodes().has("COMP-client-SettingsPanel"));
  });
});
