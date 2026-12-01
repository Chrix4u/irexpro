# AI Engine V2 — SIG-B2 / TM Campaign: AI Trade-Management Engine Pre-Registration

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed before any TM simulation is run.
**Inputs:** the four confirmed volatility-structure signals (H6 magnitude,
H8-MFE, H8-MAE, H9 duration), verified on the untouched 2026-04..10 window
(`sig-verify-untouched-sixpair.json`) and dominating ATR/RV/persistence
baselines.

## 0. Mandate and honest scope

The operator directive (2026-11-30) develops the four non-directional
signals into a **research-only AI Trade Management Engine**: adaptive
stops, dynamic targets, profit protection, MFE/MAE forecasting, duration
forecasting, early exits, volatility-adjusted sizing, regime-dependent
trailing, cost-aware selection — then compares against a naive baseline
under identical entries, isolating every component's contribution.

**Theoretical honesty, stated up front:** the confirmed signals carry no
directional information. An entry rule with zero directional edge has
expected after-cost return ≈ −(cost + financing) per trade under ANY exit
policy. Management intelligence can improve profit retention, drawdown,
loss size and cost efficiency, and cost-aware selection can avoid
cost-dominated regimes — but it cannot conjure positive expectancy from a
zero-edge entry. The primary endpoint therefore tests exactly this, and a
negative result is a legitimate, expected outcome. Nothing here activates,
merges or deploys anything; the V1 production Champion is untouched.

## 1. Frozen entry construction (identical for every policy)

- Decision grid: M1 bars whose close time is exactly on the hour
  (campaign grid), H = 240, all six pairs.
- Direction: the campaign's frozen continuation rule — long iff the
  elapsed-time past-240-minute return is positive (Stage-D convention).
- Entry: the open of the next M1 bar after the decision.
- Risk unit: 1 × ATR24h (H1 24-bar ATR at decision time).
- Windows: **test** = 2026-01..03 (decision time), **beyond** =
  2026-04..10 (untouched by any fit; the primary verification window).
  No TM parameter is calibrated on either window.
- The V1 production Champion's proprietary entry/management is NOT
  replicated; P0 below is the V1-consistent naive construction that the
  SIG campaign's Stage D used. The comparison therefore isolates the
  MANAGEMENT layer under identical entries (operator Phase-3 requirement).

## 2. Frozen models

The four frozen dev-trained models (HistGradientBoostingRegressor,
111 features, seed 20261129 — Stage-B-exact recipe), trained ONLY on the
original campaign dev partition (≤ 2025-03). Predictions per decision:
`mag` = E[|r_H|] (log-return units), `mfe`/`mae` = E[excursion] (ATR
units), `dur` = E[log seconds-to-(1,1)-barrier | hit] → exp, clipped to
[30 min, H]. The duration model's barrier grid (1,1) is used as a
holding-time prior for adaptive barriers — a documented approximation.

## 3. Policies (fixed formulas — no search, no tuning, ever)

- **P0-naive (baseline):** SL 1.0 ATR, TP 1.0 ATR, time exit at H.
- **P1-adaptive-barriers:** SL = clip(mae, 0.5, 2.0) ATR;
  TP = clip(0.8 × mfe, 0.5, 3.0) ATR; time exit at H.
  (Stop beyond the predicted adverse excursion; target at 80% of the
  predicted favourable excursion — exit before reversion.)
- **P2-duration:** P1 + time exit at min(H, 1.25 × dur).
- **P3-trailing:** P1 + profit protection: once favourable excursion
  ≥ 0.5 × TP distance, activate a trailing stop at
  0.5 × clip(mae, 0.5, 2.0) ATR behind the best price, never loosened;
  SL/TP/time exits as P1.
- **P4-full:** P1 + duration time exit + trailing protection (P2 ∧ P3).
- **P5-cost-aware:** P4 + entry filter: skip the trade iff
  mag × entry price / pip < 3 × round-trip cost pips for the pair
  (predicted movement cannot plausibly clear costs — the trade is a
  cost-dominated dead zone).
- **Sizing (all policies, pre-registered):** risk budget 1% of equity per
  trade with the policy's own stop distance converted to R = 1 at the
  stop; reported both in net-ATR units (comparable across policies) and
  net-R (policy-stop units). Portfolio simulation caps concurrency at 1
  position per pair (identical rule for every policy).

Isolation ladder: P1−P0 = adaptive barriers; P2−P1 = duration exit;
P3−P1 = trailing; P4−P1 = both; P5−P4 = cost-aware selection.

## 4. Simulation mechanics (frozen)

- M1-path first-passage with the campaign's conservative same-bar tie
  rule (SL wins ties); trailing evaluated bar by bar on M1 closes, fills
  at the stop level (no intrabar stop-slippage beyond the frozen
  0.2-pip component).
- Costs: Pepperstone Razor RT (spread + $7/lot commission at live pip
  value + 0.2 pips slippage) + financing 2.5% p.a. per 22:00 UTC line
  crossed (HX F-2 parity), per pair.
- Trades that hit a barrier: exit at the barrier level. Time exits: at
  the M1 close at/after the exit time.
- Weekends/gaps: exits only on available bars; gap opens beyond a stop
  fill at the first available open (documented; counted in results).

## 5. Endpoints and acceptance (frozen)

- **Primary:** after-cost per-trade mean return in net-ATR units, with a
  9,999-replicate moving-block bootstrap CI. A policy PASSES only if
  mean > 0 with CI excluding 0 on BOTH the test and beyond windows.
- **Comparative (operator Phase 3):** paired Δ(policy − P0) mean net-ATR
  with a 9,999-replicate paired MBB CI excluding 0 on BOTH windows.
- **Secondary (descriptive, no pass/fail):** profit retention
  (realized net / MFE, positive-MFE trades), max drawdown and profit
  factor from the 1%-risk portfolio simulation, average loss, mean cost
  per trade, trades taken, exit-reason mix.
- Family-wise honesty: the six policies are one family; any claim of a
  PASS reports Holm-adjusted p-values across the six primary tests.

## 6. Verification discipline

Seeds 20261129; every artifact JSON records code commit, input dataset
sha256 and seed; the runner is committed BEFORE the first full run; both
positive and negative results are recorded; no re-specification loops —
if every policy fails the primary endpoint, the honest outcome is a
documented negative result with the isolation table, and the gate for
promotion stays closed.

*Research-only. Never order authority. No production activation, broker
execution, or real-money promotion.*
