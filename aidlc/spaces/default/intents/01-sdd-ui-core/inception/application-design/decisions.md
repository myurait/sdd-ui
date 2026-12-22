# Application Design Decisions

### ADR-001: Isolated YAML + JSONL Sidecar Architecture
Implements FR-1 and Q1.

All provenance state lives under `.sdd-ui/`:
- `.sdd-ui/nodes/<UID>.yml`: declarative node snapshot (source location, parents, status, text, parent hashes at approval).
- `.sdd-ui/proposals/<UID>.json`: pending AI review proposals kept separate from committed node state.
- `.sdd-ui/history.jsonl`: append-only audit log of every human approval, rebind, replacement, revalidation, and discard.

Source Markdown files are treated as read-only truth during sync and are never rewritten with management tags.

### ADR-002: Dynamic SHA-256 Parent Fingerprint Invalidation
Implements FR-2, FR-3, and Q2.

When a node is approved, `.sdd-ui/nodes/<UID>.yml` records the `SHA-256` hash of each parent's canonical text under `parent_hashes`. On every read (`status`, `check`, `ui`), SDD-UI recomputes invalidation dynamically:
- Direct invalidation: any parent's current hash differs from `parent_hashes[parent]` or the parent is `discarded`.
- Cascaded invalidation: any ancestor is directly or transitively invalidated.

This guarantees zero stale cache bugs and preserves clean stable IDs in source documents across arbitrary revisions.

### ADR-003: Orthogonal AI Proposal Queue
Implements FR-2 and FR-4.

AI proposals are stored in `.sdd-ui/proposals/<UID>.json` independently of node `status`. Each proposal declares an explicit action (`approve`, `rebind`, `replace`, `revalidate`, `discard`), rationale, optional `suggested_parents`, and optional `suggested_text`.

Reviewers batch-stage decisions in the UI and apply them atomically, recording full provenance in `history.jsonl`.

### ADR-004: Format-Specific Read-Only Adapters with Two-Stage Adoption
Implements FR-5 and Q3.

SDD-UI provides format-specific read-only sync adapters unified under `sdd-ui sync <dir>` (with optional `--format aidlc|kiro|speckit` when ambiguous):
- AI-DLC adapter: scans AI-DLC phases (`ideation/`, `inception/`, `construction/`, `operation/`), Q&A files (`*-questions.md`), traceability metadata, and business rules (plus `sdd-ui aidlc check --record <dir>` for the AI-DLC sensor).
- Kiro / cc-sdd and GitHub Spec Kit adapters: detect `.kiro/specs/` and `specs/` layouts without modifying source files.

`sdd-ui adopt` extracts only high-confidence deterministic parent links (hierarchical ID prefixes, explicit cross-stage ID references, `_Requirements:` tables, `[US#]` tags, and `depends on T###` chains). Remaining unparented downstream nodes are resolved via agent-submitted `sdd-ui propose` entries.

### ADR-005: Self-Contained Single-File Canvas UI and Static Demo Export
Implements FR-4, FR-6, NFR-1, and Q4.

The Approval UI is delivered as a single self-contained HTML file (`canvas.html`) served over a loopback-only Node.js HTTP server (`node:http`, `127.0.0.1`). The exact same HTML file powers both live local sessions and static read-only/in-browser-simulation bundles exported for GitHub Pages (`scripts/build-pages-demo.mjs`), ensuring zero visual divergence between documentation demos and local usage.
