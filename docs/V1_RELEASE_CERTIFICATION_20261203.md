# V1 DEMO and LIVE Release Certification — 2026-12-03

Independent technical review of PRs #927, #928 and #929 against main
`0fe79cea7478b082482fac37c4cb8a0a0c8d219c`. This document states exactly what
was reviewed, what was executed, what was found, and what is and is not
approved. It does not activate, deploy or merge anything.

## 1. Reviewed revisions

| PR | Head reviewed | Base | Mergeable | Hosted CI on head |
| --- | --- | --- | --- | --- |
| #927 | `5b8235d11cacec0f4b68b690ab44dbbb38283d8b` | `0fe79cea` | yes | 6 workflows green |
| #928 | `4094a5bc783a` (original) → `f601f9ab317b6a6e5929d6cc889c202d6dda0cd2` (after correction) | `0fe79cea` | yes | 7 workflows green on the corrected head |
| #929 | `a8623ba206217e68d09d8b313c4181bcbc80b61b` | `0fe79cea` | yes | 7 workflows green, including migration compatibility and backup-restore rehearsal |

## 2. Technical verdicts

### PR #928 — Prevent false definitive cTrader close outcomes: APPROVED with one correction applied

The change is correct in its safety intent and now also correct in liveness.

What it does right:

- An `ORDER_ACCEPTED` acknowledgement is no longer treated as a rejection, and
  position disappearance is no longer treated as proof of this close. Only a
  correlated native order id may be used for a read-only details lookup, and the
  close request is never re-sent.
- Account, order, position and deal identity are validated before any success is
  reported. A mismatch is a non-retryable `MAY_HAVE_REACHED_PROVIDER`, not a new
  execution authorization.
- Success requires a complete native deal: `ORDER_STATUS_FILLED`, MARKET type,
  `closingOrder`, exact requested volume, exact deal volume, and price
  agreement between order and deal.
- The orchestrator refuses to close the local trade when the ledger readback is
  not a proven full fill, and persists the native deal id and execution time.

Defect found and corrected (`f601f9ab`): the accepted-close path performed a
single `ORDER_DETAILS_REQ` immediately after the acknowledgement. cTrader
emits the acceptance before it materialises the deal, so a normal successful
close could be classified as unresolved whenever the read raced the fill. The
correction polls the read-only details endpoint inside a bounded 5-second
window, keeps the close request at exactly one send, treats a foreign order as
a hard mismatch, fails immediately on a REJECTED/CANCELLED/EXPIRED status, and
allows only a 1-second grace window after the order reports FILLED before
failing closed. A regression test pins the accepted-then-filled sequence.

### PR #929 — Read-only position-scoped cTrader DEMO history evidence: APPROVED as evidence tooling only

- The reader is read-only and refuses incomplete, duplicate, foreign or
  out-of-window pages (`hasMore` must be false, account and position ids must
  match, deal/order linkage must be exact).
- The settlement inspector requires exactly one entry deal and one closing deal,
  exact volume, side, status, price and time, and reconciles the position-level
  commission against the opening plus closing deal commissions.
- It explicitly returns `accountingWriteAuthorized: false` and
  `localCloseRequestAttribution: 'UNPROVEN'`; it does not claim to prove which
  local close request caused a provider execution.
- The transaction core is fenced by maintenance revision and operator token,
  takes table locks, requires a fully drained database, performs per-row
  compare-and-swap on trade and connection row versions, refuses any trade that
  already carries economics, re-reads the receipt before commit, and rolls back
  on any error. The new receipt table is append-only with a trigger and the
  down migration refuses to drop retained evidence.

Approval is for the evidence and transaction machinery. It is not approval to
run it against production, and it does not resolve any historical case by
itself.

### PR #927 — Historical DEMO accounting repair planner and transaction: APPROVED as maintenance machinery, NOT as a resolution of the 258 cases

