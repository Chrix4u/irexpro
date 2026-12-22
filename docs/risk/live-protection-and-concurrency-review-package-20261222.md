# LIVE Policy Review Package — Daily-Loss Protection Reset & Concurrent Positions

**Date:** 2026-12-22
**Nature:** NON-EXECUTING design and review package. Nothing in this document is
activated, implemented for LIVE, or deployable by this pull request. No LIVE
policy change is made and no real-money trading is resumed. The authorized human
engineering team must independently assess these designs, their financial
implications, security requirements and applicable risk-management policies
before ANY of them is implemented or approved.
**Baseline:** deployed release `e0dae426` (current production LIVE behavior stays
exactly as-is until a reviewed, explicitly approved, protected release says
otherwise).

---

## Part I — Investigation: why the deployed multi-position functionality is
not effective on the owner's Pepperstone LIVE account

### Verified findings (traced in the deployed code)

1. **The general risk profile "3 open trades" is compatibility-only.**
   `RiskProfile.maxOpenTrades` (default 3) is a legacy column; neither the risk
   engine nor any other layer enforces it
   (`risk-response.mapper.ts` strips it from the public profile; the risk
   engine's active checks are exposure, loss, drawdown, margin). It never
   granted LIVE concurrency.

2. **The deployed allocation code supports up to five concurrent positions —
   but only through an approved account-scoped LIVE policy.**
   In `allocation.service.ts` (§6.7), the effective capacity is
   `approvedLivePolicy?.maxConcurrentPositions ?? PEPPERSTONE_LIVE_PILOT_MAX_CONCURRENT_POSITIONS`,
   clamped by `LIVE_CONCURRENT_POSITIONS_CEILING = 5`. The multi-capacity path
   (deduplicated combined exposure across local allocations, counted provider
   snapshots and unfinished broker orders) activates only when the resolved
   approved policy sets `maxConcurrentPositions > 1`.

3. **No account-specific approved LIVE risk policy exists for the owner's
   account.** `risk_profiles.approved_live_risk_policy` is absent, so
   `resolveApprovedLiveExecutionPolicy` returns null and the capacity falls
   back to the certified single-position pilot (`= 1`).

4. **Effective LIVE fallback = exactly one position.** With capacity 1, any
   existing open/pending/in-flight commitment makes the next evaluation fail
   closed with `ALLOCATION_LIVE_MICRO_ONE_POSITION` ("Pepperstone LIVE micro
   account allows only one open/pending/in-flight position"). This is the
   code that blocked the 13 evaluations on 2026-12-21.

5. **The authorization workflow that is missing.** Widening concurrency above
   1 is exclusively the independently reviewed `ADMIN_REVIEW` approval path
   (release-gated, `liveRiskProposalFingerprint` v2-concurrency-pinned,
   busy-state-checked: no open sessions/trades/orders at approval time).
   Owner self-service is structurally confined to the certified envelope —
   `risk.service.ts` rejects any owner proposal with
   `maxConcurrentPositions > ceiling.maxConcurrentPositions` ("Selected
   settings exceed current platform, profile or verified broker limits").

### Conclusion

The deployed multi-position functionality is not effective on the LIVE account
because the **account-specific approved LIVE risk policy that would raise
`maxConcurrentPositions` above the certified 1 does not exist** — not because
the code, the broker, or the general profile lacks capacity. The remedy is not
a code change on this branch: it is the reviewed approval recorded through the
ADMIN_REVIEW path (the exact mechanism shipped in PR #1071 and certified in the
2026-12-16/17 independent review).

### How the owner observes this today (new investigation surface)

`GET /api/v1/trading/daily-loss/protection-status` now reports, for LIVE
accounts: `concurrentPositionAuthority = { authority:
'CERTIFIED_SINGLE_POSITION_FALLBACK', effectiveCapacity: 1,
effectiveBlockingCode: 'ALLOCATION_LIVE_MICRO_ONE_POSITION', missingApproval:
'No account-specific approved LIVE risk policy exists…' }` — and for accounts
with a resolvable approved policy: `authority: 'APPROVED_LIVE_POLICY'` with the
approved capacity. A stale approved policy reports honestly as stale
(fail-closed capacity 1, "revoke or re-approve").

---

## Part II — LIVE daily-loss protection reset (design, NOT implemented)

The owner requested: *Reset & Resume Trading — reset the protection period and
immediately resume automated trading upon explicit authorization*, for LIVE
real-money accounts. The DEMO variant is implemented and validated
(`docs/risk/daily-loss-protection-owner-workflow.md`). The LIVE variant is
**refused fail-closed in this release** and would require, at minimum, all of
the following to be independently reviewed and approved first:

1. **Reviewed guard treatment of the reset window.** The deployed LIVE
   allocation guard charges the gross realised loss since the PostgreSQL allocation-day boundary and is
   **reset-blind**: `ALLOCATION_LIVE_MICRO_DAILY_LOSS` would keep blocking new
   LIVE entries after a reset unless the reviewed design changes what the guard
   measures (e.g. a reviewed reset-window bound). Any such change is a material
   LIVE risk-control modification and must go through its own protected
   release with regression evidence — it must never be smuggled in through the
   workflow layer.
2. **Broker reconciliation proof at reset time.** No open/pending/in-flight
   exposure may be masked by the reset: the same counted-identity evidence the
   multi-position gate uses (provider-observed snapshots, unfinished orders,
   mirror proofs) must be proven at the reset instant, before authority
   resumes.
3. **Explicit, per-account reviewed approval record** with the same
   properties as the approved LIVE policy path (fingerprint-pinned,
   revision-bound, revocable, fail-closed on drift) — created only through the
   reviewed ADMIN_REVIEW path, never owner self-service, never a default.
4. **Audit + rollback evidence** published before activation: the refusal
   action (`RISK_PROTECTION_RESET_REFUSED_LIVE_UNAPPROVED`) already records the
   attempted LIVE resets; the activation release must add the approval
   lineage, a rehearsed rollback, and post-deployment monitoring hooks.
5. **Frequency and standing-risk limits** for LIVE resets (the DEMO design
   allows repeated same-day resets as explicit authorizations; a reviewed LIVE
   design must state its own bound and rationale).

Until every item above is reviewed and approved in a protected release, the
current LIVE behavior stands: **Keep Protection works (durable
acknowledgement); Reset & Resume is disabled for LIVE with the outstanding
requirements displayed; historical losses are always preserved.**

---

## Part III — LIVE up-to-five concurrent positions (status and path)

The owner also requires support for up to five concurrent positions on both
account types.

- **DEMO:** no fixed count is introduced by design — concurrency is bounded by
  the explicit capital budget, margin sufficiency and concentration caps.
  Scenarios 1..5 are validated in
  `apps/api/src/modules/execution/services/allocation-demo-concurrent-scenarios.spec.ts`
  (combined exposure across open/pending/in-flight, available margin, pending
  orders, duplicate signals, correlated instruments, broker reconciliation
  release/hold, and the proof that the DEMO path never consults LIVE
  admission evidence).
- **LIVE:** the full mechanism already exists, is deployed, independently
  reviewed (2026-12-16/17 series) and regression-tested
  (`allocation-live-concurrent-positions.spec.ts`, classes 1–8, plus the
  PostgreSQL integration proof). What is missing is exclusively the
  **account-specific approved LIVE risk policy** (Part I). Once the owner's
  proposal (with `maxConcurrentPositions` 1..5, currency exposure limits and
  explicit acknowledgement) is approved through the ADMIN_REVIEW path, the
  deployed gate takes effect with no code change on this branch.

### Standing production approval requirements (live checklist)

| # | Requirement | Status |
| --- | --- | --- |
| 1 | Owner proposal with `maxConcurrentPositions` (1..5), exposure reduce/block limits, explicit acknowledgement | Not yet submitted/approved for this account |
| 2 | ADMIN_REVIEW approval record (fingerprint-pinned, revision-bound) | Absent — root cause of the 13 blocks |
| 3 | Busy-state check at approval (no open sessions/trades/orders) | Mechanism deployed; blocked only by #2 |
| 4 | Reviewed LIVE protection-reset design (Part II items 1–5) | Not started — refused fail-closed |
| 5 | Protected release + rollback rehearsal + post-deploy monitoring for any LIVE change | Required before any activation |
