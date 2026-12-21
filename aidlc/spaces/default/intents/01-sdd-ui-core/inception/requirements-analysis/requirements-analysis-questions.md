# Requirements Analysis Questions

## Question 1: Where should dependency and approval metadata be stored?
Context: Related to FR-1. Storing metadata inline inside Markdown files simplifies parsing but pollutes AI-DLC and SDD source artifacts.

A. Embed HTML comments (`<!-- sdd-ui: parents=... -->`) directly in source Markdown files.
B. Keep source Markdown completely untouched and store all graph, hash, and proposal data in a `.sdd-ui/` sidecar directory.

[Answer]: B

## Question 2: How should specification revisions affect permanent IDs?
Context: Related to FR-2 and FR-3. Specifications evolve across iterations and handoffs.

A. Append version numbers (`FR-n-v2`) to headings inside source Markdown files on every revision.
B. Preserve clean stable IDs (`FR-n`) in source Markdown and track revision lineage inside `.sdd-ui/` via `replace` and `rebind` history events.

[Answer]: B

## Question 3: How should existing SDD repositories without parent links be adopted?
Context: Related to FR-5. Teams frequently introduce SDD-UI mid-project on existing AI-DLC, Kiro, or Spec Kit repos.

A. Automatically attach parents using fuzzy keyword similarity during sync.
B. Use a two-stage hybrid workflow: zero-false-positive deterministic adoption (`sdd-ui adopt`) first, followed by explicit AI semantic proposals (`sdd-ui propose`) reviewed in the UI.

[Answer]: B

## Question 4: May the Approval UI depend on external Web fonts or CDNs?
Context: Related to NFR-1. Developers run SDD-UI locally, often inside air-gapped or private Tailscale networks.

A. Load typography and icon fonts from public CDNs for styling convenience.
B. Bundle everything offline with system font stacks and inline SVG so zero external network requests occur.

[Answer]: B
