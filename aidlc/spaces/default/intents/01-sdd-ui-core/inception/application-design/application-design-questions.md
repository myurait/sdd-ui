# Application Design Questions

## Question 1: How should active nodes with pending AI proposals appear in the DAG?
Context: Related to ADR-003 and FR-4. An already-approved specification may receive a suggested parent rebind or refinement proposal.

A. Automatically downgrade the node status from `active` to `proposed` until reviewed.
B. Keep the node status as `active` and overlay a distinct action-specific proposal pill (`Replace`, `Rebind`, `Revalidate`, `Discard`) in both the card and detail drawer.

[Answer]: B

## Question 2: How should dense same-stage specifications be organized visually?
Context: Related to ADR-005 and FR-4. Real-world AI-DLC and Spec Kit projects often contain 15–40 nodes in a single stage.

A. Stack all nodes in a single tall vertical column per stage.
B. Partition each stage automatically into semantic sub-columns (`Root Specs → Q&A → Derived Specs`, `Stories → Requirements → Criteria`) or topological `depends on` waves (`Step 1..N`).

[Answer]: B
