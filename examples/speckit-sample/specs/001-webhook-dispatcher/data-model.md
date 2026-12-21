# Data Model — Webhook Dispatcher

## Entities

### WebhookEndpoint
Implements FR-001 and FR-003.
- **Description**: Registered HTTPS callback target owned by a tenant.
- **Key fields**: `id`, `tenant_id`, `url`, `status` (`pending_verification` | `active` | `circuit_open`), `primary_secret_hash`, `secondary_secret_hash`, `rotation_expires_at`, `consecutive_failures`, `cooldown_until`.

### DeliveryAttempt
Implements FR-004, FR-004b, FR-005, and FR-006.
- **Description**: Immutable execution record for a single outbound HTTP attempt or deferred circuit-open event.
- **Key fields**: `id`, `event_id`, `endpoint_id`, `attempt_number`, `status`, `http_status`, `latency_ms`, `response_snippet`, `next_retry_at`, `created_at`.

### ReplayJob
Implements FR-007.
- **Description**: Operator-initiated batch replay request spanning failed deliveries within the 30-day window.
- **Key fields**: `id`, `tenant_id`, `endpoint_id`, `filter_from`, `filter_to`, `enqueued_count`, `created_by`, `created_at`.
