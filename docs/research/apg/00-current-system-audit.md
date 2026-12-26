# APG 00 — Current System Audit (IREX-APG-001 Phase 0)

**Date:** 2026-12-22
**Baseline (verified):** `e0dae426395742720cfbe141b3557e69ca822860` (origin/main, 2026-12-17,
"Merge pull request #1072 from Chrix4u/fix/hosted-additive-migration-rollback-20261217")
**Branch:** `feat/adaptive-profit-guardian` (created from the baseline)
**Method:** every statement below was verified by reading the actual code at the baseline
commit (or at the named PR head where explicitly stated) — never from prior reports.

---

## 1. PR #1074 review (Phase 0 item 12) — COMPLETE

**Candidate head:** `bb5445489efbd26cdf2349d283a07fb4fcce2e22` (fetched via
`refs/pull/1074/head`, verified = branch tip `feat/daily-loss-protection-owner-workflow`).

**Commit chain (verified locally):**

| Commit | Content |
| --- | --- |
| `2585ac27` | original account-scoped daily-loss protection workflow (delivered 2026-12-22, prior session) |
| `c18b24af` | fix(risk): align loss diagnostics to the allocation-day boundary + serialize owner decision claims (`withDecisionLock` per logical account; replay binding across scopes refused with `ConflictException`; new migration `1796280000000-CreateDailyLossProtectionDecisions.ts`) |
| `bb544548` | test(deployment): verify daily-loss evidence migration in packaged rehearsal |

**Relationship:** PR #1074 branches from main at exactly `e0dae426` (merge-base verified) and
contains `2585ac27` as an ancestor (2 corrective commits on top). **Not merged to main**;
PR remains open/draft. `origin/work/live-reset-and-resume-20261222` also contains the head.

**Independent verification report:** `irexpro-pr1074-independent-review-20261222.md`
(delivered in the prior session, verdict **PASS**, re-read today): gross-loss accounting and
risk-period boundaries aligned with the deployed guard, account isolation strengthened,
real-PG 16.9/18.1 tests, 26 CI pass + 4 structural skips explained. The PR's own review
package (`docs/risk/live-protection-and-concurrency-review-package-20261222.md`) is a
NON-EXECUTING design package: LIVE daily-loss reset remains refused fail-closed; LIVE
concurrency widening requires the separately approved account-scoped LIVE risk policy
(missing → effective capacity 1). No action needed from APG beyond noting the append-only
decision-ledger and decision-lock patterns as integration conventions.

**Conclusion:** no conflicts with APG. PR #1074 touches `trading.module.ts`,
`daily-loss-protection.*`, `trade/page.tsx`, notices and deployment rehearsal — disjoint
from every file APG will add or touch (verified below).

---

## 2. Verified repository architecture (exit-relevant slice)

Monorepo (pnpm): `apps/api` (NestJS 10 + TypeORM + PostgreSQL), `apps/web` (Next.js),
`apps/admin`, `apps/mobile`, `services/ai-engine` (Python 3.11 FastAPI + sklearn/xgboost
engine at `http://localhost:8001/api/v1`), `services/mt5-connector`. 99 migrations.
Tests via jest (`apps/api`), pytest (ai-engine).

### 2.1 Dependency graph — who can close or modify an open position today

```
LiveDemoProfitProtectionService (reconciliation)      AiExitOrchestratorService (strategy)
  5s setInterval → runOnce()                            processExitSignal(AiExitSignal)
  ├─ loadOpenAiTrades() (trading.trades + intent       ├─ gates: structure → confidence≥0.6
  │   metadata + capital_allocations sizing)           │   → active session → signal identity
  ├─ BrokerService.getOpenPositionsForConnection()     │   → duplicate recovery
  ├─ position identity verification (order id,         └─ per-user promise-chain mutex
  │   instrument, side, lots, fill price)                    │
  ├─ persistTelemetry(MFE/MAE/giveback/count/peak)           ▼
  ├─ LIVE → protectApprovedLivePosition               ExecutionService.closeTrade(
  │    └─ evaluateLiveProfitProtection                       tradeId, userId, reason, meta)
  │         (paper profit-lock + per-lot cost reserve)  • CAS-guarded, idempotent
  ├─ DEMO →                                            • broker dispatch + reconciliation
  │    ├─ evaluatePepperstoneDemoNetProfitLock ────► closeTrade(PROFIT_PROTECTION)
  │    ├─ evaluateLiveDemoThesisProtection ────────► closeTrade (thesis reversal)
  │    ├─ evaluateLiveDemoAdverseProtection ───────► closeTrade (adverse cut)
  │    ├─ maybeStartBrokerProtectedProfitRunner (4 flags) → runner stop policy
  │    └─ shadows: high-peak-giveback, alternative-lock, trend-recheck, rollover
  └─ DailyLossProtectionService (PR #1074, unmerged) — entry blocking, never exits
ProtectiveOrderReconciliationService — repairs provider SL/TP back to the INTERNAL
  authority via IBrokerAdapter.modifyOrder (never widens; tolerance 0.05%)
StateReconciliationService — trade-status convergence vs broker state
IBrokerAdapter: placeOrder / modifyOrder(SL/TP/trailing) / closeOrder(full|partial)
  / closeAllOrders(kill switch)
```