- The planner is read-only, requires a private receipt directory with 0700
  permissions, requires a quiescent database, authenticates the exact DEMO
  account, verifies account id, currency and environment, requires zero open
  positions and zero working orders, pages native deal history with completeness
  checks, and proves each candidate with the aged closed-order proof core plus a
  native `ORDER_DETAILS_REQ` cross-check (MARKET type, closing order, single
  deal, exact volumes, prices and timestamps).
- The transaction validates the full private receipt digest, the approved
  candidate digest and the plan digest, requires the maintenance fence, locks
  the proof relations, re-checks the outstanding cohort, re-checks account
  identity digests, and books through the existing `OrderService.applyFill` on
  the same transaction manager with a ledger readback before commit.
- The dedicated PostgreSQL fixture exercises 258 synthetic orders (249 eligible,
  nine exceptions), a wrong maintenance token, an injected mid-transaction
  failure with rollback, exact ledger readback, unchanged trade economics,
  exception preservation and stale replay refusal.

**This PR does not resolve the 258 real historical cases.** Its fixture is
explicitly synthetic. The operator audit recorded in the execution backlog
reports 249 exact proof candidates across 142 complete native windows and nine
remaining exceptions, with the private evidence retained on the VPS. Booking
those candidates requires an operator-run maintenance window on the VPS with
the authenticated DEMO accounts, the private plan receipt and the maintenance
fence. That cannot be executed from this review environment and is not
certified here.

## 3. Verification executed

| Area | Evidence |
| --- | --- |
| Full API regression | 510 suites passed, 7,322 tests passed, 13 skipped (database-gated), 0 failed |
| Orders and reconciliation | 46 suites, 1,102 tests passed |
| cTrader adapter, execution service, orchestrator, provider mapper | 4 suites, 317 tests passed |
| cTrader client and session lease | 2 suites, 58 tests passed |
| LIVE protection receipt and terminal proof | 2 suites, 64 tests passed |
| Execution session authority | 1 suite, 22 tests passed |
| Trading costs and position sizing | 2 suites, 48 tests passed |
| #929 evidence suites | 3 suites, 34 tests passed |
| #927 planner assertions | 24 pure receipt assertions passed |
| Typecheck | clean |
| Changed-file lint | clean |
| Hosted CI | green on every reviewed head, including Required CI Gate, API CI, Release Security, Risk Execution Concurrency (real PostgreSQL 16), Hosted Runtime Build Candidate, Deployment Script Safety, Database Migration Compatibility and Backup Restore Rehearsal |

## 4. Release-safeguard verification

**Accounting integrity.** Fill accounting is exact-decimal inside PostgreSQL,
the fill ledger is append-only and deduplicated by provider deal and order ids,
`applyFill` refuses a stale premise instead of fabricating a dedup identifier,
and fill-bearing reconciliation cannot be performed through a status-only
transition. The #927 transaction re-reads the ledger before commit and compares
the exception cohort after the writes.

**Commission.** Commission is taken from provider deal evidence, not estimated
locally. #929 reconciles the position-level commission against the opening plus
closing deal commissions and refuses a mismatch; it also refuses a positive
commission, a missing deal fee, or a non-zero conversion fee.

**Duplicate-fill prevention.** Provider deal and order ids are unique per
connection in the ledger; the repair transaction refuses any candidate whose
deal or order id already exists on another order, and re-checks after booking.
The orchestrator refuses to close a trade when the readback is not a proven
full fill.

**Native order execution.** Order and position identifiers are kept distinct;
the close path requires a native order id and a native deal id and never
substitutes a position id. The environment declared on the connection must
match the environment observed by the provider, and a mismatch fails closed
with an audited security event. This is the control that prevents a LIVE
provider account from executing under DEMO semantics.

**Profit protection.** The LIVE and DEMO protection policies, receipt and
terminal-proof suites pass (64 tests), and the reconciliation suite that covers
partial closes, protected runners and settlement proofs passes (1,102 tests).
No change in these PRs weakens a protection path.

