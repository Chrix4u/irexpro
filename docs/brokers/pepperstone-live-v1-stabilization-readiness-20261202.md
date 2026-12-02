# Independent review correction — 2026-12-02

This historical z.ai readiness checklist below is retained for provenance, not an activation authorization. Its symmetric 1% barrier acceptance and settlement-ledger suppression proposals are superseded by independent review: the fee/settlement ledger is empty, arbitrary equal offsets are not proof of submitted relative barriers, and nonterminal warnings must not be hidden. The exact native read-only audit matched seven historical LIVE trades; a separately reviewed exact-plan warning-only operator repair resolved eight warning rows, verified by database readback. See the execution backlog for current blockers. No LIVE state-machine settlement or financial records were changed by that repair. Exact dispatch receipts and strict future LIVE terminal-close convergence remain mandatory before release.

---

# Pepperstone LIVE V1 stabilization — account-specific activation readiness checklist

Scope: the exact approved owner Pepperstone LIVE scope on main `94558e36`
plus this stabilization branch. Account: cTrader API ID `49506270`, USD,
broker route `pepperstone-ctrader` (canonical cTrader adapter), the same
account that completed the operator-authorized 0.01-lot AUDUSD certification
run `4ec633e4-a443-47e3-8bca-1f8f214982f5` (PASS/PERSISTED) and the closed
canary position `669256554` (run `236a6506-5368-4b68-b6b4-394c3af3ecb3`).

This checklist is the pre-activation gate review for V1 LIVE profit
protection and reconciliation readiness. It grants nothing by itself; every
item must be independently verified by the operator before cutover.

## 1. LIVE dynamic profit protection — verified mechanics

Source-level verification of the complete protection lifecycle on
`94558e36` + this branch (`live-demo-profit-protection.service.ts`,
`live-profit-protection-policy.ts`):

| Lifecycle stage | Mechanism | Verified |
| --- | --- | --- |
| Native broker P&L | `position.unrealisedPnl` from the cTrader position snapshot; a missing P&L is never zero (`finite()` refuses) | yes |
| Peak profit tracking | `max_favorable_pnl = max(0, previousPeak, currentPnl)` persisted each 5s cycle with `path_peak_observed_at` | yes |
| Protection threshold | `evaluateLiveProfitProtection` → route-specific arming: TREND_CONTINUATION ≥ 0.50R (M1 rescue ≥ 0.395R), EARLY_TRANSITION ≥ 0.75R, CONFIRMED_REVERSAL ≥ 1.0R | yes |
| Giveback detection | `profit_giveback = max(0, peak − current)` persisted; close fires when `current ≤ floor` | yes |
| Close request | `ExecutionService.closeTrade(tradeId, userId, PROFIT_PROTECTION)` — CLOSE_POSITION only, revalidates its own dispatch authority | yes |
| Final settlement | existing close/reconciliation path; no new settlement writes from protection | yes |

Retention floors (fraction of peak kept): 0.40 (M1 rescue), 0.70 (<0.75R),
0.75 (<1R), 0.80 (<1.5R), 0.85 (<2R), 0.90 (≥2R); the LIVE per-lot cost
reserve is deducted before arming (`floor > costReserve` required).

### Barrier verification (this branch's fix)

The old gate compared broker-native SL/TP with the locally stored model
values using exact float equality. A LIVE cTrader MARKET entry sends
RELATIVE point distances measured from the dispatch-time quote, and the
broker anchors them at the ACTUAL fill — so any entry slippage shifted both
native barriers by the same offset and silently disarmed protection for the
whole life of the position. Wire-double formatting artifacts
(`String(1.1125000000000002)`) had the same effect.

The new `verifyLiveProtectionBarriers` accepts:

- exact equality;
- a SYMMETRIC shift of both barriers by one common offset ≤ the 1%
  entry-deviation bound the market-safety gate itself enforces (slippage);
- per-barrier artifacts ≤ one broker point (digit rounding, float repr);

and still refuses (tamper-evidence intact):