### 2.2 Trade path telemetry (the existing lifecycle observer, verified)

`trading.trades` carries broker-observed path columns updated by every 5-second scan
(`persistTelemetry`): `max_favorable_pnl`, `max_adverse_pnl`, `profit_giveback`,
`path_observation_count`, `path_peak_observed_at`. P&L comes from
`BrokerPosition.unrealisedPnl` (cTrader ProtoOA netUnrealizedPnL — already net), NOT from
candles. Peak is therefore a 5-second sample of the broker mark — a documented
under-approximation of the true tick peak (no tick history is retained).

Entry lineage lives in `trading_trade_intents.metadata`:
`multimodel_plan_b_route` / `m1_tactical_route` (TREND_CONTINUATION |
CONFIRMED_REVERSAL | EARLY_TRANSITION), `m1_guarded_pullback_continuation`; initial risk
from `capital_allocations.sizing_inputs.finalRiskAtStop`/`riskAmount`.

### 2.3 Market data available to exit decisions

`market_data.provider_quote_candles` (broker-native, `source='ctrader-broker-native'`):
OHLC + `spread_close`, `sample_count`, `positive_quote_sample_count`,
`last_quote_sample_at` per bucket. M1 is the native granularity; higher timeframes (M5…H1)
are derived/composed (e.g. `composeAsOfNativeM5FromFiveM1`). The adverse-protection path
reads the last **3 completed M1 bars** with freshness windows (≤90s). No centralized
order flow, no true bid/ask tick history, no order book — tick volume only. Freshness is
explicit: bars without positive quote samples are not treated as live evidence.

### 2.4 Existing exit policies in force (all verified in code)

| # | Policy | File | Behavior |
| --- | --- | --- | --- |
| P1 | Paper profit lock | `paper-broker.adapter.ts#evaluatePaperProfitLock` | R-normalized: arm at peak ≥0.50R (M1 rescue 0.395R); retention ladder 0.40/0.70/0.75/0.80/0.85/0.90 by peak-R band; route gates (CONFIRMED_REVERSAL needs ≥1R, EARLY_TRANSITION ≥0.75R); close when current ≤ floor |
| P2 | LIVE protection | `live-profit-protection-policy.ts` | P1 + `PEPPERSTONE_LIVE_PILOT_COST_RESERVE_PER_LOT_USD × lots` reserve against net P&L; M1 strategies only; mark must be PROVIDER-fresh ≤10s |
| P3 | Pepperstone DEMO net lock | `pepperstone-demo-net-profit-lock.ts` | tiered retention 0.55/0.65/0.75/0.80 by peak-R (+progressive TP overlay → ≤0.91); requires ≥3 observations, age ≥15s, causal fee samples (5 same-symbol / 8 same-account), min peak (0.2R continuation / 0.5R alternate, fee-gated), consecutive decline ≥ max(0.5, 0.005R), net-after-reserve positive |
| P4 | Thesis protection | `live-demo-profit-protection.service.ts#evaluateLiveDemoThesisProtection` | confirmed-reversal thesis opposing trade → close (≥−0.12R near-breakeven / ≤−0.35R hard cut / 45s grace expired); unanimous fresh expert opposition at ≥0.15R → harvest |
| P5 | Adverse protection (DEMO) | `evaluateLiveDemoAdverseProtection` | ≤−0.65R emergency cut or ≤−0.45R + persistent M1 opposition; blocked once profit lock armed ("PROFIT_PROTECTION_OWNS_TRADE") |
| P6 | Continuation recovery grace | `evaluateContinuationRecoveryGrace` | TREND_CONTINUATION hold window (age 1–4.5 min, R in (−0.65,−0.45], broker stop verified, M1/M5/M15 alignment fresh ≤150s) |
| P7 | Protected profit runner | `demo-protected-profit-runner-orchestrator` + `verified-profit-stop-runner-policy` | broker-protected continuation only after 4 flags (fresh candle, trained expert, acknowledged persisted positive stop) |
| P8 | AI exit orchestrator | `ai-exit-orchestrator.service.ts` | serialized external AI exit signals (confidence ≥0.6, session-bound, idempotent by signal identity) → `closeTrade(AI_CLOSE_SIGNAL)` |
| P9 | Shadows (no authority) | high-peak-giveback, alternative-lock, trend-recheck, V8.5 ensemble checkpoints (5/10/15/30/60/120/240 min), post-close path forensics (15/60/240 min) | research-only observations in `post_entry_shadow_observations` |

