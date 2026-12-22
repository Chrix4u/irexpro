# Daily-Loss Protection Owner Workflow — Implementation Record

**Date:** 2026-12-22
**Scope:** Requirement A of the 2026-12-22 engineering directive (risk controls and
concurrent position review), implemented on top of deployed release `e0dae426`.
**Status:** Draft candidate under independent review; not production-certified. DEMO actions execute; the LIVE reset path is
**absent by design** (fail-closed pending the separately reviewable LIVE package —
see `docs/risk/live-protection-and-concurrency-review-package-20261222.md`).

---

## 1. What was verified about the deployed system (unchanged by this work)

The deployed release `e0dae426` enforces the daily-loss protection in two layers,
and this workflow changes neither:

- **LIVE (Pepperstone USD):** the allocation guard rejects new entries with
  `ALLOCATION_LIVE_MICRO_DAILY_LOSS` once the gross realised daily loss
  (realised P&L + commission + swap, sum of losing CLOSED trades since the PostgreSQL allocation-day boundary) reaches
  `maxDailyLossPercent` (default pilot 4%) of the snapshot equity.
- **DEMO / all accounts:** the risk engine rejects with
  `DAILY_LOSS_LIMIT_REACHED` once the exact account+currency scoped net
  losing-trade total reaches `maxDailyLossPercent` of the session opening
  balance. Both layers fail closed; neither is relaxed here.

The pre-existing UI deficiency (verified finding): the notice's *Dismiss notice*
button hid the daily-loss warning **without changing the protection state and
without any durable record**. That client-only dismissal no longer exists.

## 2. The implemented workflow

### 2.1 API surface (authenticated, account-isolated)

| Endpoint | Purpose |
| --- | --- |
| `GET /api/v1/trading/daily-loss/protection-status?brokerConnectionId=…` | Read-only protection projection. Never an execution authority. |
| `POST /api/v1/trading/daily-loss/protection-decision` | Records one explicit owner decision (idempotent by `requestId`). |

Both are scoped to (authenticated owner, exact broker connection, logical
account, currency, authoritative risk day). Another user's connection is a 404 and can
never receive a decision.

### 2.2 Status projection (`DailyLossProtectionService.getStatus`)

- **Protection state:** `ACTIVE` (threshold reached — equality rejects, the same
  boundary as the risk engine), `NOT_TRIGGERED`, or `UNAVAILABLE` (unprovable
  cap basis — fail-closed, honest reason, never guessed).
- **Recorded losses:** LIVE uses the allocation guard's gross measurement
  against the snapshot-equity cap; DEMO uses the risk engine's net measurement
  against the profile percent of the session opening balance, falling back to
  the durable `DailyRiskPeriod` day baseline.
- **Remaining waiting time:** seconds until the next applicable allocation/risk-day boundary (the daily
  risk period boundary), captured at decision time in the ledger.
- **Explicit owner acknowledgement:** the latest recorded decision for today.
- **Concurrent-position authority:** the effective capacity for the account,
  including — for LIVE — the missing approved policy investigation surface
  (see §4 of the LIVE review package).

### 2.3 Owner decisions (explicit acknowledgement required)

**KEEP_PROTECTION** (both DEMO and LIVE):
- Requires `acknowledged=true` and an `ACTIVE` protection.
- Records one append-only ledger row (`trading.daily_loss_protection_decisions`)
  with the protection facts the owner saw (state, recorded loss, remaining
  wait). Changes NO protection, session, trade or accounting state anywhere.
- Duplicate requests (same `requestId`) return the recorded decision with
  `duplicate=true` — never a second row, never a second audit entry.

