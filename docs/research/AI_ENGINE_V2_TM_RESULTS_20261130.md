# AI Engine V2 — SIG-B2/TM Trade-Management Campaign: Results

> ## CORRECTION 2026-11-30 (session 3) — PARTIAL RETRACTION
>
> **Defect found (fixed in `v2_sig_core.py`, permanent regression test in
> `v2_sig_tests.py` §11):** `SIG_PIP_SIZE` wrongly assigned USDCAD and
> USDCHF a pip of 0.01 (the JPY-style pip). Both are five-decimal majors
> with pip 0.0001. Every cost computed for those two pairs was
> ~100× distorted: their simulated round-trip cost was ~0.4 "fake pips"
> = ~41 real pips against a ~10-pip ATR risk unit.
>
> **Retracted (contaminated by the defect):** the USDCAD/USDCHF trades
> in every policy; all six-pair aggregates (P0..P5 means, Δs, profit
> factors, drawdowns); the **P5 "15× per-trade expectancy improvement"
> claim** (P5's skips were ~exactly the two poisoned pairs — with
> corrected pips the pre-registered 3×RT filter skips ~0% of trades on
> every pair); and the **"cost-dominated dead zone" characterization**
> (corrected round-trip costs are 9–14% of a 1-ATR risk unit at median,
> not 30–100%+).
>
> **Unaffected:** the four confirmed volatility-structure signals
> (H6/H8/H9 are pip-free ATR/log-return quantities — verified chain,
> baselines and untouched replication stand); the simulator mechanics
> (first-passage, ties, trailing, duration — separately tested); the
> theoretical statement that a zero-edge entry cannot be made positive
> by exits; and every conclusion that was already negative (H10's FAIL
> verdict is safe a fortiori — the defect made those pairs MORE
> negative).
>
> **Corrected quantification:** the corrected isolation ladder (P0/P4/P5
> with the pip fix) is re-measured on the corpus-loss-reproducible
> subset (Amendment #1: EURUSD/GBPUSD full Apr–Oct, USDJPY from May,
> AUDUSD April; beyond-window primary) and published in
> `AI_ENGINE_V2_TMD1_RESULTS_20261130.md` together with the P6 floor
> study (TM-D1 Amendment #2). The full six-pair, two-window
> recomputation is impossible: 29 of the view's 78 pair-months were
> lost from the sandbox and HistData now serves revised vintages
> (bit-exact restoration impossible — see TM-D1 Amendment #1).

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Pre-registration:** `AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md`
(committed BEFORE any TM simulation) · **Artifact:**
`runs/v2-sig-campaign-20261129/sig-tm-campaign-20261130.json`
**(artifact below reflects the DEFECTIVE pip table — see correction
above before citing any number in it)**

## 1. Executive summary

The four confirmed volatility-structure signals were developed into a
research-only AI Trade Management Engine (adaptive stops, dynamic
targets, profit protection, duration exits, cost-aware selection) and
evaluated on identical entries (hourly grid, continuation direction,
next-M1-open entry, 1×ATR(24×H1) risk unit) across six pre-registered
policies, six pairs, and two windows (test 2026-01..03 and the untouched
beyond window 2026-04..10), with Pepperstone Razor costs, financing and
a 9,999-replicate dependence-aware bootstrap.

**The primary endpoint — positive after-cost expectancy — is NOT met by
any policy** (all six Holm-adjusted p = 0.0002, means significantly
negative). This is the theoretically expected outcome stated in the
pre-registration: the confirmed signals carry no directional
information, so no exit policy can conjure positive expectancy from a
zero-edge entry. The gate remains `NOT_RECOMMENDED`; nothing is
promoted, activated or deployed.

**The isolation ladder is nonetheless decisive** (operator Phase-3
requirement) and one component dominates everything else:

1. **Cost-aware trade selection (P5) improves per-trade after-cost
   expectancy by 15×** (−1.261 → −0.083 net-ATR on test; −1.548 →
   −0.095 on the untouched window). The trades it skips had a naive
   baseline mean of **−3.54 ATR (test) / −4.31 ATR (beyond)** — the
   cost-dominated dead zones where the ATR-scaled risk unit is so small
   that fixed round-trip costs (1.0–1.8 pips) exceed any plausible
   barrier outcome.
2. **Adaptive barriers / trailing / duration exits contribute real but
   small improvements** (+0.017 to +0.037 net-ATR per trade,
   statistically significant on both windows).
3. After selection, the surviving trades lose ≈ exactly the transaction
   cost (−0.083 ≈ the campaign's documented no-barrier baseline of
   ≈ −0.08 R), i.e. gross edge ≈ 0 — the honest signature of a
   zero-edge entry perfectly managed: it cannot be made positive, but
   the catastrophic regimes are removed.

## 2. Results (mean net-ATR per trade; paired Δ vs P0, 9,999-replicate MBB)

| policy | test n | test mean | test Δ vs P0 [CI] | beyond n | beyond mean | beyond Δ vs P0 [CI] |
|---|---|---|---|---|---|---|
| P0 naive (1-ATR SL/TP) | 9,151 | −1.261 | — | 21,082 | −1.548 | — |
| P1 adaptive barriers | 9,151 | −1.245 | +0.017 [+0.002,+0.031] | 21,082 | −1.531 | +0.017 [+0.007,+0.027] |
| P2 + duration exit | 9,151 | −1.246 | +0.015 [+0.001,+0.029] | 21,082 | −1.542 | +0.006 [−0.003,+0.015] |
| P3 + trailing protection | 9,151 | −1.225 | +0.037 [+0.022,+0.051] | 21,082 | −1.517 | +0.031 [+0.021,+0.040] |
| P4 full management | 9,151 | −1.231 | +0.030 [+0.015,+0.045] | 21,082 | −1.528 | +0.021 [+0.010,+0.030] |
| **P5 + cost-aware selection** | 6,091 | **−0.083** | +0.035 [+0.016,+0.053] | 13,878 | **−0.095** | +0.019 [+0.007,+0.031] |

P5's skipped subsets: 3,060 test trades (P0 mean −3.537) and 7,204
beyond trades (P0 mean −4.310) — selection, not exit engineering, is
where the value lives. All paired Δ CIs exclude zero except P2 on the
beyond window.

Secondary endpoints: P5 lifts per-trade profit factor from 0.166 → 0.744
(test) and 0.130 → 0.692 (beyond); portfolio max drawdown at 1% risk
falls from 100% (ruin) → 93.8% / 99.9%. Still unprofitable — the
objective is positive after-cost expectancy, not reduced losses, and
that bar is not met.

## 3. The cost-dominance mechanism (why naive 1-ATR brackets lose 1.3–1.5 ATR)

The campaign's risk unit, ATR(24×H1), is the mean hourly true range
(~10.7 pips for EURUSD at median, with a long left tail into 1–3 pips in
dead sessions). A stop/target bracket at 1×ATR in such regimes risks
1–3 pips against a fixed round-trip cost of 1.0–1.8 pips — cost is
30–100%+ of the risk unit, so ATR-normalised losses explode to −2 … −9
R. The pre-registered P5 filter (skip iff predicted magnitude < 3× RT
cost) removes exactly this regime. This is a genuine, quantified
discovery about barrier construction under realistic retail costs:
**ATR-proportional brackets are untradeable at low volatility; any
production-grade construction must include a cost-dominance floor.**

## 4. Engine verification

The simulator is under permanent truth-table tests
(`v2_tm_tests.py`, wired into CI): long/short first-passage, conservative
same-bar ties, trailing activation/exit levels, duration exits
referenced to the decision time, cost-filter behaviour, portfolio
accounting and concurrency caps. Two defects were caught and fixed by
these tests before any campaign run: a pandas label-slicing off-by-one
in exit times, and a wrong-side barrier transform for shorts.

## 5. Honest path forward

- **SIG-TM2 (pre-registered follow-up):** replay the SAME management
  layer on the V1 Champion's actual historical entry signals (requires
  the V1 signal-history export) — the only setting where management
  intelligence can legally touch live expectancy.
- **SIG-B3:** Dukascopy alternative-source fetch for the 11
  provider-defective corpus months (separate directory, never spliced).
- **SIG-B4/B5:** economic-event calendar integration and
  regime-conditional evaluation (pre-registered before running).
- The management engine itself (code, tests, artifacts) is committed and
  reusable research infrastructure; nothing is activated.

*Research-only. Never order authority. Both positive and negative
results recorded. The V1 production Champion is untouched.*