**Maintenance fence and worker drainage.** The database barrier blocks session
activation and the order `DISPATCH_COMMITTED` transition while a maintenance
owner holds the token, and deliberately does not block closes, fills,
reconciliation or session ending. The drain audit fails closed when database
evidence is unavailable. The repair transaction requires the fence, the drain
and the exact outstanding cohort.

**Deployment and rollback.** The deployment scripts validate repository
provenance before any network or runtime mutation, require a clean tree and an
exact candidate SHA, and emit structured failure evidence. Rollback requires
distinct full SHAs and a verified target commit. Hosted safety, migration
compatibility and backup-restore workflows are green.

**DEMO and LIVE concurrency.** The cTrader client holds at most one connection
per environment, so DEMO and LIVE never share a socket; account sessions are
leased per owner and released independently. Execution authority is bound to
one exact broker connection, session generation and execution mode, and a grant
is consumed atomically before dispatch. Account contamination is prevented by
the declared-versus-observed environment check and by exact connection binding.

## 5. Findings that condition activation

1. **The 258 historical cases are not resolved by these PRs.** The machinery is
   qualified; the real booking is an operator maintenance task on the VPS. The
   backlog records 249 exact proof candidates and nine exceptions (four
   dispatch-time unproven, one missing or invalid exit price, two absent close
   deals, two mismatched economics). The nine exceptions require separate exact
   proof and must not be booked by inference.
2. **Same-user concurrent DEMO and LIVE trading is not supported by the current
   authority model.** A partial unique index permits at most one ACTIVE trading
   session per user, and schedulers resolve the single active session for the
   user. Different users can run DEMO and LIVE concurrently, and accounts are
   isolated, but one user cannot hold both an active DEMO and an active LIVE
   session at the same time. If same-user concurrency is a hard requirement, it
   needs an authority-model change (per-connection sessions with independent
   authority generations and grant binding) and cannot be certified as-is. This
   is a design constraint, not a defect introduced by these PRs, and it was not
   weakened.
3. **Production activation is an operator action.** The review environment has
   no broker credentials, no VPS access and no production database. Deployment,
   the maintenance fence, the actual repair and LIVE activation are not
   certified here and must be executed and evidenced by the operator.
4. **Local deployment-script test runtime mismatch.** `test-deployment-scripts.sh`
   fails locally because the sandbox runs Node 24 while the script requires the
   CI-validated Node 22 major. Hosted Deployment Script Safety is green on every
   reviewed head. The check was not weakened.

## 6. Explicit technical approval

- **PR #928 at `f601f9ab317b6a6e5929d6cc889c202d6dda0cd2` is technically approved.**
  The reviewed revision includes the close-proof polling correction; the
  original head `4094a5bc783a` is superseded.
- **PR #929 at `a8623ba206217e68d09d8b313c4181bcbc80b61b` is technically approved
  as read-only evidence and transaction tooling.** It does not authorize an
  accounting write against production.
- **PR #927 at `5b8235d11cacec0f4b68b690ab44dbbb38283d8b` is technically approved
  as maintenance machinery qualified on a synthetic fixture.** It is not a
  resolution of the 258 historical cases and not an authorization to apply the
  repair.

No LIVE or DEMO trading authority is activated by this approval. No accounting
record was fabricated, no risk control was bypassed, and no execution safeguard
was weakened. LIVE remains subject to its own independent safeguards: verified
LIVE connection and environment match, active session and grant authority,
native order and position identity, profit-protection receipts, the maintenance
fence, and a drained runtime before activation. No arbitrary DEMO waiting period
is imposed; each environment must satisfy its applicable safeguards
independently.

## 7. What this certification does not cover

- Broker-level evidence for the 258 historical cases (private VPS evidence).
- Production deployment, migration execution, maintenance-fence acquisition,
  worker drainage and LIVE activation on the VPS.
- Real-money order placement or broker permission changes.
- Same-user concurrent DEMO and LIVE sessions, which the authority model does
  not support.
