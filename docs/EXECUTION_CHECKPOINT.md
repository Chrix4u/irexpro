# iRexPro execution checkpoint — 2026-12-04

## Repository and runtime
- Canonical repository: `Chrix4u/irexpro`.
- Main candidate observed: `55cad63f9c47a98fe55d424f7460aa234b6abd6d`.
- Exact-main staging release gate fails closed because this candidate is not associated with a merged PR; Release Security passed.
- VPS staging worktree remains at `975eb2e71b9ad45e866b4519d04765f5ff7d6167`. It is not aligned with current main; no deployment or restart performed.

## Model evaluation
- Fresh 30-day owner DEMO evaluation used a PostgreSQL repeatable-read, read-only transaction, actual broker settlements, signed commission/swap, ex-ante risk and full-day chronological purging.
- Realized net expectancy remains negative despite a positive raw forecast mean. Shadow calibration modestly reduces forecast error but does not make the strategy profitable or qualify execution promotion.
- Reversal routes remain negative after costs. Trend Continuation is a small, near-flat cohort and is not a qualified edge.
- Weak-reversal advisory has false positives on actual winners; do not convert it into a hard entry veto.
- No model weights, broker orders, stops, lot sizes, strategy execution settings or LIVE authority were changed.

## Verification
- Node research regression tests: 23/23 passed.
- Python AI-engine pytest: unavailable because pytest is not installed in the VPS runtime; no runtime packages installed.
- Read-only DB aggregate: no ACTIVE session rows observed, but historical LIVE order/trade records and unresolved DEMO reconciliation-pending orders exist. Aggregate status is not proof of broker-side flatness.

## Blockers and next tasks
1. Reconcile uncertain DEMO orders and verify broker-native positions with exact account scope.
2. Complete durable atomic maintenance admission/final-dispatch drain (#918, coordinated with #917).
3. Expand model evaluation by instrument, side, session and independent time fold; preserve prospective holdouts and after-cost economics.
4. Re-establish PR-backed main provenance, run exact-head CI, then prepare a guarded staging candidate only after runtime identity and quiescence are proven.

No deployment, PM2 restart, order replay, broker risk change or production data mutation was performed.


## Owner rollout direction — 2026-12-04
- Target: production-ready controlled pilot with a small invited customer cohort before broad rollout.
- Do not disable existing LIVE flag, broker connections, models, strategies or trading capabilities as a precautionary shortcut; no trading configuration change is authorized by this instruction.
- Build once and verify/deploy the same immutable release (source commit, image/build digest, model artifacts, API contract and migrations) to pilot. Only environment secrets, tenant/account credentials, entitlements and explicit account risk profiles vary.
- Preserve broker certification, final-dispatch, risk, reconciliation and tenant-isolation safeguards. Improve them; do not bypass them. Certification remains provider-route-specific.
- Pilot readiness requires exact-head CI/provenance, runtime identity, migration compatibility, atomic maintenance admission/drain, broker-native uncertain-order reconciliation, per-tenant isolation, security/privacy, monitoring/alerts, backups/restore, rollback and support runbooks.
- No LIVE flag or other configuration was changed in response to this direction.
