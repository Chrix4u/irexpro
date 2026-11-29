# iRexPro V2 — HX Phase: Historical Intelligence Validation and Expansion — Results

Phase: **Historical Intelligence Validation and Expansion** (operator
directive 2026-11-29, items 1–11; bootstrap-resolution, clock-validation
and corpus-reconciliation directives of 2026-11-29 #2).
Campaign artifact: `runs/v2-hx-campaign-20261129/hx-results.json`
(file SHA-256 `6aa38d48ddacf40b63d0b1c7151cde291da7ef6e80575c67b08540c10477e590`,
11,787,844 bytes).
Fresh diagnostic: `runs/v2-hx-campaign-20261129/usdjpy-fresh-diagnostic.json`
(file SHA-256 `98cc097be82d448f98cfd13bfda522c5ae6c0e6162e36d3464f73bd62e2b83fc`,
14,441 bytes).
Both artifacts are deterministic: every per-symbol chunk was re-run and
produced byte-identical checkpoints; consecutive `--assemble` runs
produce byte-identical artifacts.
Branch: `research/ai-engine-v2-champion-challenger-20261127`.

This is the SECOND honest rebuild of the campaign. The corpus is now the
restored complete five-year set (see §2 and the reconciliation report
`AI_ENGINE_V2_HX_CORPUS_RECONCILIATION_20261129.md`); all mean-R
intervals below are moving-block bootstrap CIs at **9,999 replicates**
(directive 2026-11-29 #2), up from 2,000 in the previous rebuild.

## 1. Headline verdict

**Gate: NOT_RECOMMENDED.** No candidate, on any pair, at any horizon,
achieves a positive after-cost mean R whose dependence-aware confidence
interval excludes zero on the sealed test partition. Zero primary-family
cells survive Holm correction; zero cells of any model survive
Benjamini-Hochberg. The mild above-chance direction signal persists, but
full realistic costs exceed the gross edge everywhere.

This CONFIRMS and EXTENDS the RH-phase conclusion: the logistic model's
positive-expectancy signal on 12 months did not survive expansion to the
full five years, five horizons, leakage-proof partitions, synchronized
folds, and the full cost model.

## 2. Corpus actually evaluated (restored five-year set)

| Pair | Months | M1 bars | Median spread (pips) |
| --- | --- | --- | --- |
| EURUSD | 61 | 1,827,324 | 0.30 |
| GBPUSD | 61 | 1,825,155 | 0.90 |
| USDJPY | 61 | 1,827,039 | 0.60 |
| AUDUSD | 61 | 1,822,668 | 1.00 |
| USDCAD | 61 | 1,822,980 | 1.30 |
| USDCHF | 61 | 1,818,967 | 0.90 |

Span: 2021-11 .. 2026-11 = 60 historical months + the fresh 2026-11
segment per pair, 366 pair-months, 10,944,133 M1 bars, 749,979,919
ticks. All 366 months re-verified row-for-row against the surviving D1
import manifests (see the reconciliation report). Partitions
(synchronized UTC, availability-assigned): dev ≤ 2026-01-01 (≈ 25.1k
hourly rows per pair), val 2026-01..04 (≈ 2.0k), test 2026-05..10
(≈ 3.1k), fresh 2026-11 (240 rows per pair).

Provider data-quality disclosure (measured during the independent clock
validation, see `AI_ENGINE_V2_HX_CLOCK_VALIDATION_20261129.md`): the raw
HistData vintages for 2023-03 .. 2023-07 (all six pairs) and parts of
2023-02 contain alternating-hour data holes (~90–120 missing hours per
pair-month, ≈ 15–20% of each affected month). A fresh re-import of
those vintages is refused by the fail-closed importer (unanchorable
first segments after the holes shred the segmenting); the months carry
residual ±60-minute label-clock artifacts around the DST-switch weeks.
These defects are disclosed, quantified, and NOT interpolated over.

## 3. Layer A — direction quality (logistic-L2, sealed test)

AUC across pairs and horizons: 0.5044 .. 0.5432 (test partition, 30
cells). The signal is consistently but MILDLY above chance. AUC standard
errors (Hanley-McNeil, i.i.d. — disclosed limitation) are ≈ 0.009 on
n≈3.1k, so several cells are nominally significant before correction;
after Holm over the 30-cell primary family, no cell survives as a
family-wise finding.

## 4. Layer B — after-cost mean R (logistic-L2, sealed test, 9,999-replicate MBB CIs)

All cells with ≥ 8 trades report MBB 95% CIs at 9,999 bootstrap
replicates (block length n^(1/3) inflated by measured lag-1 dependence;
deterministic seed). Cells with zero trades are honest emptiness
(dev-selected frozen thresholds do not trigger on sealed data — itself a
finding: dev-optimized thresholds do not transfer).

Every sealed-test cell with enough trades (n ≥ 50):

| Pair | H | nTrades | mean R | MBB 95% CI (9,999 reps) |
| --- | --- | --- | --- | --- |
| EURUSD | 240m | 3,021 | −0.0114 | [−0.0447, +0.0204] |
| GBPUSD | 15m | 3,130 | −0.2477 | [−0.2677, −0.2262] |
| USDJPY | 15m | 3,133 | −0.1130 | [−0.1337, −0.0890] |
| USDJPY | 120m | 3,083 | −0.0385 | [−0.0740, −0.0027] |
| USDJPY | 240m | 51 | +0.0552 | [−0.2174, +0.2581] |
| AUDUSD | 120m | 3,074 | −0.1694 | [−0.1964, −0.1429] |
| USDCAD | 15m | 3,138 | −0.4890 | [−0.5113, −0.4687] |
| USDCAD | 30m | 3,141 | −0.3326 | [−0.3565, −0.3105] |
| USDCHF | 15m | 3,103 | −0.4076 | [−0.4356, −0.3780] |
| USDCHF | 60m | 3,115 | −0.1870 | [−0.2147, −0.1602] |

The remaining 20 primary cells have zero trades (threshold freeze) or
< 8 trades (degenerate: AUDUSD 15m n=23, USDCHF 240m n=7 — null
intervals). The one nominally positive cell (USDJPY 240m, +0.0552, n=51)
has a CI spanning zero. No cost variant, financing schedule, or slippage
assumption makes any cell positive-with-CI-excluding-zero (full grid in
`hx-results.json`).

## 5. Volatility intelligence (directive 9)

Two arms, both honest negatives (full numbers in the artifact):

- Direction arm (`logistic-vol`): adds volRatio (m5Vol/h4Vol),
  momSharp (|m5Mom|/m5Vol) and microVolRatio (m1Vol/m5Vol) to the
  logistic. No horizon×pair shows a meaningful AUC improvement; the
  deltas remain far below their own uncertainty.
- Trade-management arm (vol-gated trading, middle 60% m5Vol band from
  dev quantiles): the gate does not improve after-cost performance on
  any pair at any horizon.

## 6. USDJPY fresh-unseen investigation (directive 6)

The fresh 2026-11 segment (240 hourly rows per pair) was evaluated ONLY
by models trained on all pre-fresh data. Logistic-L2 on USDJPY:

| H | fresh n | fresh AUC | fresh mean R | fresh MBB 95% CI (9,999 reps) |
| --- | --- | --- | --- | --- |
| 15m | 240 | 0.5246 | −0.1619 | [−0.2363, −0.0846] |
| 30m | 240 | 0.4800 | (0 trades) | — |
| 60m | 240 | 0.5208 | (0 trades) | — |
| 120m | 240 | 0.5090 | +0.0122 | [−0.0728, +0.0875] |
| 240m | 240 | 0.5083 | −0.0582 | [−0.2751, +0.1720] |

The pre-registered logistic-L2 cells still span zero (or trade zero) —
the primary replication conclusion is UNCHANGED: the RH-phase USDJPY
advantage is NOT validated on fresh unseen data.

**One exploratory outlier, disclosed in full:** the `recency-logistic`
model at USDJPY 240m on the fresh segment reports mean R +0.1733 with
a 9,999-replicate MBB CI of [+0.0337, +0.3597] (n=64 trades, AUC
0.5713) — a positive CI-excluding-zero cell that mechanically satisfies
the gate's replication criterion (`usdjpyFreshReplicated: true`). This
is ONE cell out of 20 USDJPY fresh cells across four models; at the
nominal 5% level the expected number of false positives in 20
uncorrected tests is one, and this exploratory criterion carries no
multiplicity correction (the corrected families — Holm primary, BH
exploratory — remain zero-survivor). It is reported because it is
measured; it is NOT treated as replication, and the gate remains
`NOT_RECOMMENDED` because the pre-registered primary family fails.

## 7. Multiple comparisons (directive 7)

- Primary family (pre-registered): logistic-L2 × 6 pairs × 5 horizons
  = 30 sealed-test cells, Holm-Bonferroni step-down. Result: zero cells
  with adjusted p < 0.05 and positive CI-excluding-zero mean R.
- Full exploratory table: 120 cells (4 models × 30),
  Benjamini-Hochberg step-up. Result: zero cells pass FDR control with
  positive CI-excluding-zero mean R.

## 8. Dependence and disclosure

- All mean-R intervals are moving-block bootstrap CIs at 9,999
  replicates (directive 2026-11-29 #2; `v2-hx-statistics.cjs`
  `HX_STAT_MIN_NBOOT = 9999`, enforced by regression tests on both the
  statistics module and the campaign's `tradeStats` default).
- Block length n^(1/3) inflated by measured lag-1 dependence; the
  measured lag-1 is reported with every interval (never assumed away).
- Degenerate cells (< 8 trades) report null intervals rather than fake
  precision; the many zero-trade cells disclose that frozen
  dev-selected thresholds fail to trigger on sealed data.
- AUC SEs are i.i.d.-based (Hanley-McNeil) — a disclosed limitation;
  the dependence-aware inference channel is the mean-R MBB CI.
- Weekend-hold (closure-spanning) outcomes are excluded from main trade
  statistics (counted and disclosed) and evaluated only in the
  financed-inclusive sensitivity arm.

## 9. Honest limitations

- Provider raw-file data holes in 2023-03..2023-07 vintages (all pairs)
  and parts of 2023-02: ~90–120 missing hours per affected pair-month
  (alternating-hour pattern), ≈ 15–20% of those months. Disclosed,
  quantified; the campaign evaluates them as-is (no interpolation).
- Residual ±60-minute label-clock artifacts around DST-switch weeks in
  the same 2023 vintages; measured and disclosed in the clock validation
  report. The fail-closed importer refuses to re-import those vintages
  (unanchorable first segments), so the pre-existing D1 states are kept
  rather than guessed at.
- Hourly decision grid; label horizons 120m/240m overlap between
  adjacent samples (dependence handled by MBB, disclosed).
- One direction-family per model class; thresholds frozen from dev OOF
  produce many empty sealed cells.
- Costs use measured tick spreads and parameterized commission /
  slippage / financing schedules — not a specific broker's live book.
- The fresh 2026-11 segment is short (13 trading days) and therefore
  low-power; fresh cells are diagnostics, not confirmations.

## 10. Decision

The positive-expectancy signal of the RH phase is NOT validated as a
tradeable after-cost edge under the expanded, leakage-proof,
cost-realistic evaluation. V2 remains research-only. The gate output is
`NOT_RECOMMENDED` — not even broker-connected DEMO evaluation is
recommended on this evidence. The next honest research question (for a
future directive) is whether the mild direction signal (AUC ≈ 0.53 on
test) can be converted into an edge under materially lower execution
costs or a different trade construction — nothing in this campaign
supports deploying or promoting any candidate.
