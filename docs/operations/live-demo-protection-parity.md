# LIVE protection parity — issue #919

## Evidence and scope

The active predecessor observes LIVE broker path telemetry, then explicitly skips the DEMO exit branch. Two normalized incident shapes crossed the established EARLY_TRANSITION and TREND_CONTINUATION R thresholds without automated protection. This is not a replay of achievable fills or proof of net profitability. No account-specific evidence is committed.

The candidate separates LIVE existing-position protective closes from experimental DEMO actions. It reuses existing route-specific retention thresholds and the existing conservative per-lot LIVE cost estimate; it does not change entry sizing, authorization, qualification gates or broker SL/TP. Observed cTrader P&L is provider-reported net unrealized P&L, not realized gross profit.

## Rollout contract

Default off. Only after independently reviewed exact-main CI, authenticated release, isolated recovery/startup and verified broker-side qualification:
- Confirm the current trading session is stopped and no open or uncertain positions/orders exist.
- Record explicit owner approval for the exact verified Pepperstone USD LIVE connection and a new activation timestamp, never backdate it. Set IREXPRO_OWNER_LIVE_PROFIT_PROTECTION, IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_CONNECTION_ID and IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_APPROVED_FROM in the private deployment configuration only. Existing VPS_FOREX_SCANNER_USER_ID scopes the owner.
- Verify an authentic native P&L response, account identity, position identity, size, entry, SL/TP, original allocated risk and fresh marks. Existing broker close authority and reconciliation remain mandatory. No historical trade or preapproval position receives retroactive policy authority.
- Verify close attempt durability, actual provider readback and accounting; a software threshold is not a guaranteed execution price. The per-lot reserve is a screening estimate, not broker fee or slippage certification.
- Disable the opt-in if protection evidence cannot be qualified; broker SL/TP and risk-reducing manual operations remain independent.

## Mode restriction audit

| Area | Disposition |
| --- | --- |
| Existing-position adaptive profit protection | Add explicitly scoped LIVE path, retain separate DEMO behavior. |
| Missing/duplicate/mismatched native P&L | Mark evidence unverified; compatibility zero never authorizes profit-protection close. |
| Protective-order reconciliation | Never weaken a stronger verified Pepperstone LIVE broker stop; escalate unresolved TP drift. |
| Demo stop amendment, protected runner, candle patience, peak rescue, persistent adverse cut, exit intelligence | DEMO experimental research or narrower authority; not silently promoted. Require separate validated policy and native readback before any LIVE action. |
| DEMO alternate entry, counter pilot, fee-shadow and seven-lot sizing experiments | Preserve DEMO isolation; not valid LIVE risk or strategy authority. |
| LIVE broker certification, credentials, exact account/session authority, capital and margin, final dispatch, explicit FULL_AUTO enablement | Preserve; these are intentional money-risk safeguards. |
| Hosted MT5 DEMO-only | Preserve until its independent provider certification. |
| LIVE risk policy proposal/approval | Existing independent approval path remains unchanged. |

This is a targeted audit of mode predicates in trading, AI scheduling, execution, risk, broker and selected UI modules, not a blanket claim of equivalent profitable behavior. Full parity of separately qualified strategies, commissions/settlements, native stop amendment and real broker-close qualification remains outstanding.

## Gateway follow-up

The exact broker point grid must be respected before a risk grant is issued.
A fractional model price is normalized directionally only when the live
broker identity and symbol precision are proven. The stop moves toward
entry, the target moves away by less than one native point; all risk
checks still apply. The original decision remains recorded. This does
not authorize wider stops, extra exposure, a forced lot minimum, or
weaker broker qualification. Any missing proof remains fail-closed.

A fresh definitive local non-dispatch now attempts immediate terminal
convergence through the same locked proof-bound transaction used by
the scheduled reconciliation sweep. The synchronous receipt must match
the exact owner, connection, trade, order and client identity. The locked
trade and order must carry no exposure identifiers, quantities or immutable
fill-ledger evidence. Ambiguous writes, exits, mismatches and failed proof
retain the existing reconciliation fallback. The consumed intent and grant
are not revived. Synthetic tests cover positive, contradictory and fallback
cases. Exact-head CI and independent concurrency/restart qualification are
still required.

## Phase-one maintenance admission fence (issue #918)

The additive database migration is a first, separately reviewable admission
barrier. PostgreSQL BEFORE triggers on session activation and the existing
new-exposure DISPATCH_COMMITTED transition take a shared row lock on one
durable singleton. An explicit revision-bound operator acquisition takes an
exclusive update lock; no competing admission can pass a committed fence.
Grant consumption is rolled back with a denied order commitment. Existing
close, fill, reconciliation and session-ending transitions remain allowed.
A prior compatible runtime retains the database triggers on rollback.

Acquisition and release are privileged database operations, not public API
endpoints. Use a securely generated UUID token and exact expected revision;
never log the token. A crash does not expire the lock. The operator must
independently verify all ingress, worker paths, actual broker open positions
and pending orders, outstanding orders of any age, and supervisor/process
quiescence before declaring drain. A DB fence is not proof that pre-commit
or already-committed provider work has finished. Do not remove this migration
to roll back application code, and never release it simply because a health
check passes. The migration starts open for backward compatibility; bootstrap
requires the separately verified external maintenance procedure first.

The real-PostgreSQL suite exercises both lock orderings, denial rollback,
operator identity, persistence, missing-state fail-closed behavior and
non-admission transitions. It is a synthetic fixture, not actual broker
qualification or an authorized host cutover. Direct privileged DB mutations,
an external provider writer outside the commitment path, or an unreviewed
legacy worker are outside this trigger's proof; inventory and fence them
before any cutover.


The additional read-only `scripts/deployment/maintenance-drain-audit.cjs`
requires the expected held fence revision, counts *all* nonterminal orders
without a one-hour age exception, and checks non-ended sessions plus
unexpired grants/confirmations. Its success is only a database preflight,
not native broker or worker-drain certification. No allocation or order
is automatically released by this tool.
