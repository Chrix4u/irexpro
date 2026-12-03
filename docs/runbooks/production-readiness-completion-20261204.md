# Production readiness completion — owner-controlled DEMO/LIVE restoration

Status: repository-side implementation complete, including the hosted
packaged-layout operator integration (see
docs/runbooks/hosted-deployment-integration-20261204.md). Production
execution is an explicit owner/operator action. Nothing in this repository automatically
places, closes or cancels any broker order or starts any trading session.

## What this release implements

1. **Legitimate historical order disposition.** The 248 exact-proof historical
   DEMO close orders receive an authenticated, append-only closure observation
   (`trading.historical_demo_closure_observations`, classification
   `PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN`) and a terminal order status
   `PROVIDER_CLOSED_UNATTRIBUTED`. NO local fill is ever recorded: the order
   keeps `filled_quantity = 0`, `avg_fill_price` NULL and NULL provider
   identifiers; a dedicated CHECK constraint (`chk_orders_disposition_no_fill`)
   enforces this at the database level. The OrderStateMachine declares the
   `RECONCILIATION_PENDING → PROVIDER_CLOSED_UNATTRIBUTED` edge as
   maintenance-adjudication-only and the status terminal and non-fillable.
2. **Separation of historical exceptions from execution readiness.** The ten
   unproven exceptions remain `RECONCILIATION_PENDING`, accounted exactly by
   `accounting-verify` (`expectedExceptions`). Execution readiness is verified
   per account type (DEMO and LIVE independently: connected, credentials
   verified, no active sessions) and never consults the historical order
   cohort. Dispositioned orders are recognized as terminal by every drain,
   fence and planner query, so historical accounting never blocks a current
   maintenance window or a new session.
3. **The three incomplete historical settlements** are completed inside the
   same maintenance transaction from authenticated broker history (validated
   deal/order pages with the full close economics), recording append-only
   settlement receipts and correcting only the NULL trade economics.
4. **Historical archive and fresh reporting periods (PR #937)** are merged:
   closure observations plus per-account performance reporting periods that
   never erase history and never influence risk, billing or balances.
5. **The production maintenance orchestrator is complete.** The three
   unconditional production HOLD branches are replaced by independently
   verified, fail-closed checks:
   - `adjudicate-preview` validates the plan cohort, digests and settlement
     plan; the production apply path is bound to the no-fill disposition.
   - `adjudicate-apply` (production) executes observations + settlements +
     disposition in ONE transaction (any premise drift rolls everything back)
     and never books a local fill.
   - `fence-release` (production) verifies the production adjudication
     receipt in the same audit chain, the operator's activation evidence
     (approved SHA, hosted run id, activation strictly between the
     deliver-runtime and health-verify PASS receipts so the health proof is
     provably about the activated runtime, every supervised service online
     on the approved release tree), then ownership, drain, accounting,
     readiness, exact exception/disposition residue — and only then releases
     the maintenance admission fence.
6. **Preserved safeguards.** Maintenance ownership (revision + token, FOR
   UPDATE), atomic transactions with row-version CAS, backup freshness and
   dump verification, worker/ingress drain, current broker exposure checks
   (plan accounts prove zero open positions and zero working orders), runtime
   verification (staged authenticated release + retained predecessor) and the
   mandatory risk controls are all preserved and extended to the new ledgers.

## Exact deployment procedure

1. Merge this revision to `main` and let the required CI, the Hosted Runtime
   Build (`hosted-runtime-build.yml`) and the full disposable-PostgreSQL
   maintenance rehearsal (`production-maintenance-rehearsal.yml`, which now
   also rehearses the REAL production path end-to-end) complete green.
2. On the VPS, stage the authenticated runtime for the certified main SHA from
   the hosted build artifacts (existing `stage-authenticated-runtime.py`
   procedure). The predecessor release must remain installed.
3. Trigger the protected `production-maintenance` GitHub workflow with the
   certified SHA, the hosted run id and the operator label. The workflow
   re-verifies the exact revision, the retained runtime artifacts, the green
   required CI and the successful exact-revision rehearsal, then emits the
   authorized operator package with the exact phase commands.
4. Execute `docs/runbooks/production-maintenance-phase-commands.template`
   (rendered by the workflow) on the host, in order: backup, drain,
   fence-acquire, fresh plans, preview, apply (no-fill disposition), accounting
   verification, rollback verification, runtime delivery, the PM2 cutover with
   the machine-recorded activation evidence, health probes, and the production
   fence release.
5. After the fence is released, the OWNER manually starts DEMO and/or LIVE
   trading sessions from the application. Trading activation is never
   automated, never part of any workflow, and remains an explicit owner
   action; the database admission triggers keep enforcing this.

Rollback remains the documented explicit operator action: restore the
predecessor release, restore the database from the recorded dump if needed,
retain the full audit chain, and record the rollback.

## Evidence

- `production-maintenance-rehearsal.yml` runs the complete phase machine twice
  on disposable PostgreSQL: the synthetic fill-booking rehearsal (unchanged)
  and the full production-mode rehearsal — fence-held session-activation
  refusal, tampered-settlement joint rollback (nothing changed), 248
  observations + 3 settlements + 248 dispositions with zero local fills,
  accounting invariants including the disposition ledger, missing/stale/
  wrong-source/offline-service activation refusals, fence release, concurrent
  DEMO/LIVE session activation proof, and final state verification — with the
  immutable audit chain verified INTACT for both runs.
- Unit tests cover the activation-evidence verifier and the production
  context contract; the order state machine spec covers the new terminal
  status; the settlement and native-repair transaction cores keep their
  real-PostgreSQL integration suites.

## Honest limits

- The ten historical exceptions stay unresolved by evidence: they remain
  `RECONCILIATION_PENDING`, preserved (never deleted, never fabricated) and
  exactly accounted. Resolving them requires complete provider history that
  the repository does not hold.
- The closure observations prove the PROVIDER closed each position; they do
  not and cannot prove which local request caused the closure. The
  classification records this honestly, which is precisely why no fill is
  booked.
- Production activation evidence is operator-recorded from the live
  supervision state; the orchestrator verifies its internal consistency and
  its binding to the audit chain, the approved revision and the release tree,
  and fails closed on any mismatch.
