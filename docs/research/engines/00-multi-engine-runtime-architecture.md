# Multi-Engine Runtime Architecture (iRexPro, 2026-12-31)

Assignment: concurrent AI trading engines (Standard AI + Rapid Scalping +
Extended Scalping), Smart Recovery Manager, multi-engine APG. This document
is the engineering map of the delivered foundation.

## 1. Branches / stack

| Order | Branch | Scope |
|---|---|---|
| 1 | `feat/multi-engine-runtime-20261231` | foundation: registry, config, ownership, concurrency, exit arbitration, net-profit cost model |
| 2 | `feat/scalping-engines-and-recovery-20261231` | RSE, ESE, Smart Recovery Manager (stacked on 1) |
| 3 | `feat/apg-multi-engine-20261231` | strategy-aware APG profiles + micro-horizon candidate (stacked on 2) |
| 4 | `feat/trading-engines-ui-20261231` | web + mobile + reporting + api-client (stacked on 3) |

## 2. Invariants (enforced in code and tests)

- I1 Engines are NOT mutually exclusive: any subset runs concurrently
  (`multi-engine-combinations.spec.ts` covers all 8 combinations).
- I2 Enabled ≠ authority. Authority stays with execution sessions (FULL_AUTO),
  rollout policy, risk grants, allocation, plus fail-closed engine mode envs
  (`IREXPRO_RSE_MODE`, `IREXPRO_ESE_MODE` — unset = DISABLED; no LIVE value in
  the type space).
- I3 Disable = DRAIN: no new entries; open positions keep being managed; other
  engines unaffected.
- I4 Durable ownership: `trading.trades.engine_code` (+ engine_version,
  strategy_version, entry_decision_id, exit_decision_id), stamped at creation
  from server-side intent metadata; cross-engine modification fails closed;
  legacy NULL rows remain manageable by STANDARD_AI only.
- I5 New engines are research/DEMO-scoped: SHADOW evidence-first, then
  DEMO_ACTIVE; LIVE structurally unreachable (APG/ATI precedent).

## 3. Concurrency coordination (§8)

`EngineConcurrencyService.reserveSlot` runs census + evaluation + reservation
insert inside ONE transaction guarded by the SAME `pg_advisory_xact_lock`
key as the capital allocator (`engine-concurrency-lock-key.ts` — identical
derivation to `allocationAccountLockKey`). Durable reservations
(`trading.engine_slot_reservations`, unique key, 60s TTL) close the
check-then-open race. Typed fail-closed codes mirror `allocation.service`.

Scope decision: STANDARD_AI entries keep their EXISTING pipeline untouched
(behaviour preservation); its positions COUNT toward the account census that
gates new-engine entries. Netting accounts: cross-engine same-instrument
entries are rejected (`ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT`) —
merged broker positions are not independently controllable; UNKNOWN
accounting mode is treated as netting (fail closed).

## 4. Exit arbitration (§6.4)

`exit-arbitration-core.ts`: fixed priority PROTECTIVE_STOP_BREACH >
MANUAL_OVERRIDE > RECOVERY_MANAGER_PROTECTIVE > APG_PROTECTIVE >
ENGINE_HARVEST > TAKE_PROFIT; stable per-(trade, source, second) decision
ids make repeat raises idempotent; every resolution is recorded in the
append-only `trading.exit_arbitration_decisions` ledger. One winner → one
close order; losers are recorded as suppressed, never dispatched. Close
dispatch itself goes through `ExecutionService.closeTrade` (risk-reducing,
control-plane-exempt, idempotent) — arbitration PREVENTS duplicates, the
existing close path remains the single executor.

## 5. Engines

- RSE (`engines/rse/`): event-driven tick ring (crossed-quote rejection,
  5s stale-feed detection), sub-minute features (momentum/acceleration in
  micro-volatility units, spread ratio, tick-rate liquidity, wick-rejection),
  entry policy with EXPLICIT no-trade outcomes (no blind slot filling),
  cost-aware harvest policy (ExactDecimal, executable prices), 30/60s
  windows, per-instrument single-position focus + cooldowns, batch sizes
  1..10 subject to the coordinator. Entries flow through
  `AiSignalService.receiveSignal` (strategyCode `external-irexpro-rse-v1`)
  so Rule 1/2 (orchestrator + risk engine) always apply.
- ESE (`engines/ese/`): finalized-M1-candle anchored (unfinalized candles
  refused), trend + setup + independent confirmation entry, reversal
  refusal, adaptive ATR-fraction targets, breakeven/trail virtual stops
  (never widened; breach closes through arbitration), 60–300s windows.