Broker SL/TP remain the hard backstop everywhere; every automated close is risk-reducing
(full close only — no automated partial close exists today except the runner's
broker-side stop installation).

### 2.5 Conventions APG must adopt (verified)

- Fail-closed everywhere: unprovable value → typed HOLD/refuse, never a guess.
- Idempotency: signal identity gate, close-attempt sequencing, CAS status transitions.
- Per-user serialization via promise-chain mutex (AiExitOrchestrator §10 pattern).
- Position identity verification before any action (order id + instrument + side + lots + fill).
- Freshness windows on every market input (mark ≤10s, M1 ≤90s, alignment ≤150s).
- Audit-first: `AuditService.log` with `AuditAction` enums; append-only ledgers
  (PG trigger pattern in PR #1074); `post_entry_shadow_observations` rows carry
  `execution_authority`/`modifies_execution` fields — SHADOW rows must be authority-less.
- Environment flags are explicit opt-in env vars (`IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR`,
  `IREXPRO_OWNER_LIVE_PROFIT_PROTECTION`), never defaults-on.
- DEMO/LIVE isolation: LIVE paths require separately approved account-scoped policy;
  cost reserves are per-lot; account currency never mixed.

---

## 3. Limitations found (the APG problem statement, verified in code)

1. **Small excursions are structurally unprotected.** P1/P3 arm at ≥0.395R/0.50R (or
   fee-gated 0.2R); below that the position runs to the original SL with no adaptive
   decision — exactly the observed "+$2/3/5 → full giveback" pattern. P3 additionally
   requires 5–8 prior fee samples, so a fresh account cannot arm at all.
2. **Fixed retention fractions.** The 0.55→0.91 ladder (the owner's "50/65/75/80%") is a
   function of peak-R only — blind to volatility regime, momentum exhaustion, pullback
   depth vs structure, spread expansion, session, and time-in-trade.
3. **No pullback taxonomy.** The only directional evidence is 3 M1 bars (body pressure,
   momentum3, adverse-bar count). Recoverable pullback, momentum exhaustion, genuine
   reversal, and thesis invalidation are not distinguished; the floor fires the same way.
4. **No recovery probability, no expected-value arbitration.** Nothing estimates "probability
   of recovering to X within N minutes" or compares net EV(HOLD) vs EV(CLOSE) vs
   EV(TIGHTEN). The P6 grace is a fixed 4.5-minute window, not a model.
5. **Peak under-sampling.** MFE/MAE are 5s samples of the net broker mark; sub-sample
   spikes are invisible (documented, not fixable without tick storage).
6. **Fragmented exit authority.** P3–P8 coexist with ownership rules but no single
   arbitration point; the V8.5 ensemble checkpoints are periodic (5–240 min), not continuous.
7. **No persistence of decision features.** Only scalar telemetry survives; the feature
   vector at decision time is not stored, blocking offline model training and replay.

---

## 4. Proposed APG integration points (design contract for Phase 3+)

| APG component | Integration | Authority |
| --- | --- | --- |
| Position Lifecycle Observer | consume the existing 5s `runOnce` telemetry step (same verified snapshot; never a second broker connection) | read-only input |
| Real-Time Feature Engine | `provider_quote_candles` (M1 native + composed M5/M15/M30/H1), trade telemetry, intent metadata, capital allocation risk | read-only |
| Guardian ensemble + EV engine | new `apg_decision_evidence` append-only store (schema mirrors `post_entry_shadow_observations` conventions) | SHADOW default |
| Execution Safety Adapter | `ExecutionService.closeTrade` (new close reason `APG_PROTECTIVE_CLOSE` behind explicit env opt-in) + `modifyOrder` for stop tightening under a never-widen invariant | DEMO_ACTIVE only after qualification; LIVE impossible from DEMO authorization |
| Exit arbitration | single ordered authority chain: broker state → mandatory safety (kill switch, daily loss) → manual owner → approved APG → legacy P1–P8 preserved | explicit |
| Model registry | ai-engine `registry.py` pattern; trained artifacts versioned, shadow-first | SHADOW/DISABLED default |
| Replay/counterfactual engine | reuses `post-close-path-forensics` M1 replay discipline (causal, contiguous, gap=unknown) | research only |

**Files APG will add** (all new; no existing production file modified except the trading
module registration, the trade entity close-reason enum addition, and web dashboard pages):
`apps/api/src/modules/trading/apg/**`, migration `1796300000000-*`, `services/ai-engine/app/domain/training/apg_*`,
`apps/web/src/app/trade/apg/**`, `docs/research/apg/**`, `artifacts/apg/**`.

**Explicitly out of scope (unchanged):** entry intelligence, signal generation, sizing,
allocation, LIVE activation, daily-loss semantics, PR #1074 content.
