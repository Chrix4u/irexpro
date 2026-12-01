# AI Engine V2 — Entry Signal Families: Results

**Date:** 2026-12-01 · **Branch:** `research/ai-engine-v2-entry-signal-families-20261201`
**Pre-registration:** `AI_ENGINE_V2_ENTRY_SIGNAL_FAMILIES_PREREGISTRATION_20261201.md`
(committed before any evaluation) · **Artifact:**
`runs/v2-entry-signal-campaign-20261201/entry-signal-campaign-20261201.json`
Research-only; nothing activated; the gate remains `NOT_RECOMMENDED`.

## 1. Executive summary

Nine distinct entry-signal families were evaluated single-shot on the
canonical M1 corpus (305/366 pair-months, six majors) with chronological
dev/val/test/holdout splits, a quarterly walk-forward, realistic
Pepperstone Razor costs, a matched random-direction baseline and Holm
correction across 27 family×horizon tests.

**No family is confirmed.** Eight families never produced a valid
dev threshold: at every pre-registered threshold the mean net R was negative
because the round-trip cost (≈0.26–0.47 R at a 5-minute decision frequency)
exceeded a near-zero gross edge. The one family that selected a threshold
(`FALSE_BREAKOUT` at H=240, 709 dev trades) failed validation (−0.60 R),
passed test only with a wide, non-significant interval (+0.30 R, 95% CI
[−0.70, +1.14], randomisation p = 0.68, Holm p = 0.64), and failed the
untouched holdout (−0.29 R, CI [−1.24, +0.74], p = 0.73). The walk-forward
was unstable: the same family selected a threshold in 2025-Q3/Q4 and then
found no valid threshold in 2026-Q1..Q3.

This is a **negative result**, preserved as evidence. No family is
re-tuned, no holdout is reused, and no V2 entry candidate is promoted.
The result is consistent with the prior SIG campaign: the six majors at
5-minute decision frequency do not reward these quote-derived entry
proxies after realistic retail costs.

## 2. Data and method

- Corpus: canonical M1, 305/366 pair-months, hash-verified
  (`census-m1-corpus-20261130Tsession4.json`); pairs AUDUSD, EURUSD,
  GBPUSD, USDCAD, USDCHF, USDJPY; 2021-11..2026-11.
- Features: causal rolling windows on M5 bars aggregated from M1;
  tick-volume-weighted quote pressure, price acceleration, spread
  regime, volatility compression, M5/M15/H1 EMA agreement, RSI-slope
  exhaustion, session filters, failed-breakout reversal and an
  ATR-to-cost ratio. **All are quote-derived proxies; none is signed
  executed order flow.**
- Target: forward mid-price move over H = 60/120/240 minutes, net of the
  frozen Pepperstone Razor round-trip cost (spread + commission + slippage;
  financing zero for intraday holds). Both net pips and net R recorded.
- Partitions by decision time with a one-bar purge: dev 2021-11..2024-12,
  val 2025-01..2025-06, test 2025-07..2025-12, holdout 2026-01..2026-11.
- Threshold selection: once on dev, maximising mean net R subject to at
  least 200 dev trades and a positive mean; frozen before val/test/holdout.
- Walk-forward: quarterly blocks 2025-Q3..2026-Q3; each block selects on
  the prior 12 months only.
- Statistics: moving-block bootstrap (9,999, seed 20261201), two-sided
  sign-randomisation against a matched random-direction baseline (same
  trade times, gross magnitudes and costs), Holm across 27 test
  hypotheses and a separate Holm across 27 holdout hypotheses.
- Acceptance: test mean net R > 0 with CI excluding 0 and randomisation
  p < 0.05; paired delta > 0 with CI excluding 0; holdout mean net R > 0
  with CI excluding 0; Holm p < 0.05 on test.

## 3. Dev selection (pooled six pairs)

