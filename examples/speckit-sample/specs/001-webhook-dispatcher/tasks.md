# Implementation Tasks — Webhook Dispatcher

## Phase 1: Foundation & Schema
- [x] T001 Create database migrations for `webhook_endpoints`, `webhook_outbox`, and partitioned `delivery_attempts` tables (FR-001, FR-004, FR-006)
- [x] T002 Implement SSRF-safe URL validator blocking private IPv4/IPv6 ranges and DNS rebinding (FR-001)

## Phase 2: Endpoint Management & Signing
- [x] T003 [US1] Implement endpoint registration and challenge-response verification API (depends on T001, T002)
- [x] T004 [US1] Implement dual-secret rotation manager with 24-hour overlap window (depends on T001)
- [x] T005 [US2] Implement `HMAC-SHA256` payload signer emitting primary and secondary signatures (depends on T004)

## Phase 3: Outbox Worker & Circuit Breaker
- [x] T006 [US2] Implement transactional outbox writer hook in event publisher (depends on T001)
- [x] T007 [US2] Implement `SKIP LOCKED` delivery worker loop with 3-second HTTP timeout (depends on T005, T006)
- [x] T008 [US2] Implement jittered exponential backoff scheduler for HTTP 429/5xx responses (depends on T007)
- [x] T009 [US2] Implement per-endpoint circuit breaker opening after 10 failures in 5 minutes (depends on T007)

## Phase 4: Observability, Replay & Verification
- [x] T010 [US3] Implement delivery attempt logger with 4 KB UTF-8 response truncation (depends on T007)
- [x] T011 [US3] Implement tenant-scoped delivery history query API (depends on T010)
- [x] T012 [US3] Implement idempotent batch replay API for failed and `deferred_circuit_open` events (depends on T009, T011)
- [x] T013 [US2] Add integration test suite for SSRF guard, dual-secret rotation, and circuit breaker recovery (depends on T003, T008, T009)
- [x] T014 [US3] Add load benchmark verifying 1,000-event replay enqueue latency under 1 second (depends on T012)
