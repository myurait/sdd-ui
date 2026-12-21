# Requirements — Event Notification Service

## Functional Requirements

### FR-1: Multi-Channel Event Delivery
The notification service must deliver tenant events over Email, Webhook, and Slack channels.

- Each channel uses a pluggable transport adapter.
- Per-tenant rate limiting MUST be enforced before dispatching to any external channel.
- Failed deliveries return structured channel error codes.

### FR-2: Delivery Retry and Dead-Letter Queue
Transient delivery failures must be retried with bounded exponential backoff and routed to a Dead-Letter Queue (DLQ) after max attempts.

- At-least-once delivery is guaranteed using per-event idempotency keys (Q1).
- Operators can inspect and replay DLQ messages without duplicating already-delivered events.

### FR-3: Tenant Notification Preferences
Tenants can configure enabled channels, event subscriptions, and quiet-hours windows per workspace.

- Preference boundaries are isolated by `tenant_id` (Q2).

### FR-4: Notification Audit Log Export
Workspace administrators can export the last 90 days of delivery outcomes as signed NDJSON archives for compliance audits.

- Export jobs run asynchronously and never share rate-limit budgets with live event dispatch.

## Non-Functional Requirements

### NFR-1: End-to-End Delivery Latency
95% of normal-priority notifications must be dispatched to the downstream provider within 5 seconds of event ingestion.
