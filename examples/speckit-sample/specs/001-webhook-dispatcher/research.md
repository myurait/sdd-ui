# Technical Research — Webhook Dispatcher

### Decision: HMAC-SHA256 Signing with Dual-Secret Header Format
Related to FR-002 and FR-003.

- **Choice**: Emit `X-Webhook-Signature: t=<unix>,v1=<sig_primary>[,v1=<sig_secondary>]` computed over `f"{timestamp}.{raw_body}"`.
- **Rationale**: Standard timestamp-prefixed HMAC prevents replay attacks and allows receivers to verify either active secret during a 24-hour rotation window without breaking existing parsers.

### Decision: Transactional Outbox with Skip-Locked Polling
Related to FR-004 and FR-004b.

- **Choice**: Store pending deliveries in a Postgres `webhook_outbox` table written in the same transaction as domain state changes; workers claim batches with `SELECT ... FOR UPDATE SKIP LOCKED`.
- **Rationale**: Eliminates dual-write anomalies without requiring an external message broker for initial scale, and keeps circuit-breaker cooldown state atomic per endpoint.

### Decision: Monthly Partitioned Delivery Audit Table
Related to FR-006 and FR-007.

- **Choice**: Partition `delivery_attempts` by month on `created_at`, dropping partitions older than 30 days automatically and capping stored response snippets at 4 KB.
- **Rationale**: Constant-time retention cleanup without table vacuum bloat, while keeping replay queries fast via `(tenant_id, endpoint_id, status, created_at)` index.