**RESET_AND_RESUME** (DEMO only in this release):
- Requires `acknowledged=true` and an `ACTIVE` protection.
- Delegates to the existing, independently reviewed reset paths with **all**
  their gates preserved:
  - open risk-suspended session → `TradingService.resetDailyLossProtection`
    (session-scoped: durable cutoff written BEFORE the session resumes; fresh
    drawdown baseline from verified broker equity);
  - no surviving session → `TradingService.resetDailyLossProtectionForBroker`
    (broker-scoped cutoff; requires today's daily-loss/drawdown violation).
- Historical P&L is never modified; the measurement window moves forward from
  the reset timestamp. Automated trading resumes on the next scheduler cycle
  (or immediately via the resumed session authority).
- A second reset the same day is a new explicit authorization
  (`reset_count` increments; never silent).

**RESET_AND_RESUME (LIVE):** fail-closed with a typed
`LIVE_PROTECTION_RESET_REQUIRES_APPROVED_REVIEW` refusal. No LIVE reset code
path exists in this release; nothing is recorded in the decision ledger (no
decision was taken); the refusal is audit-logged
(`RISK_PROTECTION_RESET_REFUSED_LIVE_UNAPPROVED`). See the LIVE review package
for what an approved variant must prove first — notably that the deployed LIVE
allocation guard charges gross losses since its PostgreSQL day boundary **reset-blind**, so a
reviewed LIVE reset requires reviewed guard treatment of the reset window.

### 2.4 Ledger and audit

- `trading.daily_loss_protection_decisions` is **append-only** (a migration
  trigger rejects UPDATE/DELETE): the acknowledgement trail can never be
  rewritten. `(user_id, request_id)` is UNIQUE for idempotency.
- Every decision and every LIVE refusal is audit-logged
  (`RISK_PROTECTION_ACKNOWLEDGEMENT_RECORDED`,
  `RISK_PROTECTION_RESET_CONFIRMED`, or the refusal action).
- Historical losses, accounting records and audit evidence are preserved by
  construction: the workflow never writes `trading.trades`,
  `trading.capital_allocations`, sessions or budgets.

## 3. Validation (isolated simulation, requirement A)

`apps/api/src/modules/trading/daily-loss-protection.service.spec.ts` — 24 tests
on a sqlite mirror with the REAL services:

- Status projection: DEMO net measurement (winners offset losers; other user /
  other logical account / other currency excluded), LIVE gross measurement
  (embedded commission/swap), exact cap math (equality rejects), UNAVAILABLE
  fail-closed honesty, durable day-baseline fallback.
- KEEP_PROTECTION: acknowledgement required, triggered state required, recorded
  with remaining wait, duplicates idempotent, zero state change anywhere
  (trades, sessions, resets untouched; other accounts untouched).
- RESET_AND_RESUME (DEMO): session-scoped resume path, broker-scoped cutoff
  path, non-suspended session refused, non-triggered protection refused,
  historical P&L preserved verbatim, window moves forward (earlier losses stop
  counting), duplicate requests idempotent.
- RESET_AND_RESUME (LIVE): typed refusal, never delegated, never recorded,
  nothing changed, audit-logged.
- Authentication/account isolation: another user's connection is a 404; a
  cross-account attempt records nothing.
- Period transitions: yesterday's decisions stay out of today's status; the
  wait points at the next UTC midnight; rows preserved in the ledger.
- Input validation: unknown actions, missing/invalid `requestId` rejected.

`apps/web/src/components/trading/DailyLossProtectionNotice.spec.tsx` — 7 tests:
quiet line below threshold; triggered facts with remaining wait and the
concurrent-position investigation surface; Keep protection requires server
confirmation (durable, never client-only); LIVE reset renders as a
non-executing pending-review notice (no button, no POST); DEMO reset requires
the explicit acknowledgement checkbox then shows the outcome; failed decisions
surface errors and never imply resumed trading; unprovable status stays honest.

## 4. What remains outstanding (not implemented here, by design)

1. **LIVE Reset & Resume** — requires the reviewed LIVE protection-reset
   approval defined in `docs/risk/live-protection-and-concurrency-review-package-20261222.md`.
2. **LIVE up-to-5 concurrent positions** — requires an account-specific approved
   LIVE risk policy (`maxConcurrentPositions` 1..5) through the ADMIN_REVIEW
   path; owner self-service can never widen it. Investigated and documented in
   the same package.
3. **DEMO fixed-count concurrency** — intentionally NOT introduced: DEMO
   concurrency is bounded by the explicit capital budget, margin sufficiency
   and concentration caps (validated 1..5 in
   `allocation-demo-concurrent-scenarios.spec.ts`), which is the deployed,
   reviewed behavior.


## Independent review correction

- LIVE gross losses sum each negative cost-inclusive closed-trade result; winning
  trades do not offset that measure. LIVE uses the PostgreSQL calendar boundary
  and snapshot freshness check. DEMO retains its established UTC risk period.
- Unsupported LIVE broker scopes report unavailable, not DEMO. All LIVE reset
  requests remain refused before delegation. No executable LIVE gate is changed.
- New workflow decisions for a logical account use a non-blocking PostgreSQL
  transaction advisory lock. Durable append-only request claims are inserted
  before delegation; a completed same-scope replay returns the receipt, while an
  unresolved claim is refused. This is an at-most-once claim for the same request
  id, not an atomic exactly-once guarantee across the existing delegate or legacy
  endpoints. Refresh status and reconcile an uncertain result; do not automatically
  issue a new reset request.
- Local independent targeted validation: PostgreSQL 18.1 regression 3/3,
  Web 8/8, controller and DEMO allocation scenarios 18/18. SQLite service
  suite could not initialize because the native binding requires GLIBC_2.38.
  Exact-candidate CI and independent review remain mandatory before merging.
