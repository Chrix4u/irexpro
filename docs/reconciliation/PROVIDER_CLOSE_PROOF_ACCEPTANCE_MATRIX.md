# Provider Close-Proof Acceptance Matrix

**Baseline:** `main` at `c4d2e6764c731e949bd1194788a7511954e6f2d0` (includes independently approved and merged PR #974, merge commit `d1c37b8e187fc3e848fd28a586b7098a511996fa`).  
**Scope:** source-level acceptance of provider-originated trade closure. This document does not certify a live broker integration, staging deployment, historical ledger repair, or production release.

## Acceptance rules

| ID | Scenario / invariant | Expected result | Evidence / status |
|---|---|---|---|
| CP-01 | Provider open-position snapshot no longer contains a position, but no closing deal is available | Do not infer a close. Conditionally move an OPEN trade to `RECONCILIATION_PENDING`; do not write local observation time as `closedAt`. | PR #974 service regression; **PASS** |
| CP-02 | Closing deal exists but close price is zero, absent, malformed, or non-positive | Keep reconciliation pending; no terminal close mutation. | `closePrice` table-driven regression; **PASS** |
| CP-03 | Realised P&L, commission, or swap is absent/malformed | Keep reconciliation pending; do not substitute zero or infer economics. | Table-driven regressions for all three fields; **PASS** |
| CP-04 | Provider open or close timestamp is absent/invalid | Keep reconciliation pending; do not use local observation time. | Invalid close timestamp regression; open-time validity enforced in source guard; **PASS at unit/source level** |
| CP-05 | Provider close timestamp precedes provider open timestamp | Keep reconciliation pending. | Chronology regression; **PASS** |
| CP-06 | Trade is already `RECONCILIATION_PENDING` and provider close evidence remains absent/incomplete | Idempotent no-op: no repeated update, audit, or event. | Existing-pending regression; **PASS** |
| CP-07 | Conditional status update loses a concurrent race | Do not continue terminal close side effects. | Guarded-update race regression retained; **PASS** |
| CP-08 | Close evidence is incomplete | Emit critical `TRADE_CLOSE_UNCONFIRMED` audit with missing-field metadata and `TRADE_RECONCILIATION_PENDING`; do not emit `TRADE_CLOSED`. | Audit/event assertions; **PASS** |
| CP-09 | Incomplete close evidence | Do not apply linked-order fill/convergence or release execution allocation through the terminal-close path. | No-fill assertion plus guarded return contract; **PASS in focused service suite** |
| CP-10 | Complete provider closing deal with positive close price, parseable realised P&L/commission/swap, and chronological provider timestamps | Existing terminal close path may proceed using provider values only. | Positive-path service regressions; **PASS** |
| CP-11 | Strict LIVE native terminal close | Complete provider close economics remain necessary; existing native account/position/side/quantity/open-price/order-chain and row-version proof remains additionally required. | Existing strict LIVE tests retained; **PASS in focused suite** |
| CP-12 | Legacy closed DEMO settlement backfill | Remains a separate evidence-gated path; only unique provider-deal proof and exact agreement may fill missing legacy economics. | Separate code path; requires its own ongoing regression coverage; **not a substitute for CP-01–CP-11** |

## Verified test evidence

- PR #974 `ReconciliationResolutionService` focused Jest suite: **81/81 passed** after final formatting.
- Adjacent `StateReconciliationService` caller suite: **79/79 passed**.
- Full NestJS API build passed.
- ESLint, Prettier, and `git diff --check` passed.
- PR #974 exact-head API CI, Required CI Gate, Release Security/CodeQL, Risk Execution Concurrency, Production Maintenance Rehearsal, Hosted Runtime Build Candidate, and protected-runner regression workflows passed before merge.
- Exact merge commit post-merge verification: both focused suites rerun (81/81 and 79/79), API build passed, `git diff --check` passed; 26 checks reported, 20 successful, 6 skipped, zero failures.

## Explicit non-claims and remaining qualification

1. Unit tests and CI establish source behavior, not live provider contract correctness or production runtime behavior.
2. The 10 historical reconciliation exceptions remain unresolved. Do not infer local close-request causality from statement arithmetic, nearest timestamps, or a position disappearing from an open-position snapshot.
3. No historical financial repair, order settlement, allocation release, broker request, session start, staging migration, service restart, or deployment is authorized by this acceptance matrix.
4. A future live/DEMO acceptance exercise must use an authorized non-mutating provider-history read and prove native deal/position/order identity, complete economics, timestamps, and local dispatch provenance. Keep ambiguous/truncated history untrusted.
5. Re-run this matrix against the exact source revision whenever the close path, provider adapter mapping, reconciliation caller, or strict LIVE proof changes.

## Source of truth

- Merged correction: PR #974 — `fix(execution): keep unproven provider closes pending`.
- Implementation: `apps/api/src/modules/execution/reconciliation/reconciliation-resolution.service.ts`.
- Regression suite: `apps/api/src/modules/execution/reconciliation/reconciliation-resolution.service.spec.ts`.
- Incident/runbook: `docs/runbooks/premature-close-settlement-incident.md`.
