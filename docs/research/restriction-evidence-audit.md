# Restriction evidence audit

This is a local, offline evidence inventory. It neither changes model thresholds
nor imports runtime execution code. It emits no proposed orders, qualification
decisions or execution permission.

Run:

    node --test scripts/research/restriction-evidence-audit.test.cjs
    node scripts/research/restriction-evidence-audit.cjs /private/redacted-decisions.json

Input is an owner-scoped, redacted export of recorded decisions for a fixed,
half-open UTC interval [from, through), with an explicit policyVersion and rows.
Each row has a unique decisionKey, opaque accountScope (owner and broker
connection), accountType, instrument, direction, route, policyVersion,
evaluatedAt, driftState, executionAuthority, outcomeState and blockers.
Optional reliability contains evidenceAccountScopes and bootstrapSampleCount.
Optional shadowOutcome contains the original artifact, source, modifiesExecution,
outcome, policyVersion, instrument, direction, route, observedAt, netRMultiple
and an opaque episodeKey derived from the recorded episode leader identity.

The export must be made under read-only credentials, with verified owner and
account joins. Keep all private exports and report files outside Git.
Identifiers must be redacted consistently within each export.

The audit separates accounts, routes and drift states; counts missing,
unverified and recorded observations; deduplicates episode identities; and
flags conflicting outcomes and unknown reliability provenance. Unknown drift
states and policy mismatches are visible. A historical DEMO-labelled blocker
is counted separately from actual cross-connection evidence.

Recorded OHLC observations are not verified broker executions, and their
coverage may be selective. Episode counts are not independent statistical
samples. Missing outcomes are not evidence of a loss, gain or safe opportunity.
No results from this inventory constitute calibration or model qualification.
The existing production safeguards are unchanged.
