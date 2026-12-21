# Business Rules — Dispatcher Functional Design

### BR-1: Per-Channel Payload Formatter
Derived from ADR-001.

Format outbound event payloads according to the target channel:
- Email: render subject line + plain-text and HTML body templates.
- Webhook: serialize canonical JSON envelope with `event_id`, `type`, and `occurred_at`.

### BR-2: Channel Request Timeout Policy
Derived from ADR-001 and NFR-1.

Every outbound channel adapter call enforces a strict 3-second connect/read timeout so slow third-party endpoints cannot exhaust worker slots or violate the 5-second P95 latency budget.

### BR-3: Exponential Backoff and DLQ Routing
Derived from ADR-002.

Retry transient 5xx and network timeout errors using exponential backoff (`1s → 4s → 16s → 64s`) with ±20% jitter. After 5 failed attempts, move the event payload and last error metadata into the Dead-Letter Queue.

### BR-4: Quiet-Hours Suppression Rule
Derived from FR-3 and ADR-004.

When a tenant's local time falls inside their configured quiet-hours window, defer non-critical notifications until the window closes while dispatching `severity=critical` alerts immediately.
