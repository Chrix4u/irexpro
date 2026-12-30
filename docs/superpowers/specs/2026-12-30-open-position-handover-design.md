# Open-position release handover

Goal: release iRexPro without requiring all broker accounts to be flat, without starting, closing, or changing users' trades for maintenance. Preserve session IDs, generation, risk settings, broker-native stops/targets, existing strategy and protection state, and accounting.

The certified current release uses one API process for HTTP, M1 scanning, five-second profit protection, and reconciliation. Its admission barrier stops new entries but does not transfer protection ownership; its account dispatch serialization is in-process. The successful 2026-12-30 flat-but-active cutover cannot certify open positions. Removing the native-flat check or merely launching two API replicas is unsafe.

## Approach

1. Restart-in-place while positions remain: rejected; protection has a gap and uncertain requests may be replayed.
2. Fleet-wide flatness: retained as the proven fallback; it cannot reliably serve hundreds of active users.
3. Warm candidate plus account-scoped handover: selected. Predecessor serves protections until candidate confirms read-only readiness. During the brief transfer only the account's new dispatch is fenced; existing orders/positions stay at broker. Verify independent provider snapshots, settle in-flight dispatch and transfer a durable ownership generation atomically. No successor mutation before ownership; failed preparation leaves predecessor active. Do not automatically close positions to deploy.

## Invariants and non-goals

- First ship a backward-compatible foundation through the existing certified flat cutover. Do not enable overlapping workers until mandatory coverage of every provider-mutation path and orchestration is proven. A draft migration or isolated contract test is not a commercial readiness claim.
- Ownership keyed by exact broker connection, process instance and monotonic generation; do not reuse session IDs or per-account broker credentials across users. Candidate starts read-only; no timers, queues or external writes until verified role/ownership.
- First open-position capability is scoped to complete native snapshots with a provider-side stop on every open position and no working orders; unsupported accounts keep their current worker rather than forcing a fleet-wide delay. Supporting working orders requires separately verified attached native protection and settlement semantics. Never force a stop amendment or cancellation.
- Ownership never expires into automatic takeover. A stuck or uncertain provider dispatch is reconciled against native identifiers and ledger; no automatic resend. Candidate and predecessor cannot both commit a mutation. Broker-native protective orders must be verified, not assumed to exist.
- Do not alter risk, sizing, model promotion, APG/ATI research, session authorization, P&L, stop/target instructions, or actual trading behavior. Tests use synthetic broker and disposable PostgreSQL only.
- Preserve established global maintenance gate for initial bootstrap and fallback; use compatible additive database migrations and retain rollback release/config/verified backup.

## Implementation gates

A. Durable account ownership and operation reservation contract, real two-connection concurrency tests, no automatic takeover or empty-position requirement; predecessor abort before transfer; migration additive, no auto-seeding. B. Integrate *all* broker writes (entry, close, partial close, cancel, amend/SL/TP, broker direct/hosted APIs, protective reconciliation), runtime role and scheduled workers; durable provider receipt reconciliation. C. Candidate read-only startup, account-scoped protection readiness, independent fresh position/order proof, explicit old quiescence and new active heartbeat; warm API/AI and ingress handoff; safe partial rollback. D. Multi-worker integration using fake broker with existing open positions, overlapping cycles, duplicate delivery, lost ACK/crash/timeout, broker failure, partial handover, emergency exit, account isolation and restart/rollback; prove no protection gap outside a measured bounded transfer and no double broker mutation. E. Exact hosted CI/rehearsal and explicit protected production approval; production stays on flat-only fallback until D is certified.
