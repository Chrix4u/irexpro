# LIVE dynamic lot cap implementation plan

**Goal:** Pepperstone USD LIVE sizes at or below the signal, with unchanged defaults and an explicitly authorized per-order maximum up to 10 lots.
**Scope:** No changes to DEMO product policies, daily loss, margin, exposure, position count, existing saved settings, or live order execution during verification.

- [x] Test policy bounds, legacy serialization/fingerprints, larger limits and account/revision isolation. Persist only explicitly raised limits in existing account policy JSON; bind the field to consent and apply it on the same logical account.
- [x] Apply the resolved cap in exact-decimal sizing, risk evaluation, allocation and final dispatch. A raised account-specific lot ceiling replaces only the legacy generic lot-size cap for this account. Keep the other risk and broker checks.
- [x] Display the active cap and confirm owner authorization by receipt and GET readback. No automatic session start.
- [x] Rehearse with mock broker/account state, including downsize, affordability, invalid/stale authority and existing defaults. No real order requests.

**Rollback:** The predecessor cannot open orders above 1 lot. Stop sessions and reconcile open positions, pending orders and grants before cutover/rollback; do not downgrade while larger orders remain unfinished. Returning to the baseline cap requires a fresh owner authorization. No schema migration.

## Acceptance and rollout

1. Run the API sizing, policy, concurrent allocation, final-dispatch, and historical sizing evidence suites against an isolated checkout. There must be no broker order transport or LIVE credentials in the fixture.
2. Replay a high-equity USD fixture with an exact account policy and unchanged stop. Verify 0.01, 0.10, 4 and 10 lots, and that a broker margin limit can select 4.37 on a 0.01 grid. Re-run without the approved policy and expect a limit of at most 1.00. Re-run with bad account scope or revision and verify no extended grant is committed.
3. On a protected, non-production deployment, verify the policy screen exposes the active cap separately from preferred lots. A draft is not authority. The owner confirmation and readback must agree on the cap and revision. Use a simulated broker account that exercises the LIVE policy without real-money order transport.
4. Before any rollout, require exact-head hosted CI and a protected release review. Do not opt any account in on deployment. This change does not make strategies emit larger signals; their existing caps continue to apply.
