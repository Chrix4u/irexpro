# APG 02 — Architecture & Design (IREX-APG-001 Phase 3)

**Date:** 2026-12-22 · **Baseline:** `e0dae426` · **Status:** implemented on
`feat/adaptive-profit-guardian`

---

## 1. Design contract (from audit 00)

The Adaptive Profit Guardian (APG) is a **predictive exit-intelligence and profit
protection subsystem** that begins monitoring every position **from the moment it opens**
and continuously distinguishes six situations the deployed policies cannot:

1. recoverable temporary pullback → hold (or tighten)
2. momentum exhaustion → harvest / tighten
3. genuine reversal → close
4. opportunity deterioration (thesis invalidation) → close
5. likely continuation to TP → hold, keep original barriers
6. expected value no longer justifies holding → close (any P&L, including small profit)

Entry intelligence, sizing, allocation, daily-loss semantics and the deployed
protections P1–P9 are **unchanged**. APG default mode is **SHADOW** (evidence only,
zero execution). Modes: `DISABLED` → `SHADOW` → `DEMO_ACTIVE`. A LIVE mode constant
exists (`LIVE_REVIEW_REQUIRED`) but **cannot be entered** by any DEMO authorization or
env flag; it exists so the code documents that LIVE requires a separate protected
reviewed release.

## 2. Component map (all new files under `apps/api/src/modules/trading/apg/`)

```
apg-guardian.service.ts          5s tick orchestration (hooks the deployed telemetry
  │                              snapshot; SHADOW default; env-gated activation)
  ├─ position-lifecycle.ts       Per-position isolated state machine:
  │                              OPEN → (PEAK_NEW | PULLBACK | RECOVERY | EXHAUSTION |
  │                              REVERSAL_CONFIRMED | THESIS_INVALIDATED) → terminal
  │                              Peak/recovery/decision state NEVER shared across positions.
  ├─ feature-engine.ts           Multi-timeframe causal features from M1 candles
  │                              (composed M5/M15/M30/H1/H4) + broker mark + path
  │                              telemetry + spread + session + data-freshness.
  │                              Every feature carries availability; no fabricated bars.
  ├─ detectors.ts                Deterministic momentum-exhaustion detector +
  │                              pullback/reversal classifier (structure break, RSI,
  │                              EMA slopes, ADX-style trend strength, velocity).
  ├─ recovery-predictor.ts       P(recover to X within H minutes) for H ∈
  │                              {1,3,5,10,15,30,60,120}: parametric survival-style
  │                              baseline (deterministic, no training required) +
  │                              versioned model override via registry (SHADOW first).
  ├─ thesis-invalidation.ts      Entry-thesis invalidation from route + structure +
  │                              adverse excursion vs route-specific budgets.
  ├─ giveback-controller.ts      Dynamic giveback tolerance: base retention as a
  │                              function of peak-R, widened/narrowed by volatility,
  │                              momentum, reversal probability, recovery probability,
  │                              structure integrity, position age, spread expansion and
  │                              execution cost — continuous, no fixed capture %.
  ├─ expected-exit-value.ts      Net EV comparison of HOLD / CLOSE_FULL / CLOSE_HALF /
  │                              TIGHTEN_STOP using recovery probabilities, TP/SL
  │                              geometry, costs and opportunity cost of premature exit.
  ├─ decision-ensemble.ts        Combines detector signals + EV arbitration + mandatory
  │                              safety vetoes into ONE decision with reason codes;
  │                              explicit action precedence and hysteresis.
  ├─ execution-safety.ts         Idempotent (decisionId) execution adapter: per-position
  │                              locks, account-level authorization, partial-close
  │                              lot validation (min/increment), never-widen stop
  │                              invariant, broker-confirmation requirement, duplicate
  │                              close prevention, reconciliation-deferred states.
  ├─ decision-evidence.service.ts Append-only decision evidence (one row per decision,
  │                              full feature snapshot, probabilities, EVs, action,
  │                              reason codes, mode, execution status) + entity + PG
  │                              trigger preventing UPDATE/DELETE (PR #1074 pattern).
  ├─ model-registry.service.ts   Versioned model registry with mode pinning
  │                              (SHADOW-first), artifact hashing, promotion gates.
  └─ apg.controller.ts           Read-only status/projection API for the dashboard.
```

