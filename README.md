# sdd-ui

English | [日本語](README.ja.md) | [简体中文](README.zh.md)

`sdd-ui` is a local interactive DAG and approval UI for Spec-Driven Development (SDD) and AI-DLC projects.

It reads specifications, user stories, design components, Q&A decisions, and tasks from **AI-DLC**, **Kiro / cc-sdd**, **GitHub Spec Kit**, or plain Markdown into a non-invasive `.sdd-ui/` sidecar directory—without ever writing tool metadata into your source Markdown files.

## Live Demo (GitHub Pages)

Try `sdd-ui` directly in the browser (read-only sandbox with in-browser proposal preview, diff audit & commit simulation):

- **Demo Portal**: https://myurait.github.io/sdd-ui/
- Included MIT & AWS MIT-0 showcase projects (switchable from the top dropdown):
  - **AI-DLC (Dogfooding) — SDD-UI** — `sdd-ui`'s own zero-comment AI-DLC intent (`aidlc/spaces/default/intents/01-sdd-ui-core`: `requirements-analysis` → `application-design` → `functional-design`)
  - **AI-DLC (Invalidation & Approval Demo)** — interactive walkthrough (`examples/aidlc-walkthrough`) featuring live direct & cascaded invalidations, Markdown diff audit (`replace`), `rebind`, `revalidate`, and `approve` proposals
  - **AI-DLC (AWS Official MIT-0)** — `aws-samples/sample-auto-map-tagger` (`requirements` + `user-stories` with Stage-2 semantic adoption proposals)
  - **Kiro (AWS Official MIT-0)** — `aws-samples/eks-multi-cluster-gitops` (58 nodes, 100% deterministic requirement-to-task traceability)
  - **GitHub Spec Kit (Task DAG Demo)** — `examples/speckit-sample` (`Stories → Requirements → Q&A → Criteria`, `research.md`, `data-model.md`, and 4-step `depends on` task waves)

## What It Solves

SDD workflows generate rich Markdown artifacts (`requirements.md`, `spec.md`, `research.md`, `data-model.md`, `design.md`, `tasks.md`, `*-questions.md`), but reviewing them as flat files makes three questions hard to answer:

1. **Lineage**: Which downstream specs, designs, or tasks depend on a given requirement?
2. **Invalidation & Blast Radius**: When an upstream requirement changes or is discarded, which downstream specs became stale and need re-verification?
3. **Human Approval of AI Proposals**: What is the AI proposing to revalidate, replace, rebind, or discard, and what exact diff triggered it?

`sdd-ui` visualizes the specification graph by workflow stage and sub-column, tracks dynamic invalidation top-down, and lets humans review and commit AI proposals in a local browser UI before gating implementation with `sdd-ui check --strict`.

## Supported SDD Formats

| Format | Detected Structure | Extracted Nodes & Links |
|---|---|---|
| **AI-DLC** | `aidlc/spaces/<space>/intents/<intent>/` or `aidlc-docs/` (v1 & 2.x) | Stage specs (`FR-*`, `NFR-*`, `US-*`, `BR-*`, `ADR-*`, tables), Q&A (`*-questions.md`), cross-stage feedback links |
| **Kiro / cc-sdd** | `.kiro/specs/<feature>/` (`requirements.md`, `design.md`, `tasks.md`, `research.md`) | `REQ-*`, `COMP-*` (incl. `Summary-only`), `TASK-N.M`, `_Requirements:` / `\| Requirements \|` links |
| **GitHub Spec Kit** | `specs/<feature>/` (`spec.md`, `research.md`, `data-model.md`, `plan.md`, `tasks.md`) | `US-*`, `FR-*` (incl. suffix IDs like `FR-005b`), `SC-*`, `## Clarifications`, `### Decision:`, `ENT-*`, `T###` (`[USN]`, `depends on`) |
| **Standalone Markdown** | Any registered Markdown docs (`sdd-ui doc add`) | `[UID]` or `FR-*` / `ADR-*` / `BR-*` headings & bullets |

## Key Features

- **Zero Source Pollution**: All graph metadata, journals, and proposals live in `.sdd-ui/`. Source Markdown documents remain 100% untouched.
- **Stage & Sub-Column Canvas Layout**:
  - AI-DLC stages split into `Primary Specs → Q&A → Q&A Derived`.
  - Spec Kit `spec.md` splits into `Stories → Requirements → Q&A → Criteria`.
  - Large task lists expand by intra-stage dependency waves (`Step 1 → Step N`), upstream User Story lanes, or compact 2-column grids.
