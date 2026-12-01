# Hosted runtime source-advancing rehearsal contract (2026-12-01)

Applies to the `Hosted Runtime Build Candidate` workflow and
`scripts/deployment/rehearse-packaged-schema.sh` after main advanced beyond
the deployed predecessor with #914 (`c475a9ead549520006d8c773336fe29940776496`).

## Why the invariant changed

The legacy rollback rehearsal originally required the candidate to be
byte-identical to the deployed predecessor `975eb2e71b9ad45e866b4519d04765f5ff7d6167`
in `pnpm-lock.yaml`, `services/ai-engine` and the migration tree. That
artifact-transition-era invariant could only hold while main carried no
source changes. #914 legitimately advanced the source: reviewed security
lockfile overrides (engine.io 6.6.12, cross-spawn 7.1.0) and one appended
migration (`1796155200000-AddAccountLiveRiskPolicyProposal`). The strict
equality therefore failed the main hosted build (run 46686611467) without
identifying a genuine defect.

## The contract now

`scripts/deployment/verify-legacy-source-contract.py` is the single source
of truth, invoked by both the workflow's legacy fetch step and the packaged
schema rehearsal. The mode is a reviewed workflow constant
(`LEGACY_DRIFT_MODE`), never a per-run input:

- `strict` — byte-identical lockfile, AI-engine source and migration tree.
  Correct for pure-artifact candidates.
- `source-advancing` — the deployed predecessor's AI-engine source must
  still be byte-identical (the rollback fixture reuses the candidate's
  hosted AI package), and every deployed migration file must exist
  unchanged at the same path in the candidate, which may only append new
  migrations. The dependency lockfile may intentionally diverge for
  reviewed security overrides; the divergence is recorded in the evidence
  file (`legacy_lockfile_identical=diverged-allowed`).

Evidence lines: `legacy_contract_mode`, `legacy_ai_engine_identical=PASS`,
`legacy_migration_prefix_contract=PASS`, plus the per-file
`legacy_migration_appended=` records.

The packaged rehearsal's migration verification is forward-compatible in
the same direction: a rebuilt predecessor accepts a ledger that contains
appended candidate-era migrations (every migration the predecessor knows
must be recorded; none pending), while the `PACKAGED_MIGRATIONS`
fingerprint still pins the exact ledger state so install, restore and
rollback comparisons remain exact.

## Operational consequence for the next cutover

Unlike the #910-era plan, the candidate now carries exactly one appended,
purely additive migration: `1796155200000` adds nullable `jsonb` columns
`trading.risk_profiles.approved_live_risk_policy` and
`trading.capital_budgets.live_risk_policy_proposal`. A cutover to this
candidate must apply and verify this migration as an explicit reviewed
step (it is not part of a runtime swap). Applying it while the legacy
runtime is still active is safe: the legacy entities do not reference the
new columns, and the columns are nullable with no data rewrite. The legacy
runtime also remains a valid rollback after the migration is applied
(additive columns do not affect legacy reads or writes).

## Verified for the exact main revision

- Full 83-migration chain (including `1796155200000`) installs cleanly on
  a real PostgreSQL instance; both new columns exist with the declared
  jsonb type and nullability.
- The deployed predecessor's migration inventory (85 files, 82 runtime
  migrations plus fixtures) is an unchanged prefix of the candidate tree;
  exactly one file is appended.
- `services/ai-engine` is byte-identical between the deployed predecessor
  and the candidate.

## Post-merge rehearsal correction

Exact-main run 46695536879 failed after restoring the 82-migration predecessor schema: candidate verification ran before the new migration. The corrected sequence verifies the restored predecessor, boots its services, applies only the candidate's verified append-only suffix, compares its ledger to a fresh candidate install, backs up/restores the upgraded fixture, then rehearses predecessor rollback against the upgraded database and verifies candidate recovery. The dedicated PR branch explicitly exercises the deployed predecessor, rather than skipping this main-only branch. This is synthetic hosted evidence, not production backup restoration or deployment approval.
