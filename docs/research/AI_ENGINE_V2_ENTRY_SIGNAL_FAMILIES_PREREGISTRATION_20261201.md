# AI Engine V2 — Entry Signal Families: Pre-Registration

**Date:** 2026-12-01 · **Branch:** `review/pr903-independent-release-review-20261201`
(research module; no production authority)
**Status:** PRE-REGISTERED — committed BEFORE any feature, threshold or
outcome is evaluated.
**Scope:** research-only. No order authority, no broker execution, no LIVE
change, no promotion. V2 remains `NOT_RECOMMENDED`.

## 1. Motivation and distinction from prior work

The existing V2 challenger shares the V1 nine-term composite entry score and
adds a confidence floor, a reversal veto and risk-fraction sizing. That is a
**gate/overlay on the same entry signal**, not a new information source. The
prior SIG campaign closed its directional families and its event family as
negative. This study asks a different question: do distinct, economically
motivated **entry** signal families carry after-cost information that the
V1 composite does not?

The families are computed from M1 midpoint OHLC, tick-volume counts and
spread points. **None of them is signed executed order flow.** They are
quote-derived proxies:

- tick-volume-weighted directional pressure is a **quote-activity** proxy,
  not aggressor volume;
- spread is a **liquidity/cost** proxy, not a queue-pressure measurement;
- wick/close-location is a **price-path** proxy, not a tape reading.

No claim of order-flow evidence is made. Any result is a proxy result.

## 2. Data and decision grid (frozen)

- Corpus: the canonical M1 corpus, 305/366 pair-months, hash-verified
  (`census-m1-corpus-20261130Tsession4.json`); six pairs
  `AUDUSD, EURUSD, GBPUSD, USDCAD, USDCHF, USDJPY`.
- Bars: M1 midpoint OHLC, `tick_volume` (quote count), `spread_points`.
- Decision grid: every M5 close (`ct % 300 == 0`). A decision at time `D`
  may use only bars whose close `ct <= D`.
- Target: forward mid-price move from `D` to the last M1 close
  `<= D + H*60` for `H in {60, 120, 240}` minutes. Net of the frozen
  Pepperstone Razor round-trip cost (spread + commission + slippage;
  financing is zero for intraday holds and is reported if an overnight line
  is crossed). Both net pips and net R (ATR-normalised) are recorded.
- Partitions by **decision time**, with a one-bar purge at each boundary:
  dev `2021-11-01..2024-12-31`, val `2025-01-01..2025-06-30`,
  test `2025-07-01..2025-12-31`, holdout `2026-01-01..2026-11-30`.
- Walk-forward: quarterly blocks `2025-07..2026-09`; each block selects
  thresholds on the prior 12 months only, then evaluates the block. No
  threshold is selected on the block being evaluated.

## 3. Signal families (fixed before evaluation)

Each family has a fixed direction rule and a fixed threshold grid. The
threshold is selected **once on dev** by maximising mean net R subject to at
least 200 dev trades and a positive mean; if no threshold qualifies, the
family is marked `NO_VALID_THRESHOLD` and is not evaluated further. The
selected threshold is frozen before val/test/holdout are read.

1. **QUOTE_PRESSURE** — tick-volume-weighted signed 1-minute moves over the
   last 60 minutes and 15 minutes. Long if `imb60 > t` and `imb15 > 0`;
   short if `imb60 < -t` and `imb15 < 0`. Grid `t in {0.05, 0.10, 0.15,
   0.20, 0.30}`.
2. **ACCELERATION** — second difference of M5 close in ATR units, with the
   M5 EMA48 trend filter. Long if `accel > t` and `close > ema48`; short if
   `accel < -t` and `close < ema48`. Grid `t in {0.05, 0.10, 0.20, 0.30,
   0.50}`.
3. **SPREAD_REGIME** — MTF agreement only when the current spread is below
   its rolling 60-bar median (`spreadZ < 0`). Long if `mtf >= t`; short if
   `mtf <= -t`. Grid `t in {1, 2, 3}`.
4. **VOL_COMPRESSION** — 30-minute ATR divided by 6-hour ATR below
   `1 - t`, with an expanding M5 range and EMA48 trend. Long if compression
   and `close > ema48` and `rangePct > 0.5`; short if compression and
   `close < ema48` and `rangePct > 0.5`. Grid `t in {0.10, 0.20, 0.30, 0.40}`.
