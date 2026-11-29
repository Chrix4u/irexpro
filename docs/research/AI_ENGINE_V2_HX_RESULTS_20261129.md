# iRexPro V2 — HX Phase: Historical Intelligence Validation and Expansion — Results

Phase: **Historical Intelligence Validation and Expansion** (operator
directive 2026-11-29, items 1–11).
Campaign artifact: `runs/v2-hx-campaign-20261129/hx-results.json`
(file SHA-256 `a3dd0e7dceb2c16d7f6782853cdec4246b73836e2774d0efa3d4e61c875f1407`,
11,594,475 bytes).
Fresh diagnostic: `runs/v2-hx-campaign-20261129/usdjpy-fresh-diagnostic.json`
(file SHA-256 `48e951700197e68e271c93b1b7ca22e1f0cf085dabebfc69efb49f4ca834de60`,
13,580 bytes).
Both artifacts are deterministic: every per-symbol chunk was re-run and
produced byte-identical checkpoints; consecutive `--assemble` runs
produce byte-identical artifacts.
Branch: `research/ai-engine-v2-champion-challenger-20261127`.
Provenance disclosure: this is the rebuilt campaign (sandbox loss; see
the design doc §0) — the artifacts are new measurements on the
surviving corpus, not the lost originals.

## 1. Headline verdict

**Gate: NOT_RECOMMENDED.** No candidate, on any pair, at any horizon,
achieves a positive after-cost mean R whose dependence-aware confidence
interval excludes zero on the sealed test partition. Zero primary-family
cells survive Holm correction. The mild above-chance direction signal
persists, but full realistic costs exceed the gross edge everywhere.

This CONFIRMS and EXTENDS the RH-phase conclusion: the logistic model's
positive-expectancy signal on 12 months did not survive expansion to
~4.3 years, five horizons, leakage-proof partitions, synchronized folds,
and the full cost model.

## 2. Corpus actually evaluated

| Pair | Months | M1 bars | Median spread (pips) |
| --- | --- | --- | --- |
| EURUSD | 52 | 1,555,123 | 0.30 |
| GBPUSD | 51 | 1,524,889 | 0.90 |
| USDJPY | 50 | 1,492,839 | 0.60 |
| AUDUSD | 51 | 1,520,436 | 1.00 |
| USDCAD | 52 | 1,551,835 | 1.30 |
| USDCHF | 51 | 1,517,675 | 1.00 |

Span 2021-11 .. 2026-11 (~4.3 years). Partitions (synchronized UTC,
availability-assigned): dev ≤ 2026-01-01 (≈ 20.5–21.6k hourly rows per
pair), val 2026-01..04 (≈ 1.06k), test 2026-05..10 (≈ 3.1k), fresh
2026-11 (240 rows per pair).

## 3. Layer A — direction quality (logistic-L2, sealed test)

AUC across pairs and horizons: 0.5067 .. 0.5437 (test partition). The
signal is consistently but MILDLY above chance; representative cells:
EURUSD 15m 0.5360, EURUSD 240m 0.5437, USDJPY 60m 0.5383,
GBPUSD 240m 0.5396. AUC standard errors (Hanley-McNeil, i.i.d. —
disclosed limitation) are ≈ 0.009 on n≈3.1k, so several cells are
nominally significant before correction; after Holm over the 30-cell
primary family, no cell survives as a family-wise finding.

## 4. Layer B — after-cost mean R (logistic-L2, sealed test)

All cells with ≥ 8 trades report MBB 95% CIs (block bootstrap,
dependence-aware); cells with zero trades are honest emptiness (the
dev-selected frozen thresholds do not trigger on sealed data — itself a
finding: dev-optimized thresholds do not transfer).

Representative sealed-test cells (baseline cost):

| Pair | H | nTrades | mean R | MBB 95% CI |
| --- | --- | --- | --- | --- |
| EURUSD | 15m | 3,115 | −0.135 | [−0.156, −0.113] |
| EURUSD | 60m | 3,099 | −0.030 | [−0.052, −0.007] |
| GBPUSD | 240m | 3,017 | −0.051 | [−0.083, −0.022] |
| USDJPY | 120m | 3,084 | −0.047 | [−0.081, −0.015] |
| USDJPY | 240m | 118 | −0.004 | [−0.089, +0.070] |
| USDCAD | 30m | 3,115 | −0.342 | [−0.363, −0.321] |
| USDCHF | 60m | 3,114 | −0.208 | [−0.233, −0.181] |

