# AI Engine V2 — SIG-TM-D1: Cost-Dominance Floor Study Pre-Registration

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed before any TM-D1 simulation is run.
**Motivation:** the TM campaign's quantified discovery (backlog SIG-TM-D1):
ATR-proportional barrier brackets are untradeable at low volatility — when
ATR(24×H1) shrinks to 1–3 pips, a fixed round-trip cost of 1.0–1.8 pips is
30–100 %+ of the risk unit and ATR-normalised losses explode to −2…−9 R.
P5 answered this by SKIPPING cost-dominated entries (15× per-trade
expectancy improvement). TM-D1 pre-registers the complementary, rival
answer: a barrier construction with a **cost-dominance floor** that keeps
every trade but guarantees the stop is never cost-dominated.

## 0. Mandate and honest scope

Research-only; nothing is activated, merged or deployed; the V1 production
Champion is untouched. The frozen entry rule is the TM campaign's
zero-edge hourly continuation entry — chosen precisely because any
expectancy change attributable to barrier construction is visible without
a directional edge confounding it. As stated in the TM pre-registration:
no exit policy can conjure positive expectancy from a zero-edge entry;
the primary endpoint below tests CONSTRUCTION VALUE (Δ vs the unfloored
policies), not positive expectancy.

## 1. Frozen entry set, models, simulation mechanics

Identical to the TM campaign (`AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md`
§1–4), imported verbatim: hourly decision grid, continuation direction,
next-M1-open entry, 1×ATR(24×H1) risk unit, the four frozen dev-trained
models (mag/mfe/mae/dur, seed 20261129), M1 first-passage simulation with
conservative same-bar ties, close-based trailing, Pepperstone Razor costs
+ 0.2-pip slippage + 2.5% p.a. financing, gap handling. Windows: test
2026-01..03 (reference only) and beyond 2026-04..10 (untouched; primary).
No parameter is re-tuned; no threshold is searched.

## 2. The P6 cost-dominance floor (fixed formula)

For each trade, with round-trip cost `RT` (pips, pair-specific, from the
frozen cost model), pip size `pip`, and the reference ATR `atr`:

- `rt_atr = RT · pip / atr` (the cost expressed in ATR units)
- `floor = 3.0 · rt_atr` (the stop/target is never closer than 3× the
  round-trip cost, so cost ≤ 1/3 of the risk unit)
- **SL = max( clip(mae, 0.5, 2.0), floor )** — the P4 adaptive stop,
  floored
- **TP = max( clip(0.8·mfe, 0.5, 3.0), floor )** — the P4 adaptive
  target, floored (the bracket keeps both sides ≥ 3× cost)
- Duration exit min(H, 1.25·dur) and trailing protection exactly as P4.
- **No entry filter**: P6 takes every trade — the floor is the
  alternative to selection, so filtering would confound the comparison.

The multiple 3.0 is frozen from the TM campaign's P5 cost filter
(`COST_FILTER_MULT`); it is not searched here. The floor is deliberately
uncapped: in dead sessions 3×RT is ~4–11 pips — small in absolute terms,
large only in shrunken-ATR units; that asymmetry is the mechanism under
test. In normal regimes (ATR ≳ 7 pips for EURUSD-like costs) the floor
sits below the 0.5-ATR clip and P6 degenerates to P4 — the floor binds
exactly and only in the cost-dominated regime the TM campaign identified.

## 3. Policies compared (no others; no search)

- **P0** naive 1-ATR SL/TP (TM campaign baseline, unchanged)
- **P4** full AI management, unfloored (TM campaign, unchanged)
- **P5** P4 + cost-aware skip (TM campaign, unchanged; reported as the
  selection alternative — no new hypothesis attached to P5)
- **P6** P4 + cost-dominance floor (this study; §2)

All four run on the identical frozen entry rows of the TM campaign. P6
and P4 differ ONLY by the floor (isolated construction delta); P6 vs P0
is the total management+floor delta.

## 4. Endpoints and acceptance (frozen)

**Primary normalization — net-R (policy-stop units), stated up front:**
the floor changes stop distances by construction, so per-trade net-ATR is
not comparable across P6/P4/P0 (an identical pip loss divides by a
different ATR-normalised stop). Net-R — net return divided by the
policy's own stop distance — is the standard bracket-construction
normalisation and was a pre-registered secondary in the TM campaign. Both
net-R and net-ATR are reported for every policy; the PRIMARY endpoint
family uses net-R.

Primary family (Holm-adjusted, m = 2, α = 0.05; 9,999-replicate paired
moving-block bootstrap, seed 20261129, on the untouched window):

- **H1 (floor value over adaptive management):**
  Δ = mean net-R(P6 − P4) > 0 with CI excluding 0.
- **H2 (floor value over naive):**
  Δ = mean net-R(P6 − P0) > 0 with CI excluding 0.

PASS reporting: the floor construction is reported as
**FLOOR_DELIVERS_VALUE** iff H1 and H2 both pass Holm on the untouched
window; **FLOOR_INDIFFERENT** if neither rejects; **FLOOR_HARMFUL** if
either Δ is significantly negative. A separate descriptive line reports
whether P6's after-cost mean net-R is positive with CI excluding zero
(the expectancy CHECK — theoretically not expected from a zero-edge
entry, and not the PASS bar for this study).

Secondary (reported, no acceptance role, both windows):
per-trade profit factor, win rate, average loss, profit retention, mean
cost pips, mean hold hours, exit-reason mix, portfolio metrics at 1%
risk with one concurrent position per pair (final equity, max drawdown,
profit factor), the net-ATR means (TM-campaign comparability), the
fraction of trades where the floor binds (floor > unfloored SL), the
cost/risk ratio distribution (RT ÷ SL-price), and the P5-vs-P6
descriptive contrast (selection vs floor on the same rows).

## 5. Integrity rules

- Single-shot: TM-D1 runs once; any re-run, subset re-analysis or
  constant change requires a new pre-registration committed first.
- The frozen TM engine (`v2_tm_engine.py`) is NOT modified; the P6
  parameter construction lives in the TM-D1 runner and is covered by its
  own CI tests (floor binds/harmless regimes, bracket symmetry,
  net-R normalisation, P6-degenerates-to-P4 when the floor is inert).
- Result artifact: `runs/v2-sig-campaign-20261129/sig-tmd1-20261130.json`
  + `docs/research/AI_ENGINE_V2_TMD1_RESULTS_20261130.md`.
- Research-only. Never order authority. No production imports.