5. **MTF_AGREEMENT** — sign agreement of EMA12−EMA48 on M5, M15 and H1.
   Long if `mtf >= t`; short if `mtf <= -t`. Grid `t in {1, 2, 3}`.
6. **EXHAUSTION** — RSI14 three-bar slope against the EMA48 trend, with
   wick rejection. Long if `rsiSlope < -t` and `wick > 0` and `close < ema48`;
   short if `rsiSlope > t` and `wick < 0` and `close > ema48`.
   Grid `t in {2, 4, 6, 8}`.
7. **SESSION** — MTF agreement only during London (07–12 UTC) and New York
   (12–17 UTC) sessions. Long if `mtf >= t`; short if `mtf <= -t`.
   Grid `t in {1, 2, 3}`.
8. **FALSE_BREAKOUT** — a 20-bar breakout whose M5 close returns inside the
   prior extreme, with quote-pressure agreement. Long after a failed
   breakdown if `imb60 > t`; short after a failed breakout if `imb60 < -t`.
   Grid `t in {0.05, 0.10, 0.15, 0.20}`.
9. **COST_AWARE** — MTF agreement only when the ATR-to-cost ratio exceeds a
   multiple of the round-trip cost in pips. Long if `mtf >= 2` and
   `atrPips / costPips > m`; short if `mtf <= -2` and the same ratio.
   Grid `m in {2.0, 3.0, 4.0}`.

`mtf` is the sum of the three timeframe signs, in `{-3..3}`. All features
are computed with a causal rolling window; no full-sample normalisation, no
future quantiles, no backward fill.

## 4. Hypotheses and acceptance

For each family `f` and horizon `H`:

- **H1 (after-cost expectancy):** mean net R on test > 0, with a
  moving-block bootstrap 95% CI excluding 0 and a sign-randomisation
  p < 0.05 against a matched random-direction baseline (same trade times,
  same costs).
- **H2 (incremental value):** the paired delta against the matched random
  baseline is > 0 with a 95% block-bootstrap CI excluding 0.
- **H3 (untouched confirmation):** the holdout mean net R > 0 with a 95%
  block-bootstrap CI excluding 0, using the **dev-selected** threshold. The
  holdout is read exactly once, after the test verdicts are frozen.

A family is **confirmed** only if H1 and H2 hold on test after Holm
correction across the 27 family×horizon tests, **and** H3 holds on the
untouched holdout after a separate Holm correction across the 27 holdout
tests. A family that fails any gate is closed as a negative result; no
re-tuning on the holdout.

## 5. Statistics and controls

- Moving-block bootstrap, 9,999 replicates, seed `20261201`, block length
  `n^(1/3)` with the lag-1 inflator (the audited HX rule).
- Sign-randomisation baseline: 9,999 draws; each trade's direction is
  multiplied by an independent Rademacher sign, the cost is unchanged, and
  the mean net R is recomputed. This preserves trade timing, frequency and
  cost structure while destroying directional information.
- Holm step-down across the 27 test hypotheses; a separate Holm across the
  27 holdout hypotheses.
- Per-pair and pooled results are both reported; the pooled result is
  primary because the families are cross-pair constructions. Cross-pair
  dependence is handled by resampling **time blocks** (all pairs in the same
  block move together), not by resampling pairs independently.
- All thresholds, seeds, grids and acceptance rules are fixed in this
  document before the first run. The runner writes the selected thresholds,
  trade counts, means, CIs, p-values and Holm tables to a single artifact.
  Any deviation is recorded as an amendment before the run.

## 6. What would count as a result

A confirmed family would justify a **research-only** V2 entry candidate and
a controlled DEMO comparison. It would **not** justify LIVE promotion,
production execution authority, or a profitability claim. A negative result
closes the family and is preserved as evidence; it is not re-tuned on the
same holdout.

## 7. Explicit non-claims

- No order-flow evidence: all features are quote-derived proxies.
- No actual broker execution: outcomes are mid-price marks net of a frozen
  cost model, not fills.
- No claim of profitability, no claim of V2 superiority, no claim of
  promotion readiness.
- The V1 production Champion and all LIVE controls remain untouched.