Cost sensitivities (USDJPY 240m test): high-commission −0.0138,
slippage 0.5 −0.0162, slippage 1.0 −0.0284, financed-including-weekend-
holds −0.0906 (0.5R/24h financing dominates weekend holds). Every cost
variant moves mean R further from zero or leaves it spanning zero; no
cost assumption makes any cell positive-with-CI-excluding-zero.

## 5. Volatility intelligence (directive 9)

Two arms, both honest negatives:

- Direction arm (`logistic-vol`): adds volRatio (m5Vol/h4Vol),
  momSharp (|m5Mom|/m5Vol) and microVolRatio (m1Vol/m5Vol) to the
  logistic. Test AUC at USDJPY 120m: 0.5305 vs 0.5275 for the base
  logistic — a +0.003 AUC difference, far below its own uncertainty.
  No horizon×pair shows a meaningful improvement.
- Trade-management arm (vol-gated trading, middle 60% m5Vol band from
  dev quantiles): USDJPY 120m test mean R −0.077 vs −0.046 ungated —
  the gate makes it WORSE. Restricting trading to a volatility band
  does not improve after-cost performance.

## 6. USDJPY fresh-unseen investigation (directive 6)

The fresh 2026-11 segment (240 hourly rows per pair) was evaluated ONLY
by models trained on all pre-fresh data; the already-evaluated test
partition was never optimized against. Logistic-L2 on USDJPY:

| H | fresh n | fresh AUC | fresh mean R | fresh MBB 95% CI |
| --- | --- | --- | --- | --- |
| 15m | 240 | 0.5206 | (0 trades) | — |
| 30m | 240 | 0.5218 | −0.065 | (5 trades, degenerate) |
| 60m | 240 | 0.5327 | (0 trades) | — |
| 120m | 240 | 0.5477 | +0.018 | [−0.078, +0.113] |
| 240m | 240 | 0.5163 | +0.097 | [−0.105, +0.290] |

The two nominally positive cells (120m, 240m) have MBB CIs that SPAN
ZERO; the AUCs are above 0.5 but with n=240 their i.i.d. SEs (≈0.033)
are far from significance. **The USDJPY advantage does NOT establish
replication on fresh unseen data.** The gate's replication criterion
(after-cost CI excluding zero AND above-chance AUC) is therefore not
met — independent of the already-failed family-wise test criterion.

## 7. Multiple comparisons (directive 7)

- Primary family (pre-registered): logistic-L2 × 6 pairs × 5 horizons
  = 30 sealed-test cells, Holm-Bonferroni step-down. Result: zero cells
  with adjusted p < 0.05 and positive CI-excluding-zero mean R.
- Full exploratory table: 120 cells (4 models × 30), Benjamini-Hochberg
  step-up. Result: zero cells pass FDR control with positive
  CI-excluding-zero mean R.

## 8. Dependence and disclosure

- All mean-R intervals are moving-block bootstrap CIs (n^(1/3) blocks
  inflated by measured lag-1 dependence; deterministic seed).
- Degenerate cells (< 8 trades) report null intervals rather than fake
  precision; the many zero-trade cells disclose that frozen
  dev-selected thresholds fail to trigger on sealed data.
- AUC SEs are i.i.d.-based (Hanley-McNeil) — a disclosed limitation;
  the dependence-aware inference channel is the mean-R MBB CI.
- Weekend-hold (closure-spanning) outcomes are excluded from main trade
  statistics (counted and disclosed) and evaluated only in the
  financed-inclusive sensitivity arm.

## 9. Honest limitations

- Corpus coverage after the sandbox-loss recovery is ~4.3 years, not
  the intended five; some calendar months are absent (gaps disclosed,
  never interpolated). The 2026-11 fresh segment is short (13 trading
  days).
- Hourly decision grid; label horizons 120m/240m overlap between
  adjacent samples (dependence handled by MBB, disclosed).
- One direction-family per model class; thresholds frozen from dev OOF
  produce many empty sealed cells.
- Costs use measured tick spreads and parameterized commission /
  slippage / financing schedules — not a specific broker's live book.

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