- a missing/zero native barrier (removed at the broker);
- a SINGLE-SIDED shift (stop moved, target intact, or vice versa);
- a symmetric shift beyond the 1% bound;
- wrong-side geometry vs the position open price;
- lot or fill identity breaks.

## 2. Activation checklist — profit protection (exact account)

Operator must confirm ALL of the following before the pilot:

1. `IREXPRO_OWNER_LIVE_PROFIT_PROTECTION=enabled` on the API deployment.
2. `IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_CONNECTION_ID` = the exact
   Pepperstone LIVE connection UUID for cTrader account `49506270`.
3. `IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_APPROVED_FROM` = an ISO timestamp
   ≤ now; only trades OPENED at/after it are protected (grandfathering
   boundary — existing positions opened earlier are deliberately not
   protected).
4. `VPS_FOREX_SCANNER_USER_ID` = the owner user id owning that connection.
5. Connection row state: `pepperstone-ctrader`, `providerBrokerIdentity`
   `pepperstone`, accountType `LIVE`, accountCurrency `USD`,
   status `CONNECTED`, authorizationStatus `ACTIVE`, credentialStatus
   `VERIFIED`, `deletedAt IS NULL`, integer `credentialGeneration ≥ 0`.
6. Every candidate trade carries the durable provenance protection needs
   (missing any item silently disables protection for that trade —
   monitor, do not fabricate):
   - `trading.trades.external_position_id` populated (population-A rows);
   - `trade_intents.metadata` strategy route key present
     (`multimodel_plan_b_route` or `m1_tactical_route` in
     {TREND_CONTINUATION, EARLY_TRANSITION, CONFIRMED_REVERSAL});
   - M1 marker (`m1_rollout_phase` non-empty, `timeframe` = M1, or
     `strategy_code` LIKE '%multimodel%');
   - `capital_allocations.sizing_inputs.finalRiskAtStop` present
     (LIVE R-at-stop proof — protection arms against this value);
   - positive local `stop_loss`, `take_profit`, `fill_price`, `lot_size`
     and `live_initial_risk_pnl`.
7. Fresh provider marks: the position mark must be PROVIDER-sourced,
   non-stale and ≤ 10s old at the point of use; peak/mark timestamps must
   not predate the trade open. Verify the cTrader position quote feed is
   healthy (a stale feed pauses protection, it does not misfire).
8. Post-deploy verification (first cycle): server log line
   `Owner LIVE PROFIT_PROTECTION trade=... peak=... current=... floor=... reserve=...`
   must appear when a floor is crossed; absence with a known-armed
   position means one of the silent-disable conditions above — check them
   in order.

## 3. Reconciliation readiness — stale LIVE warnings

The two durable identity populations (documented in-repo):

- population A — newer rows carry the native ENTRY ORDER id in
  `external_order_id` plus a separate `external_position_id`;
- population B — legacy rows carry the native POSITION ref itself in
  `external_order_id` with `external_position_id` NULL.

Defects fixed on this branch:

1. The FILLED-entry-order position bridge
   (`findVerifiedStoredPositionRef`) is now account-type-agnostic: LIVE
   OPEN/RECONCILIATION_PENDING rows carrying only their native ENTRY ORDER
   id get their POSITION id proven from the unique ownership-bound FILLED
   order row (exact instrument/direction/quantity/price), instead of the
   legacy fallback probing the position endpoint with an ORDER id.
2. Settlement-proven LIVE identity: where the broker-statement settlement
   ledger (`broker_reconciliation.broker_reconciled_trades`) has already
   terminal-matched the trade (exact native position ref + instrument +
   direction + full volume), the stale `UNRESOLVED_EXECUTION_RESULT` /
   `MISSING_PROVIDER_ORDER` warnings are resolved and never re-raised.
   This closes the stale warnings for the six LIVE trades already
   independently matched against broker settlements.

Explicitly NOT changed (operator-owned, by design):

- no trade/order state converges from settlement evidence alone — LIVE
  row convergence stays subject to independent operator review;
