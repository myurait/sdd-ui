# Requirements Analysis Questions

## Question 1: Which delivery guarantee should the dispatcher enforce?
Context: Related to FR-2. Downstream webhook endpoints occasionally time out after processing a payload.

A. Best-effort at-most-once delivery with no retries.
B. At-least-once delivery paired with a deterministic `Idempotency-Key` header on every attempt.

[Answer]: B

## Question 2: How should multi-tenant preference and quota isolation be enforced?
Context: Related to FR-1 and FR-3. Noisy tenants must not starve other workspaces.

A. Shared global queue with best-effort fairness.
B. Explicit `tenant_id` partitioning with tenant-scoped configuration and rate budgets.

[Answer]: B