- Smart Recovery Manager (`engines/recovery/`): bounded state machine over
  window-missed engine positions — thesis reassessment, MAE/MFE, spread
  blow-out and margin headroom protective closes, hard timeout, capacity
  bound; NO position-opening action exists in its action space (no
  martingale/averaging by construction). Durable restart-safe state
  (`trading.smart_recovery_states`).

## 6. APG integration (§6)

- `apg-engine-policy.ts`: STANDARD (frozen C15 — unchanged for
  standard/legacy positions), MICRO (RSE, tick features), EXTENDED (ESE);
  new profiles SHADOW-gated until qualified.
- Micro-horizon candidate (§6.2): `apg/micro/` — tick-based, no M1 wait;
  pre-registered protocol doc
  `docs/research/apg/40-micro-horizon-apg-pre-registration.md` (gates G1–G6
  incl. winner preservation); SHADOW-only append-only evidence
  (`trading.apg_micro_shadow_evidence`, mode CHECK-constrained to SHADOW).
- Net-profit awareness (§6.3): `engines/net-profit-cost-model.ts` — shared
  ExactDecimal cost model (executable price ⇒ spread counted once,
  conservative slippage, financing, conversion) + projected-vs-realized
  reconciliation.
- PR #1105's corrected telemetry, finalized-M1 provenance, APG freshness and
  F6B receipt-time semantics are preserved untouched (that work is merged to
  main and all its regression specs pass in the full suite).

## 7. Config + UI (§9/§10)

Per-user per-account-type per-engine rows (`trading.engine_runtime_configs`,
revision CAS). `GET/PUT /trading/engines`, `GET /trading/engines/status`,
`GET /trading/engines/performance`. Web: `/trade/engines` +
`TradingEnginesPanel` (three switches, per-engine Configure dialog, DEMO/LIVE
tabs, status + performance). Mobile: `TradingEnginesSection` in
AiTradingScreen. api-client: `listTradingEngines`, `getTradingEnginesStatus`,
`updateTradingEngineConfig`, `getTradingEnginesPerformance`.

## 8. Migrations (additive, rollback-tested)

1799000000000 engine runtime configs + trades engine columns;
1799000001000 exit arbitration evidence (append-only trigger);
1799000002000 engine slot reservations;
1799000003000 RSE evidence (append-only);
1799000004000 smart recovery states;
1799000005000 ESE evidence (append-only);
1799000006000 APG micro shadow evidence (append-only, SHADOW CHECK).
All nullable/append-only; down() restores prior schema (spec-verified);
no existing column is modified.

## 9. Benchmarks (§13)

`apps/api/scripts/bench-engines.ts` — decision cores are microsecond-class
(worst p99 = 50.4 µs for the 60-tick feature window; all others ≤ 17.1 µs),
far under the 5 ms G4 latency gate. At the 1 s per-instrument evaluation
cadence (8 instruments) the cores leave >99% of the budget idle; the shared
broker quote budget is the throughput governor, by design.

## 10. Deployment notes (§14)

Additive migrations only; existing positions remain manageable (STANDARD_AI
manages legacy NULL rows); engine ownership stamped at creation is
restart-safe (DB durable); reservations carry a 60s TTL so a crash can never
pin capacity; all new engine modes default DISABLED (fail-closed deploy).
Rollback = revert migrations (down() rehearsed in specs) — engine tables are
new, trades engine columns are nullable and unused by legacy paths.

## 11. Known limitations (honest)

- RSE tick source is a bounded polling quote provider today (pluggable
  `RseQuoteProvider`); a native streaming subscription is an additive
  follow-up.
- ESE protective stops are engine-managed virtual stops (no broker-side
  amend API exists in the current execution stack); breach closes are
  enforced through arbitration + closeTrade.
- Model training (§12): no tick dataset exists in this environment; the
  pre-registered protocols define the qualification path, and no model
  results are claimed. RSE/ESE remain SHADOW/DEMO research status — NOT
  QUALIFIED for LIVE (honest status surfaced in the UI).
- Per-engine floating P&L in the report endpoint requires live broker
  marks; without them the basis is explicitly UNPROVABLE_WITHOUT_LIVE_MARKS
  (never fabricated).
- 5 web jest suites fail identically on clean main (pre-existing
  environment issue, verified by stash); all suites covering new code pass.