- **Dynamic Invalidation & Context-Collapsed Diffs**: Changing or discarding a parent node dynamically invalidates descendants. The inspector highlights direct vs. cascaded invalidation with Preview / Split / Unified diffs.
- **UI-First Approval Workflow**: AI agents submit proposals via `sdd-ui propose` (`approve`, `revalidate`, `rebind`, `replace`, `discard`); humans review, preview before/after gate status, and commit in the browser.
- **2-Stage Hybrid Adoption**: Deterministic explicit-reference linking (`sdd-ui adopt`) followed by optional AI semantic parent proposals for existing brownfield specs.
- **Multilingual UI & CLI (`EN` / `日本語` / `简体中文`)**: Auto-detects browser language on first visit, supports manual switching in the menu (`?lang=en|ja|zh`), and accepts EN/JA/ZH action and origin aliases on the CLI.
- **Multi-Repo Switcher**: Inspect multiple SDD repositories from a single UI server (`sdd-ui ui --add-repo <path>`).

## Quickstart

### Try Instantly (Zero Config, No `.sdd-ui/` Created)

```bash
# Run in any existing AI-DLC, Kiro, or GitHub Spec Kit repository
# Auto-discovers specs and exports a standalone HTML file without touching your repo
npx sdd-ui view --open
```

### Install / Run (Node.js >= 20)

```bash
# Run directly with npx (no global install required)
npx sdd-ui --help

# Or install globally
npm i -g sdd-ui

# Or from source
git clone https://github.com/myurait/sdd-ui.git
cd sdd-ui
npm ci && npm run build
```

### Run on a Kiro or GitHub Spec Kit Repository

```bash
# 1. Initialize the .sdd-ui/ sidecar in your project
sdd-ui init
sdd-ui baseline set

# 2. Import an SDD feature directory (auto-detects Kiro or Spec Kit)
sdd-ui sdd sync .kiro/specs/my-feature
# or: sdd-ui sdd sync specs/001-my-feature

# 3. Infer deterministic parent links as reviewable proposals
sdd-ui adopt

# 4. Open the interactive Approval UI (http://127.0.0.1:8765/)
sdd-ui ui

# Or export a standalone single-file HTML snapshot (no server required)
sdd-ui view -o spec-dag.html
```

### Run on an AI-DLC Intent

```bash
sdd-ui init
sdd-ui baseline set
sdd-ui aidlc sync --record aidlc/spaces/default/intents/my-intent
sdd-ui adopt
sdd-ui ui
```

### CI / Pre-Implementation Gate

```bash
# Fails with exit code 2 if any invalidated or unapproved specs remain
sdd-ui check --strict

# Compute deterministic graph health metrics (DAG acyclicity, linkage, blast radius)
sdd-ui eval
```

## Core CLI Commands

| Command | Description |
|---|---|
| `sdd-ui init` | Initialize `.sdd-ui/` sidecar and `.gitignore` / `.gitattributes` entries |
| `sdd-ui sdd sync <dir>` | Non-invasively import a Kiro / cc-sdd or GitHub Spec Kit spec directory |
| `sdd-ui aidlc sync --record <dir>` | Import an AI-DLC intent directory |
| `sdd-ui sync` | Re-read registered Markdown documents and recompute invalidations |
| `sdd-ui adopt` | Infer deterministic parent candidates as UI proposals |
| `sdd-ui propose <UID> --action <act> --text <reason>` | Create an AI proposal (`approve`, `revalidate`, `rebind`, `replace`, `discard`; also accepts JA/ZH labels) |
| `sdd-ui ui [--port 8765] [--add-repo <path>] [--allow-host <host[:port]>]` | Start the interactive local Approval Web UI (binds `127.0.0.1` only; `--allow-host` accepts an extra `Host` header such as a Tailscale Serve or reverse-proxy name) |
| `sdd-ui view [-o <path>] [--open]` | Export a standalone single-file HTML view (`file://` ready, no server; auto-discovers AI-DLC / Kiro / Spec Kit when `.sdd-ui/` is not initialized) |
| `sdd-ui check [--strict] [--json]` | Inspect invalidations and pending proposals (exit 2 on `--strict` when blocked) |
| `sdd-ui eval [--json]` | Output deterministic linkage, depth, self-containment, and blast-radius metrics |
| `sdd-ui context` | Export active specifications and forbidden (invalidated/discarded) nodes for AI prompts |

## Security Model

- The UI server binds to `127.0.0.1` only and refuses non-loopback hosts.
- State-changing `POST /api/*` requests enforce same-origin checks and `application/json` content types.
- Local ephemeral files (`.sdd-ui/.clone-id`, `.sdd-ui/.view/`, `.sdd-ui/proposals/`) are excluded via `.gitignore` automatically.

## License

MIT — see [LICENSE](LICENSE).
