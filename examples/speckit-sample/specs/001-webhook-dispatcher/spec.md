# Feature Specification: Webhook Dispatcher

**Feature Branch**: `001-webhook-dispatcher`
**Status**: Active

## User Scenarios & Testing

### User Story 1 - Register and Verify Webhook Endpoints (Priority: P1)
As a developer, I want to register HTTPS webhook endpoints with secret keys and verify reachability before enabling live traffic.

**Acceptance Scenarios**:
1. Given a valid HTTPS URL, when registering an endpoint, then the system generates a signing secret and stores the endpoint in `pending_verification` state.
2. Given a verification challenge succeeds with HTTP 200, when the response matches the nonce, then the endpoint transitions to `active`.

### User Story 2 - Reliable Event Delivery with Retries (Priority: P1)
As a platform operator, I want outbound webhook events signed and delivered with automatic exponential retries and circuit breaking.

**Acceptance Scenarios**:
1. Given an active endpoint, when a domain event is committed, then a signed JSON payload is delivered within 3 seconds.
2. Given a 5xx response, when retries are remaining, then delivery is rescheduled with exponential backoff.

### User Story 3 - Delivery Observability and Replay (Priority: P2)
As a developer, I want to inspect delivery logs and manually replay failed webhook events from the last 30 days.

**Acceptance Scenarios**:
1. Given a failed delivery attempt, when viewing the delivery log, then HTTP status code, latency, and truncated response body are visible.
2. Given a failed event within 30 days, when triggering replay, then a new delivery attempt is queued with a fresh attempt ID.

## Requirements

### Functional Requirements
- **FR-001**: System MUST validate that registered webhook URLs use `https://` and reject private/loopback IP ranges (SSRF protection). (US-1)
- **FR-002**: System MUST sign every outbound payload using `HMAC-SHA256` with timestamp replay protection (`X-Webhook-Signature`). (US-2)
- **FR-003**: System MUST support dual-secret rotation windows (up to 24 hours) so consumers can rotate signing keys without downtime. (US-1, US-2)
- **FR-004**: System MUST persist outbound events in a transactional outbox before dispatching to prevent lost events on worker crashes. (US-2)
- **FR-004b**: System MUST enforce per-endpoint circuit breaking after 10 consecutive failures within 5 minutes, pausing delivery for a 15-minute cooldown. (US-2)
- **FR-005**: System MUST retry transient HTTP 429/5xx failures up to 5 times with jittered exponential backoff. (US-2)
- **FR-006**: System MUST retain delivery attempt logs (status, latency, response snippet) for 30 days with tenant-scoped access control. (US-3)
- **FR-007**: System MUST expose an idempotent replay API for failed deliveries within the 30-day retention window. (US-3)

## Clarifications

### Session 2026-06-15
- Q: Should circuit-broken endpoints (FR-004b) discard incoming events or queue them for replay? → A: Queue events as `deferred_circuit_open` so developers can replay them via FR-007 once the endpoint recovers.
- Q: How many bytes of downstream response body should delivery logs (FR-006) store? → A: Store at most 4 KB of UTF-8 response body after stripping sensitive headers.

## Success Criteria
- **SC-001**: 99.5% of webhook deliveries to healthy endpoints complete in under 2 seconds from event commit. (FR-004)
- **SC-002**: Zero SSRF bypasses across IPv4/IPv6 private CIDRs and DNS-rebinding test cases. (FR-001)
- **SC-003**: Zero signature verification failures during 24-hour dual-secret rotation windows. (FR-002, FR-003)
- **SC-004**: Replay requests for 1,000 failed deliveries enqueue in under 1 second without degrading live delivery traffic. (FR-006, FR-007)
