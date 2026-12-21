# Business Rules — Core Provenance & UI Governance

### BR-1: Single-Decision and Standalone Specification Granularity
Derived from FR-1 and ADR-001.

Every tracked node must represent one standalone decision or specification that makes sense when read independently:
- Body-less container headings (section labels with no normative text) are never emitted as standalone nodes; instead they contextualize their child items.
- Answered Q&A pairs are consolidated into a single `QA-*` node containing both the question options and the recorded decision.
- Batch-approving multiple unrelated decisions as one opaque card is prohibited.

### BR-2: Operational Meta-Question Exclusion
Derived from FR-5 and ADR-004.

Process-level meta-questions (such as retrospective reflection prompts, learning-log selections, or bulk stage-gate approval checklists) are excluded from the specification graph whenever changing their answer would not alter product requirements, architecture, implementation, or verification criteria. If a reviewer records an actual specification change inside a meta-question answer, that change must be captured as an independent specification node.

### BR-3: Strict Semantic Audit Prior to Revalidation
Derived from FR-3, ADR-002, and ADR-003.

Before proposing `revalidate` on an invalidated child node, an agent or reviewer must audit the full upstream premise diff against the complete text of the child node (title, lead paragraph, constraints, and terminology). If even a single newly introduced rule is missing or an obsolete assumption remains, a `replace` proposal with concrete `--suggested-text` must be proposed instead of `revalidate`.

### BR-4: Approval-UI-First Change Governance
Derived from FR-4, ADR-003, and NFR-2.

AI agents must never silently edit source Markdown and force-revalidate invalidated nodes to present a fait accompli. Instead, agents submit concrete proposals (`sdd-ui propose <UID> --action <...> --suggested-text "..."`), share the direct node URL (`?project=<id>#<UID>`), and apply source updates plus `sdd-ui sync` and `sdd-ui check --strict` only after human confirmation in the Approval UI.

### BR-5: Intra-Stage Sub-Column and Topological Wave Layout
Derived from FR-4, ADR-005, and Q2.

Within each lifecycle stage column, the DAG canvas applies deterministic sub-column partitioning:
1. AI-DLC stages partition into `Root Specs → Q&A → Derived Specs` with a subtle visual divider.
2. SDD specification files (`spec.md` / `requirements.md`) partition into `Stories → Requirements → Q&A → Criteria` so edges flow left-to-right.
3. Task stages (`tasks.md`) partition into topological waves (`Step 1..N`) computed from intra-stage `depends on` edges, or wrap cleanly into compact multi-column grids when flat lists exceed 12 cards.
