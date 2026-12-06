# V1 operational-domain separation

Status: five implementation increments, read-only diagnostics and admin visibility.
Baseline: eebefa13e94b62e3e7a3da842c2206225c25adca (PR #996 merged).

## Problem

The singleton maintenance admission barrier is a shared write-side safety
control. Existing maintenance verification also combines health, both
account types, historical settlement and global accounting invariants.
A single HOLD does not explain which operational domain has a problem.

Do not equate clearer diagnosis with trading authorization. The current
maintenance barrier and adjudication requirements remain binding. This work
does not close any existing financial exception or release any fence.

## Implemented increment

The pure operationalDomainReport function in
scripts/deployment/operational-domain-report.cjs projects existing readiness
and accounting verifier results into shared, DEMO and LIVE diagnostic
domains. Input is already-collected, sanitized, offline evidence. It has no
database or broker connection and does not generate reconciliation plans.

- Preserve existing verifier status and shared failures.
- Attribute only known account-type readiness codes.
- Surface missing, duplicate or inconsistent account evidence.
- Show historical accounting counts only as reported observations.
  A complete matching partition is arithmetic consistency, not provenance
  or evidence of financial settlement; otherwise attribution is unverified.
- Return no admission verdict or deployment certificate.
- Do not mutate input or existing readiness/accounting verifiers.

Seven synthetic tests cover mixed domain failures, unchanged global HOLD,
inconsistent partitions, global integrity failures, invalid account
observations, missing evidence and the distinction between a passing
validator and authorization. CI runs the suite with pure maintenance tests.

## Account identity consistency increment

The account-ownership-diagnostics module checks explicit connection and user
identity, plus optional trade-to-session and order-to-trade links. The model
comes from the BrokerConnection, TradingSession, Trade and Order entities.
It refuses to infer identity from a user, default connection or account type.
Even two DEMO connections for one user must not share a trade identity.

Missing and duplicate identities, unknown account types, missing links and
cross-connection links remain incomplete evidence. Explicit null legacy links
are not silently treated as missing metadata. Results contain only aggregate
counts and fixed error codes. Eleven synthetic tests run in CI. The validator
does not read financial values, certify accounts, or modify the database.

## Target architecture and acceptance sequence

1. Operational observability: a read-only reporting surface with explicit
   shared and account-type issue categories. This increment implements the
   offline projection and administrator discrepancy and local backlog panels.
2. Account-level accounting service boundaries: document the identity and
   ownership of each account-specific record; establish isolation using
   synthetic multi-account fixtures, including orphan and unknown records.
   Any unresolved attribution stays in a shared investigation category.
   The offline ownership validator and aggregate administrator reporting are
   implemented. Write-side persistence boundaries remain unchanged.
3. Separate runtime and research lifecycle: document release contracts,
   process supervision and rollback independently from research outputs.
   No model, strategy or risk-setting changes are included here.
4. Review any proposed future admission architecture independently of the
   active maintenance incident. Require transaction-level concurrency,
   cross-account noninterference, failure recovery and shared-failure tests.
   No changes to the existing admission predicates, fence ownership,
   settlement criteria, or operational activation authority are approved
   or implemented by this increment.

## Release management

Keep this review branch separate from the currently authorized production
revision. Do not merge it or restart its production authorization cycle
as a prerequisite for completing the existing maintenance window. Any
future integration is a separately reviewed software change.

This document is not an operator execution procedure. It does not authorize
production reconciliation, service cutover, fence release or trading.


## Administrator visibility increment

The existing role-protected admin Live Ops overview now reports observed open
reconciliation discrepancies by explicit broker connection and user ownership.
Missing, deleted, conflicting and ambiguous owners are unattributed. No new
endpoint or write action is introduced. The optional response field supports
older API versions; missing data displays as unavailable, and counts that do
not sum to the existing global open total fail response validation.

This panel concerns the existing reconciliation discrepancy inventory, not the
historical pending order or incomplete settlement counts. It is not a financial
correction interface, a maintenance certificate, or a trading admission gate.


## Local historical backlog visibility

The protected admin GET local-accounting-counts route is separate from the
overview, uses a single static local SELECT, returns only aggregate counts
of RECONCILIATION_PENDING orders and CLOSED trades with all four settlement
economics fields null, and attributes them by exact broker connection and
user ownership. Missing/deleted/unknown ownership is unattributed. No broker
requests or financial writes occur. The operator may explicitly refresh the
report without exporting broker history. A failed request clears any stale
counts and renders unavailable, not zero. Counts do not prove settlement,
authorize trading, or resolve the current production maintenance incident.


## Database-level reporting verification

The local backlog query now has a dedicated disposable PostgreSQL integration
suite, selected by the existing risk-concurrency Jest configuration. Tests
use connection-local temporary tables with synthetic DEMO, LIVE, other-user,
missing, deleted and unknown connection identities. They test successful
empty snapshots, both backlog predicates, exclusion of partially populated
settlements, complete attribution totals and unchanged input records after
repeated reporting. The suite cannot run against a named production database.
A separate normal Jest suite covers malformed and duplicate grouped results.

## Runtime lifecycle boundary (current contract)

The authenticated hosted runtime remains one release unit for API, Web,
Admin and AI. The existing render-runtime-supervision.py is an inert proposal
for that exact revision; it is not a runnable ecosystem configuration.
Research/observation code is packaged by bundle-observation-runtime.cjs as
OBSERVATION_CODE_ONLY_NOT_ENABLED, with tracked file hashes and static
dependency closure. Packaging does not start workers, grant authority, or
replace the runtime release identity.

Maintain these contracts separately in the operator record: authenticated
runtime identity, research artifact inventory, shared maintenance state,
and account-specific diagnostic observations. A missing or stale research
artifact must not be mistaken for a certified runtime; likewise a healthy
runtime must not be mistaken for a certified model or account. This document
changes no runtime or research activation procedure. Runtime supervision,
admission rules, rollback contracts, and the current maintenance authorization
remain unchanged.
