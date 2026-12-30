# Subsequent release baseline review

Status: review-only preflight; not a deployer, fence release, or production authorization.

The first historical reconciliation window is a one-time operation. Its operator package must not be replayed on a database that already has the historical dispositions and settlement receipts. Counts in that package are not a standing instruction to mutate the database.

## Preflight from a reviewed source checkout

1. Verify the protected workflow authorization and the exact candidate's signed runtime delivery, installation receipt, packaged layout and current main revision. These are independent prerequisites, not supplied by this tool.
2. Obtain the exact reviewed baseline counts for terminal historical dispositions, settlement receipts, and preserved unresolved exceptions from the operator's authenticated evidence. Do not infer them from a generic historical template.
3. Use the approved private configuration and run the reviewed source's read-only preflight against the candidate. Do not print or commit the configuration.

```sh
node scripts/deployment/verify-subsequent-release-baseline.cjs --self-test
node scripts/deployment/verify-subsequent-release-baseline.cjs "$CERTIFIED" "$APPROVED_SHA" "$HOSTED_RUN_ID" "$EXPECTED_DISPOSITIONS" "$EXPECTED_SETTLEMENTS" "$EXPECTED_EXCEPTIONS"
```

The script reads the full migration identity ledger and existing accounting evidence in one repeatable-read read-only transaction, using the existing verifier and strict ledger contract. Any unexpected pending migration, mismatched observation/disposition count, settlement mismatch, unresolved residue mismatch or missing accounting integrity returns HOLD. A successful result is an observational preflight only; it neither proves quiescence nor grants authority for service changes.

## Remaining operator review

- Obtain a fresh private database backup and independently verify full isolated restoration, migration identities and critical ledger row counts. A readable archive TOC alone is not a verified restore. If the application role cannot create databases, the DBA provisions an isolated restore target with only the needed privileges; do not grant the application role global database creation rights.
- Confirm the exact candidate's private configuration/model compatibility and the predecessor's rollback compatibility. Retain the real predecessor and backup.
- Require a reviewed, protected subsequent-release maintenance package bound to the exact candidate and independently approved baseline. It must preserve the existing maintenance ownership, quiescence, immutable receipts, measured service activation and health gates. It must not run the original historical repair or change risk/trading authority.
- The production supervisor executes the separately reviewed cutover procedure. A HOLD or missing proof stops execution. Do not invent audit receipts, change historical counts to obtain a PASS, or use this script as a substitute for the maintenance orchestrator.
- Trading activation is exclusively manual by the authorized owner; this preflight never places or changes orders or starts sessions.

## Proposed subsequent-release orchestrator contract

The initial-window sequence remains the default. A separately reviewed subsequent-release operator context sets `subsequentRelease: true` and requires `--subsequent-release` on every invocation (including audit inspection). The context is immutable within its new audit directory. Supply the independently reviewed historical disposition, settlement and exception counts in the existing `adjudication` fields; no historical plan directory is needed. Require an explicit backup database and freshness bound at most 240 minutes.

The proposed sequence is `preverify -> backup -> drain -> fence-acquire -> rollback-verify -> migrate-apply -> baseline-verify -> accounting-verify -> deliver-runtime -> health-verify -> fence-release`. The baseline is measured anew in a repeatable-read read-only transaction under the current fence, with exact compiled migration identities and preserved accounting counts. Release rechecks the baseline under the existing transactional locks and requires current-window activation and health evidence. Historical adjudication phases are rejected in this mode, and old audit receipts cannot stand in for current-window proofs. The same backup manifest is pinned throughout the window, its actual dump hash is checked at rollback verification and release, and freshness is rechecked before remaining phases.