| family | horizon | threshold | dev trades | mean gross R | mean cost R | mean net R | status |
|---|---|---|---|---|---|---|---|
| QUOTE_PRESSURE | H60 | 0.05 | 549,741 | -0.016 | 0.364 | -0.381 | NO_VALID_THRESHOLD |
| QUOTE_PRESSURE | H120 | 0.05 | 545,906 | -0.010 | 0.364 | -0.373 | NO_VALID_THRESHOLD |
| QUOTE_PRESSURE | H240 | 0.05 | 536,110 | 0.032 | 0.365 | -0.333 | NO_VALID_THRESHOLD |
| ACCELERATION | H60 | 0.05 | 521,444 | -0.024 | 0.362 | -0.387 | NO_VALID_THRESHOLD |
| ACCELERATION | H120 | 0.05 | 517,515 | -0.026 | 0.362 | -0.388 | NO_VALID_THRESHOLD |
| ACCELERATION | H240 | 0.05 | 508,355 | -0.019 | 0.363 | -0.382 | NO_VALID_THRESHOLD |
| SPREAD_REGIME | H60 | 1 | 402,821 | -0.010 | 0.352 | -0.362 | NO_VALID_THRESHOLD |
| SPREAD_REGIME | H120 | 1 | 401,269 | -0.017 | 0.352 | -0.369 | NO_VALID_THRESHOLD |
| SPREAD_REGIME | H240 | 1 | 395,647 | -0.009 | 0.352 | -0.362 | NO_VALID_THRESHOLD |
| VOL_COMPRESSION | H60 | 0.10 | 311,896 | -0.012 | 0.438 | -0.450 | NO_VALID_THRESHOLD |
| VOL_COMPRESSION | H120 | 0.10 | 307,044 | -0.006 | 0.439 | -0.444 | NO_VALID_THRESHOLD |
| VOL_COMPRESSION | H240 | 0.10 | 296,259 | 0.013 | 0.443 | -0.431 | NO_VALID_THRESHOLD |
| MTF_AGREEMENT | H60 | 1 | 1,077,112 | -0.009 | 0.362 | -0.371 | NO_VALID_THRESHOLD |
| MTF_AGREEMENT | H120 | 1 | 1,069,280 | -0.010 | 0.362 | -0.371 | NO_VALID_THRESHOLD |
| MTF_AGREEMENT | H240 | 1 | 1,050,039 | -0.014 | 0.362 | -0.376 | NO_VALID_THRESHOLD |
| EXHAUSTION | H60 | 2.0 | 250,446 | 0.035 | 0.360 | -0.326 | NO_VALID_THRESHOLD |
| EXHAUSTION | H120 | 2.0 | 248,814 | 0.037 | 0.360 | -0.323 | NO_VALID_THRESHOLD |
| EXHAUSTION | H240 | 2.0 | 244,677 | 0.017 | 0.361 | -0.344 | NO_VALID_THRESHOLD |
| SESSION | H60 | 1 | 452,754 | -0.017 | 0.264 | -0.281 | NO_VALID_THRESHOLD |
| SESSION | H120 | 1 | 453,487 | -0.033 | 0.264 | -0.296 | NO_VALID_THRESHOLD |
| SESSION | H240 | 1 | 453,135 | -0.072 | 0.264 | -0.336 | NO_VALID_THRESHOLD |
| FALSE_BREAKOUT | H60 | 0.05 | 9,761 | 0.127 | 0.395 | -0.268 | NO_VALID_THRESHOLD |
| FALSE_BREAKOUT | H120 | 0.05 | 9,688 | 0.155 | 0.395 | -0.240 | NO_VALID_THRESHOLD |
| FALSE_BREAKOUT | H240 | 0.20 | 709 | 0.761 | 0.470 | 0.291 | SELECTED |
| COST_AWARE | H60 | 2.0 | 437,542 | -0.013 | 0.280 | -0.293 | NO_VALID_THRESHOLD |
| COST_AWARE | H120 | 2.0 | 434,159 | -0.021 | 0.280 | -0.301 | NO_VALID_THRESHOLD |
| COST_AWARE | H240 | 2.0 | 424,086 | -0.075 | 0.280 | -0.355 | NO_VALID_THRESHOLD |

The dominant pattern is a **cost drag**: mean gross R is within ±0.08 of
zero for 25 of 27 family×horizon cells, while mean cost R is 0.26–0.47.
Only `FALSE_BREAKOUT` H240 produces a positive dev mean net R, and it does
so on a rare 709-trade subset.

## 4. The only selected family fails out-of-sample

`FALSE_BREAKOUT` H240 (threshold 0.20, 709 dev trades):

