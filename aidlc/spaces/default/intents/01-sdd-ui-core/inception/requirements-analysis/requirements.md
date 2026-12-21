# Requirements — SDD-UI Core

## Functional Requirements

### FR-1: Non-Invasive Sidecar Provenance Store
SDD-UI must store all dependency graphs, content hashes, approval histories, and AI proposals inside an isolated `.sdd-ui/` sidecar directory without inserting management comments, badges, or metadata into source Markdown specifications.

- Source specification documents remain 100% clean, portable Markdown owned by the project's SDD workflow.
- Every node links back to its source file path, stable anchor ID, and line span.

### FR-2: Four-State Lifecycle with Orthogonal Proposal Layer
Every specification node tracks an explicit approval status (`proposed`, `active`, `invalidated`, `discarded`) independently from whether an AI proposal (`approve`, `rebind`, `replace`, `revalidate`, `discard`) is pending review.

- `proposed` nodes always require human approval before entering the active baseline.
- `active` nodes remain valid even while an optional AI improvement proposal (such as `rebind` or `replace`) awaits human confirmation.
- `invalidated` nodes represent previously approved specs whose upstream premises changed or were discarded.

### FR-3: Dynamic Hash-Based Invalidation and Blast Radius
SDD-UI computes invalidation dynamically from parent text fingerprints (`SHA-256`) rather than relying on manual stale flags.

- When an approved parent specification changes its text or is discarded, direct children become directly invalidated and all downstream descendants become transitively invalidated.
- Blast-radius propagation is deterministic and visible immediately in both CLI (`sdd-ui check`) and the Approval UI.

### FR-4: Interactive DAG Canvas and Approval UI
SDD-UI provides a local interactive web UI that visualizes specifications as a left-to-right stage DAG and lets humans inspect diffs, audit invalidation reasons, and commit approval decisions in batches.

- Stage columns group artifacts by SDD/AI-DLC lifecycle stage and split dense stages into readable sub-columns.
- Reviewers can inspect side-by-side / preview diffs of both upstream premise changes and proposed child revisions before committing.
- Multiple repositories or intents can be switched in a single UI session via URL query state (`?project=<id>#<UID>`).

### FR-5: Multi-SDD Format Adapters and Hybrid Adoption
SDD-UI prioritizes AI-DLC artifacts as its primary workflow while natively supporting Kiro / cc-sdd and GitHub Spec Kit repositories with zero modification to upstream files.

- Deterministic adoption (`sdd-ui adopt`) proposes parent links only from explicit ID hierarchies, cross-stage explicit references, and explicit task dependency clauses (`depends on`).
- Ambiguous downstream links remain unlinked for semantic agent proposals (`sdd-ui propose --action rebind`) rather than guessing via noisy keyword overlap.

### FR-6: Multilingual Interface and CLI
SDD-UI supports English (`en`), Japanese (`ja`), and Simplified Chinese (`zh`) across the Approval UI and CLI action/origin aliases.

- Initial UI language auto-detects from the browser locale (`navigator.languages`) with manual override via the header menu, `localStorage`, or `?lang=en|ja|zh`.

## Non-Functional Requirements

### NFR-1: Offline Local-First Security
The Approval UI server binds strictly to loopback (`127.0.0.1`) by default, enforces repository-root path confinement, and loads zero external network resources.

- All HTML, CSS, JavaScript, and SVG assets are bundled locally with no external Web fonts or CDN scripts.

### NFR-2: Deterministic CI Gate
Running `sdd-ui check --strict` must provide a fast, deterministic exit code for CI and pre-merge verification.

- Exit non-zero if any node is `invalidated`, unapproved (`proposed`), or drifted from its source Markdown file.
