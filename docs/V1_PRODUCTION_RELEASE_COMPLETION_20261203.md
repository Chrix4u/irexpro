# V1 Production Release Completion — Independent Source Certification (2026-12-03)

Independent repository-side certification of the GitHub-first production
release completion for the iRexPro V1 platform. This document certifies the
SOURCE and its CI-verified behaviour only. It does not certify production
execution, does not authorize any broker action, and does not release any
maintenance fence.

## 1. Certified revision

| Item | Value |
| --- | --- |
| Branch | `ops/production-maintenance-release-20261203` (PR #935) |
| Base | certified main `96201f06` (V1 concurrent account authority + accounting qualification) |
| Certified source head | `53b97df4` (code head; documentation commits on top do not alter code) |
| CI at `53b97df4` | 15 check runs: 13 success, 2 skipped (non-applicable), 0 failing — including Required CI Gate (full API/web suites), Hosted Runtime Build Candidate (signed provenance), Release Security, Deployment Script Safety, CodeQL (0 new alerts) and the complete Production Maintenance Rehearsal |

## 2. Requirements traceability

| # | Requirement | Evidence (all on the certified head) | Verified |
| --- | --- | --- | --- |
| 1 | Review existing deployment workflows and maintenance scripts | Survey in `docs/EXECUTION_BACKLOG.md` (2026-12-03 section) covering the hosted runtime build, authenticated delivery fetch/stage/ABI preflight, maintenance admission barrier, strict drain audit, schema-5 native planner + transaction core, historical settlement core, staging/rollback scripts, VPS ops control; confirmed no self-hosted runner registered and no SSH private key secret in GitHub | Yes |
| 2 | Controlled, protected production maintenance workflow with explicit operator approval | `.github/workflows/production-maintenance.yml` + protected environment `production-maintenance` (required reviewer Chrix4u, protected branches only, created via the owner token and verified through the API) + exact confirmation string gate + input shell-injection hardening (env-routed inputs, label format validation before any sed use) | Yes |
| 3 | Complete accounting adjudication tooling for the 258 unresolved orders and three incomplete settlements | `scripts/deployment/production-maintenance-orchestrator.cjs` phases `adjudicate-preview`/`adjudicate-apply` composing the existing reviewed cores; `scripts/deployment/plan-historical-settlement-repair.cjs` (read-only three-settlement plan producer from live authenticated native history, self-validated before writing); counts 248/10/3 enforced by both preview and accounting phases | Yes |
| 4 | Read-only previews, exact broker-evidence validation, transactional repairs, immutable audit receipts, rollback safeguards | Preview is provably read-only (validate-only); repairs run inside the reviewed transaction cores (fence ownership, drain, exact cohort/identity/row-version premises, atomic commit, readback); hash-chained append-only 0600 receipts with `wx` creation and `--verify-audit`; apply bound to the previewed plan digest (swap refusal proven in CI); `rollback-verify` phase is REQUIRED before repairs and before release (restorable dump digest/size, retained predecessor release, intact chain) | Yes |
| 5 | Automated verification: backup freshness, worker drainage, fence ownership, accounting integrity | `scripts/deployment/maintenance-verify.cjs` — five fail-closed domains with self-tests; descriptor-bound private file IO (no check-then-read races; CodeQL clean) | Yes |
| 6 | Authenticated hosted runtime delivery using the certified main revision | `deliver-runtime` phase verifies the staged `AUTHENTICATED_STAGED_NOT_ACTIVATED` release + retained predecessor for the exact certified SHA; the hosted runtime build for the merged main head produces the signed manifest the existing `fetch-verified-runtime-delivery.py` / `stage-authenticated-runtime.py` / `verify-target-runtime-abi.py` chain consumes; the protected workflow re-verifies run identity, artifact retention and rehearsal success before authorizing | Yes |
| 7 | Post-deployment health verification and independent DEMO/LIVE account readiness checks | `health-verify` phase + readiness domain: five service probes must be 200 and DEMO and LIVE account types are checked independently (connected, verified credentials, no active sessions); `fence-release` re-proves fence-not-held, drain zeros and both account types after release | Yes |
| 8 | Test the entire workflow against disposable PostgreSQL and simulated production environments | `.github/workflows/production-maintenance-rehearsal.yml` — full window on a disposable PostgreSQL 16 service with 258 synthetic orders (248 candidates + 10 exceptions incl. the 3 settlement targets), DEMO + LIVE accounts, fence, backup manifests, worker/ingress states, staged + predecessor releases; the certified-head run completed green with audit chain INTACT and all fourteen phase receipts, including eight negative proofs (stale backup HOLD, running worker HOLD, premature release refusal, tampered plan refusal with zero database change, replayed apply refusal, readiness HOLD while fenced, wrong owner token failure with recovery, tampered audit chain detection) | Yes |
| 9 | Push all corrections, run CI/CD, complete independent source certification | Branch pushed (7515eed2 → ee2a921f → 2e31305c → ab755322 → 53b97df4, each iteration fixing CI-proven defects: backup recording plausibility, TypeORM username mapping, the core's real tamper refusal code, TOCTOU descriptor binding, rollback-readiness gating and dumpPath verdict); final code head fully green; this document completes the certification | Yes |
| 10 | Document the exact authorized operator actions | `docs/runbooks/production-maintenance-release-20261203.md` + `docs/runbooks/production-maintenance-phase-commands.template` (rendered per-window by the protected workflow into the authorized operator package artifact) | Yes |

## 3. Defects found and fixed during certification (honest record)

1. Fresh rehearsal manifests recorded a future timestamp and were correctly
   rejected by the plausibility guard — fixture timing corrected.
2. The repair DataSource silently fell back to the OS user (TypeORM expects
   `username`, the shared config exposes the pg Client's `user`) — explicit
   mapping added; all pg-Client phases were unaffected.
3. The rehearsal asserted a tamper-refusal label the transaction core never
   produces — corrected to the core's real `APPROVED_DIGEST_CHANGED`.
4. CodeQL identified four check-then-read file system races in the new
   tooling — all IO is now descriptor-bound (open once, fstat the
   descriptor, read the descriptor); exclusive creation relies on `wx`
   alone.
5. The rehearsal exposed that `verifyBackupFreshness` omitted the dump path
   from its verdict (rollback-verify could never pass) and that the phase
   machine allowed repairs and release without a PASS rollback-verify
   receipt — both fixed; rollback readiness is now mandatory before repairs
   and before release, proven by unit tests and the green rehearsal.

## 4. Security posture

- No credentials, tokens, account identifiers or monetary values appear in
  any workflow, receipt, log or artifact; the fence token is stored only in
  a 0600 file on the host and appears in receipts solely as a digest.
- All workflow dispatch inputs are validated and routed through environment
  variables; no input is interpolated into a shell command.
- Private files (plans, manifests, contexts, receipts, tokens) are created
  0600 in 0700 directories and read through descriptor-bound privacy checks.
- The protected environment gate cannot be bypassed from the repository
  side; GitHub holds no VPS credentials.

## 5. Explicitly NOT certified / NOT claimed

- Production execution of the maintenance window: the current production
  maintenance fence (revision 2, held since the certified main migration)
  was not touched; no production database row, runtime or broker state was
  modified from this work.
- The ten preserved exception orders remain `RECONCILIATION_PENDING` by
  design until their disposition is separately proven; no fill is fabricated.
- Trading activation: no DEMO or LIVE session starts automatically, from
  this source or any workflow; session start remains a manual owner action.
- VPS-side actions (backup execution, worker drain, runtime cutover,
  health probes) are documented and authorized but executed by the operator
  on the host; their evidence returns through the audit chain.
- The 248 candidate repairs remain subject to the operator's fresh private
  plans inside the window; this certification covers the tooling and its
  CI-proven behaviour, not any specific production booking.

## 6. CI evidence (certified head 53b97df4)

- Required CI Gate: success (full API/web suites)
- Hosted Runtime Build Candidate: success (node + AI candidates, bound
  manifest, packaged-schema rehearsal, provenance attestation)
- Production Maintenance Rehearsal: success — run 47137333450, artifact
  `production-maintenance-rehearsal-evidence-53b97df4…` containing the
  fourteen-receipt INTACT audit chain, all phase verdicts and all eight
  negative proofs
- Release Security / Deployment Script Safety / CodeQL Static Analysis:
  success (0 new alerts)

Certified by independent source review on 2026-12-03.