Migration `1796300000000-CreateApgDecisionEvidence.ts` adds `trading.apg_decision_evidence`
(append-only) and `trading.apg_model_registry`. Trade entity gains close reason
`APG_PROTECTIVE_CLOSE`. `trading.module.ts` registers `ApgModule`. Nothing else in the
production tree changes; the guardian is invoked from the deployed
`LiveDemoProfitProtectionService.runOnce` telemetry step behind
`IREXPRO_APG_MODE` (default `SHADOW`) — one call per verified position per 5s tick,
reusing the already-verified snapshot (no second broker connection).

## 3. Decision semantics

**Inputs** (all decision-time only): broker net P&L mark (fresh ≤10s), verified position
identity, original SL/TP, initial risk R, entry route, M1 candles (completed bars only,
freshness ≤90s, positive-quote-sample required), composed higher TFs from the same M1
stream, path telemetry (MFE/MAE/giveback/age/observation count), spread, session.

**Tick algorithm** (per position, ≤ a few ms budget):
1. Update lifecycle state (peak, pullback depth, recovery attempts, age).
2. Compute feature vector (with explicit availability flags).
3. Run detectors → candidate situation classes with confidence.
4. Estimate recovery probabilities at target levels (peak, TP, breakeven).
5. Compute dynamic giveback floor.
6. Compute EV for HOLD / CLOSE_FULL / CLOSE_HALF / TIGHTEN_STOP.
7. Ensemble arbitration (§4) → decision + reason codes.
8. Persist evidence (always) and, only in DEMO_ACTIVE with all safety proofs,
   dispatch through execution-safety.

**Actions**: `HOLD`, `TIGHTEN_STOP` (stop moves to max(current stop, floor) for BUY
— never widens original risk boundary), `CLOSE_HALF` (respects min lot/increment;
falls back to CLOSE_FULL when below min), `CLOSE_FULL`.

**Hysteresis**: a close decision requires the situation class to persist for 2
consecutive ticks (10s) OR emergency class (reversal-confirmed + EV strongly negative)
for 1 tick; a TIGHTEN that was applied cannot re-widen.

## 4. Arbitration precedence (single ordered authority chain)

```
broker terminal state (position gone)      → NO_ACTION (reconciliation owns)
mandatory safety (kill switch, daily loss) → preserved, never suppressed
manual owner action                        → preserved (existing close reasons win)
approved APG decision (DEMO_ACTIVE only)   → acts if nothing above fired
legacy protections P1–P9                   → remain in force untouched
```

APG never blocks, delays or vetoes P1–P9, the AI exit orchestrator, or manual closes.
Its own actions are additional and risk-reducing only.

## 5. Modeling policy (honest ML posture)

The deterministic baseline (parametric recovery hazard + rule ensemble) ships
**functional without any training data** so the subsystem is complete and testable now.
The ML overlay (`services/ai-engine/app/domain/training/apg_train.py`) — gradient-boosted
survival-style recovery models + calibration — is a delivered pipeline that requires the
production forensics export (Phase 1 blocker) before any model can be trained, qualified
and promoted. **No model is promoted by this delivery; the registry starts empty with
the deterministic baseline pinned as `apg-recovery-baseline-v1` (mode: SHADOW-capable,
DEMO-eligible after replay qualification).** The replay engine (Phase 19) provides the
qualification harness; walk-forward (Phase 20) the acceptance study.

## 6. What APG deliberately does NOT do

- No entry signals, no sizing, no new orders, no martingale, no position additions.
- No widening of any stop (original risk boundary is immutable from APG's side).
- No LIVE activation, no DEMO→LIVE authorization path.
- No suppression of daily-loss protection, kill switch, or owner workflow.
- No fabricated market data: every unavailable input degrades the decision to a more
  conservative action with an explicit `DATA_UNAVAILABLE` reason code, never a guess.