| partition | trades | mean net R | 95% CI | randomisation p | Holm p |
|---|---|---|---|---|---|
| val | 139 | -0.603 | [-1.840, +0.647] | 0.400 | — |
| test | 128 | +0.300 | [-0.705, +1.135] | 0.681 | 0.641 |
| holdout | 267 | -0.294 | [-1.240, +0.742] | 0.727 | 0.686 |

- H1 fails: the test CI includes zero and the randomisation p is 0.68.
- H2 fails: the paired delta is +0.77 but its CI is [-0.22, +1.61],
  including zero.
- H3 fails: the holdout mean is negative and its CI includes zero.
- The walk-forward selects a threshold only in 2025-Q3 and 2025-Q4; in
  2026-Q1, 2026-Q2 and 2026-Q3 the 12-month lookback has no threshold with
  a positive mean net R and at least 200 trades.

**Verdict: TEST_FAIL. Family closed as a negative result.**

## 5. Why the result is credible

- **Pre-registration before any data contact.** The families, grids,
  splits, costs, statistics and acceptance rules were committed before the
  first run. No threshold was changed after seeing val/test/holdout.
- **Chronological and walk-forward.** Dev ends 2024-12; val 2025-H1; test
  2025-H2; holdout 2026-01..2026-11. The holdout was read exactly once,
  after the test verdicts were frozen.
- **Leakage controls.** Features use only bars whose close is at or before
  the decision time; higher-timeframe EMAs are causal spans, not resampled
  future bars; targets use future M1 closes with a 5-minute gap guard; a
  one-bar purge sits at every partition boundary. The test suite includes a
  future-mutation invariance check.
- **Realistic costs.** The frozen Pepperstone Razor cost model includes
  spread, $7/lot round-trip commission and 0.2-pip slippage. The cost is
  expressed in ATR units at the decision price, so low-volatility periods
  are not flattered.
- **Multiple-testing control.** Holm across 27 test hypotheses and a
  separate Holm across 27 holdout hypotheses. The one selected family has
  Holm p = 0.64 on test.
- **Matched baseline.** The sign-randomisation preserves trade timing,
  frequency, gross magnitude and cost; it destroys only direction. The
  observed mean is not distinguishable from that baseline.

## 6. Limitations and what this does not show

- **No order-flow evidence.** Tick volume is a quote-count proxy; spread is
  a liquidity/cost proxy; wick/close-location is a price-path proxy. None
  measures aggressor-side executed volume. A true order-flow study requires
  the tick corpus with bid/ask and trade flags, which this sandbox does not
  have.
- **No actual broker execution.** Outcomes are mid-price marks net of a
  frozen cost model, not fills. Slippage is an assumption, not a measured
  distribution.
- **Decision frequency.** A 5-minute grid is cost-dominated for these
  instruments. A lower-frequency grid (15/60-minute) or a higher-ATR
  filter could change the cost-to-edge ratio; that is a different,
  separately pre-registered study, not a re-tune of this holdout.
- **Family design.** The rules are deliberately simple and fixed. A more
  expressive model (e.g., regularised cross-family combination) could
  capture interactions, but it would need its own pre-registration,
  walk-forward and multiplicity control.
- **Survivorship and coverage.** 61 provider-refused/defective months are
  absent; the corpus is the restored canonical set, not a complete
  2021–2026 history. The missing months are disclosed in the census.

## 7. Consequences for V2

- No entry-signal family from this study is admitted to a V2 candidate.
- The V2 challenger's existing entry score remains the frozen V1 composite
  with its confidence floor and reversal veto; this study does not modify
  it.
- The next genuinely new information source is **tick-level order flow**
  (bid/ask plus trade flags), which requires durable tick storage and a
  streaming feature pipeline. That is a new pre-registration, not a
  continuation of this holdout.
- Gate remains `NOT_RECOMMENDED`. No production, LIVE, broker or promotion
  change.

## 8. Reproducibility

```bash
python3 apps/api/scripts/research/v2_entry_signal_tests.py
python3 apps/api/scripts/research/v2_entry_signal_campaign.py --phase prepare
python3 apps/api/scripts/research/v2_entry_signal_campaign.py --phase run
```

The artifact records the pre-registration path, corpus census SHA-256,
seed, bounds, families, selection, partitions, walk-forward, Holm tables
and verdicts. The original artifacts are preserved; nothing is overwritten.
