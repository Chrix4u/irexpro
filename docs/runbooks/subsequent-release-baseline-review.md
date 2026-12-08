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

The existing initial-window orchestrator and production workflow are deliberately unchanged by this review-only addition. Subsequent-release operational certification requires a separately implemented and tested package; no cutover is authorized by this document.