The proposed protected `Production Maintenance (Protected)` workflow now offers `maintenance-kind=subsequent-release` with explicit independently reviewed disposition, exception and settlement counts and the exact ordered pending-migration JSON list. It retains the same protected environment and exact-main release checks and requires a successful subsequent-window rehearsal step on the exact main push, in addition to Release Security. The rendered subsequent template requires independent private configuration/model review, actual restore evidence, the current backup and predecessor, a new audit window, and measured drain and activation/health evidence. The original initial template remains unchanged. After merge, exact-main certification and independent protected approval are still required; a passing PR is not authorization to execute production cutover. Do not use the original initial-reconciliation operator package for this sequence. No trading session is started by the orchestrator.

## Restarting a window after a schema HOLD

1. **Retain the failed window.** Record the failed phase, the predecessor
   revision, and whether rollback restored the four supervised services.
   Leave a held admission fence intact. Healthy predecessor HTTP probes
   do not establish that trading admission is open or that a failed
   candidate can be retried.
2. **Rehearse the corrected migration.** From a private restored snapshot,
   compare the existing objects and migration ledger separately. Exercise
   the known legacy shape and a clean schema; verify the exact pending
   migration names, expected columns, constraints, indexes, and triggers.
   Confirm the legacy approvals table is empty before relying on an
   empty-table migration rehearsal. If the evidence differs, stop for
   review. Do not drop a production table or insert a ledger entry to
   make the pending list match.
3. **Certify the revision that will actually run.** Confirm Hosted Runtime
   Build Candidate is a successful **push** on `main` for the exact SHA
   and that its signed artifacts are retained; separately verify the
   exact-main maintenance rehearsal, Release Security, and staging gate.
   A provenance-only merge can have no relevant path changes from its
   first parent and therefore produce no hosted build. An earlier SHA's
   artifact or a manually dispatched build is not an equivalent. Use a
   reviewed follow-up change with applicable paths and obtain a new
   protected approval; never substitute the older authorization.
4. **Adopt only a proven fence.** With the same independently reviewed
   operator identity and genuine private token record from the failed
   window, set `EXISTING_FENCE_TOKEN_FILE` in the authorized subsequent
   package. The orchestrator must verify the token, revision, and operator
   against the database before continuing. Do not print or copy the token
   into tickets or logs. If the token is missing, its ownership cannot be
   proven, or the database fence differs, stop for operator recovery.
   Create a fresh private audit directory and context; do not reuse the
   aborted phase receipts as proof for the new candidate. Check actual
   file modes, including inherited ACLs, before starting the drain.
5. **Measure and verify.** Hold the shared host deployment lock; confirm a
   fresh, matching isolated restore and the actual predecessor's service
   paths and overrides. Run the approved phases in order. Recheck the
   database and all four service paths and health before the orchestrator
   releases its verified fence. Do not start a trading session, change
   safeguards, or alter broker positions as part of recovery.


### Routine updates without ending user sessions

For a subsequent release with an exact, fully applied migration ledger, the
operator package defaults to the session-preserving admission policy. It verifies
the predecessor runtime and fences new exposure and session activation **before**
workers are stopped. Existing protection and reconciliation workers remain online
while open or uncertain exposure drains naturally. A HOLD is not permission to
force-close a position, terminate an owner session, stop protection, or fabricate
a broker readback. Verify broker-native flatness using independent read-only evidence
before executing the reviewed stop/switch procedure.

Durable ACTIVE session identity, connection, mode and authority generation are
recorded as private hashes at fence acquisition and rechecked at drain, health
and locked release. Session removal by an owner is permitted; a new or altered
ACTIVE session is not. Previously paused or ended sessions are never activated by
maintenance. Idle disconnected accounts do not prevent readiness solely because
they have no connected broker; active broker bindings still require proof.
No-schema-change legacy predecessors are eligible only after exact predecessor
runtime and migration-ledger proof. Initial historical reconciliation and any
schema-changing release retain the stricter maintenance policy. A prolonged
exposure HOLD retains the predecessor protection runtime; the reviewed abort/
rollback procedure remains required to reopen admission if a window is abandoned.
This is session continuity with a bounded flat-exposure cutover, not a certified
zero-downtime handoff of open positions.
