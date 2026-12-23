# LIVE Concurrent-Position Policy — Release & Rollback Runbook (2026-12-16)


> Historical release record. The routine owner flow now authorizes positions 1–5
> through **Trade → LIVE risk policy settings → Authorize & save settings**.
> The owner must confirm the exact settings while trading is stopped and the
> broker account is verified flat. The new limit is persisted immediately; no
> session starts and no order is submitted. Existing drafts do not activate
> unless the owner explicitly authorizes them. The pinned admin steps below
> describe the legacy independent-review path, not routine owner changes.

**Candidate branch:** `policy/live-concurrent-positions`
**Series base:** `4384a86e` (`Merge pull request #1058 ...` — verified main)
**Status:** release candidate for independent risk policy review and operator
approval. **No production deployment, no LIVE activation, no order placement
and no data write has occurred.** The current LIVE session and existing open
positions are untouched by this series (the allocation gate only governs NEW
allocations).

> Read with `docs/security/live-concurrent-position-policy-review-20261216.md`
> (the independent review package). This runbook is the operator procedure:
> candidate identification, verification, activation of a reviewed capacity,
> and rollback.

---

## 1. What this series changes

- `apps/api/src/modules/execution/services/pepperstone-live-micro-risk.ts` —
  new constants: `PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS = 1` (the
  certified default) and `LIVE_CONCURRENT_POSITIONS_CEILING = 5` (the platform
  ceiling; nothing above 5 is validatable).
- `apps/api/src/modules/risk/account-live-risk-policy.ts` — optional
  `maxConcurrentPositions` on the account LIVE risk policy (normalized 1..5;
  absent = 1), carried through proposals, approvals and resolution; the
  review fingerprint switches to the `v2-concurrency` domain only for a
  capacity above 1 (v1 fingerprints stay byte-identical).
- `apps/api/src/modules/execution/services/allocation.service.ts` — §6.7
  generalized to the reviewed capacity with atomic three-dimension slot
  accounting (local durable count / provider open positions / unfinished
  orders) inside the existing advisory-locked transaction; new typed code
  `ALLOCATION_LIVE_MICRO_POSITION_CAPACITY`; capacity-1 checks kept verbatim;
  an unprovable approved record now surfaces as that typed code instead of an
  unhandled error.
- `apps/api/src/modules/risk/risk.service.ts` — owner self-service cannot
  authorize a capacity above the certified 1 (admin review only).
- `apps/api/src/modules/risk/dto/account-live-risk-policy.dto.ts` — optional
  validated `maxConcurrentPositions` (integer 1..5) on the proposal DTO.
- Specs: `allocation-live-concurrent-positions.spec.ts` (new, five mandatory
  regression classes), `account-live-risk-policy-concurrency.spec.ts` (new),
  `account-live-risk-policy-approval.spec.ts` and
  `account-live-risk-policy.spec.ts` (extended).
- CI: `pepperstone-live-affordable-lots.yml` runs the new suites on PRs
  touching these paths; the full `api-ci.yml` jest run includes them.
- **No database migration** — the capacity lives inside the existing
  `approved_live_risk_policy` / `live_risk_policy_proposal` JSONB columns and
  is additive; legacy records without the field resolve to the certified 1.

## 2. Verification of the exact candidate

```bash
# after fetching the bundle and branch (see the delivery runbook):
git switch policy/live-concurrent-positions
git rev-parse HEAD          # record the exact candidate SHA
pnpm install --frozen-lockfile --filter '@irexpro/api...'
pnpm --filter @irexpro/api exec tsc --noEmit --incremental false -p tsconfig.build.json
pnpm --filter @irexpro/api exec jest \
  src/modules/execution/services/allocation-live-concurrent-positions.spec.ts \
  src/modules/risk/account-live-risk-policy-concurrency.spec.ts \
  src/modules/risk/account-live-risk-policy.spec.ts \
  src/modules/risk/account-live-risk-policy-approval.spec.ts \
  --runInBand --silent --no-coverage
pnpm --filter @irexpro/api exec jest --forceExit   # full suite
# real-PostgreSQL proof (disposable database, CI parity — risk-concurrency.yml):
DB_HOST=... DB_PORT=5432 DB_USER=... DB_PASSWORD=... DB_NAME=irexpro_risk_concurrency \
NODE_ENV=test pnpm --filter @irexpro/api exec jest --config ./test/jest-pg.json --runInBand
```