- no fills are fabricated, no settlement/P&L figures are altered, the
  settlement ledger is read-only here;
- `POSITION_CLOSED_EXTERNALLY` warnings remain visible (actionable
  convergence signal), as do DUPLICATE_PROVIDER_ID and all CRITICAL
  signals;
- DEMO-only convergence sweeps (7a2/7a3, late settlement economics) remain
  DEMO-only.

## 4. Execution gateway verification summary (no defect found; evidence map)

- Price precision: cTrader wire math is exact BigInt/ExactDecimal
  (`ctrader-message-types.ts`); volumes that are not exactly representable
  refuse `INVALID_LOT_SIZE`; LIVE MARKET SL/TP convert to atomic relative
  point distances from a fresh quote and refuse pre-send when crossed or
  non-representable (`ctrader.adapter.ts` LIVE MARKET path). Absolute
  barriers round to symbol digits (`protectionPriceForSymbol`).
- Failed-order recovery: uncertain writes NEVER auto-resend; proven-unsent
  entries converge terminally with allocation release; timed-out
  cTrader-family dispatches recover only on a unique provider-position
  match; everything else surfaces as RECONCILIATION_PENDING for the 60s
  sweep / operator review.
- Allocation release: exactly-once reserve per intent (UNIQUE
  trade_intent_id + advisory lock); CAS-guarded release on risk failure,
  proven-unsent, provider-closed and expiry; the §9 aggregate
  self-heals committed capital from trade status; the terminal paper
  settlement leak has an audited offline repair
  (`scripts/deployment/paper-terminal-allocation-repair.cjs`, pinned plan
  + maintenance admission).
- Duplicate prevention: idempotency-key unique index + advisory lock +
  savepoint at order reservation; trade-slot SHA-256 idempotency;
  append-only `order_fill_evidence` with partial UNIQUE
  `(broker_connection_id, provider_deal_id)` — a replayed deal can never
  credit two orders; DUPLICATE outcomes never re-dispatch.

## 5. Remaining pre-activation gates (unchanged, independently owned)

1. LIVE execution certification evidence must be current for the exact
   account (the 2026-11-24 PASS is historical; the readiness diagnostic
   reports `ATTESTED_PASS_PENDING_RELEASE` until the release blockers
   clear — see `pepperstone-live-readiness-evidence-report.md`).
2. The approved account-scoped LIVE risk policy must not be stale: any
   risk-profile revision advance or missing acknowledgement fails closed
   (`APPROVED_LIVE_POLICY_STALE_OR_UNACKNOWLEDGED`,
   `ALLOCATION_APPROVED_LIVE_POLICY_STALE`).
3. Maintenance admission barrier (PMA01) must be closed for production
   ingress; the operator release hold
   `DEPLOY-HOLD-ACTIVE-BROKER-20261122.txt` applies to restarts.
4. The 249 historical DEMO RECONCILIATION_PENDING records remain
   authenticated-resolution evidence; do not delete or rewrite them.
5. Fresh LIVE account snapshot (≤30s) and market-safety quote windows
   (≤30s, spread ≤2%, entry deviation ≤1%) are hard dependencies of every
   LIVE entry — monitor `DISPATCH_BLOCKS` with gate labels.

## 6. Regression evidence (this branch)

- `live-profit-protection-policy.spec.ts` — 22 tests incl. the barrier
  verification matrix (symmetric slippage, float artifacts, single-sided
  shift, missing barriers, out-of-bound shift, SELL geometry).
- `live-demo-profit-protection.service.spec.ts` — 104 tests incl. the
  slipped LIVE position protection path and wire-double echo path.
- `state-reconciliation.service.spec.ts` — 73 tests incl. the LIVE
  bridge recovery under the proven position identity, settlement-proven
  suppression + resolution refs, volume-mismatch fail-closed, order-id
  namespace refusal, DEMO exclusion.
- `reconciliation-comparator.spec.ts` — 40 tests incl. suppression scope
  (never suppresses DUPLICATE_PROVIDER_ID).
