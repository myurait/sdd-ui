# Application Design Decisions

### ADR-001: Pluggable Channel Adapter Interface
Implements FR-1.

Define a minimal `ChannelAdapter` protocol implemented for Email (`SMTPAdapter`) and Webhook (`HTTPWebhookAdapter`):
- `send(event, destination) -> DeliveryResult`
- Adapters validate destination syntax before network dispatch.
- Global concurrency limit is shared across all tenants.

### ADR-002: Synchronous In-Request HTTP Delivery Worker
Implements FR-2.

Dispatch outbound notifications synchronously inside the ingestion API request handler with in-memory retry sleep loops (up to 3 attempts).

### ADR-003: Asynchronous Queue-Backed Worker Pool
Implements FR-2 and NFR-1. Supersedes ADR-002.

Decouple event ingestion from outbound delivery using a durable work queue and stateless worker pool:
- Ingestion API enqueues events in < 20ms and returns `202 Accepted`.
- Workers pull batches, enforce idempotency keys, and route exhausted jobs to the DLQ.

### ADR-004: Tenant Preference Read-Through Cache
Implements FR-3.

Cache per-tenant channel preferences and quiet-hours windows in Redis with a 60-second TTL and explicit cache invalidation on preference updates.