Local verification of this series: full API suite **7664 passed / 13 skipped
(2 pre-existing skipped suites)**, tsc clean, prettier clean, eslint clean.
The r2 addendum (2026-12-17, `docs/security/…review-20261216.md` §8) replaced
the capacity>1 admission logic with the deduplicated combined-exposure union
(commit `f63e4dd3`); the targeted suite is 28/28. The r3 corrections
(2026-12-17, §9 of the same document) prove snapshot membership from the
provider fetch dispatch instant (`provider_observed_at`) instead of the
accept-time `synced_at` (finding F1) and add the real-PostgreSQL integration
suite (finding F2): targeted suite 33/33, `jest-pg.json` green on PostgreSQL
16.9 AND 18.1 (17 suites / 126 tests each, plus the three fixture databases'
specs on both versions). The candidate was additionally verified on the
simulated PR merge with `main` @ `86855e8f`.

## 3. Activation of a reviewed capacity (operator procedure)

Nothing below is performed by this series; it is the approved production
procedure AFTER the independent risk policy review signs off and the PR is
merged and deployed:

1. **Owner proposal.** The account owner saves the proposal for the exact
   Pepperstone LIVE USD connection with the reviewed limits INCLUDING
   `maxConcurrentPositions: 5` and the explicit risk acknowledgement. Saving a
   proposal changes no execution authority.
2. **Independent review artifacts.** The reviewer records the proposal
   fingerprint displayed by the account policy view and pins it in the release
   environment:
   - `IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED=enabled`
   - `IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT=<64-hex v2-concurrency fingerprint>`
3. **Quiescent-state approval.** The admin approval endpoint is called for the
   exact owner + connection + profile revision. It re-verifies: native
   provider exposure (zero open positions, zero pending orders), fresh
   snapshot, leverage parity, no active session/trades/orders/intents, and the
   pinned fingerprint. On success the approved policy record (revision-bound,
   `authorizationKind: ADMIN_REVIEW`) is persisted. **No session starts.**
4. **Normal trading resumes.** New candidates are admitted up to the reviewed
   capacity under all unchanged protections (margin, budget, per-trade risk,
   daily loss, drawdown, SL/TP, duplicate prevention, freshness,
   reconciliation, kill switch). The owner then starts the trading session
   through the ordinary session flow when desired. NOTE (r3): after deploying
   the r3 candidate, wait for ONE state-reconciliation cycle (≤ 60 s) before
   exercising multi-position admission — the first r3-era counted snapshot
   must land (it carries `provider_observed_at`) before mirror proofs are
   possible; until then multi-position candidates count conservatively
   (some legitimate admissions are deferred, none over-admitted).
5. **Post-activation observation.** Monitor for the new typed rejection
   `ALLOCATION_LIVE_MICRO_POSITION_CAPACITY` (expected at the fifth slot) and
   confirm no `ALLOCATION_LIVE_MICRO_ONE_POSITION` rejections remain while
   the multi-position policy is active.

## 4. Rollback procedure

Two independent levels; neither requires a code revert:

- **Policy rollback (immediate, no deployment):** the owner revokes the
  approved account policy (`revokeAccountLiveRiskPolicy` with the
  return-to-baseline acknowledgement) after ending the session and settling
  positions. The account reverts to the certified single-position baseline.
  Because revocation bumps the profile revision, any stale in-flight sizing
  carrying the old revision fails closed at allocation time (typed, not 500).
- **Code rollback (deployment-level):** revert the merge commit on main and
  redeploy the previous release. The series has **no migration and no data
  format change**; an `approved_live_risk_policy` record that contains
  `maxConcurrentPositions` is simply ignored by the previous code (unknown
  fields in the JSONB policy are not read), and the previous §6.7 enforces the
  single-position pilot again. For a clean downgrade, revoke the policy first
  (level 1), then revert the code.

Emergency stop at any moment: the kill switch (or any material profile edit)
invalidates the approved policy immediately — the next allocation attempt
fails closed with the typed stale/unprovable code.

## 5. Invariants this runbook guarantees

- The certified single-position pilot is the compiled default; capacity above
  1 exists ONLY behind an approved, fingerprint-pinned, revision-bound policy
  record.
- DEMO configuration and strategy/model qualification are untouched.
- No automatic activation: the release gate, the operator pin, quiescent
  broker state and an explicit approval call are all required.
- The existing LIVE session and open positions are never disturbed by the
  code change (the gate only evaluates NEW allocation requests).

### r4 snapshot-evidence prerequisite (2026-12-17)

The counted observation now records exact provider position identities.
Apply additive migration 1796270006000 through the certified maintenance
workflow before delivering the new runtime. Older count-only rows do not
prove membership: the gate counts unresolved overlap separately until a fresh
counted reconciliation observation includes valid IDs. Verify that the
new snapshot column is present and fresh reconciliation generations carry
valid complete ID evidence, without exposing account credentials or enabling
LIVE policy. On rollback, retain the nullable column and evidence; do not
revert migrations as a routine runtime rollback. Existing authorization,
backup, drain, fence and health gates still apply.
