# AI Engine V2 — SIG Signal-Discovery Campaign: Results

**Date:** 2026-11-29 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Baseline:** PR #846 head `0d7dff91` · **Pre-registration:** committed at
`b23fc587` BEFORE any val/test/fresh evaluation (with Amendment #1 at
`a423cfc1` covering the SIG-D1 corpus-coverage finding and the
partition re-map).

## 1. Executive summary

The campaign executed the operator's 2026-11-29 signal-discovery agenda
end-to-end under the frozen verification chain (pre-registration →
dev discovery → val → single-shot test with 9,999-replicate
moving-block bootstrap and Holm correction → 2023-exclusion robustness →
untouched-fresh replication). The outcome is a **clean split**:

1. **Four robust, replicated non-directional signals** (volatility
   structure at the 120–240 m regime): expected movement magnitude (H6),
   maximum favourable excursion (H8-MFE), maximum adverse excursion
   (H8-MAE), and time-to-barrier / holding duration (H9). Every one
   passed validation, single-shot test, 2023-exclusion robustness, and
   replication on the untouched fresh month.
2. **Direction remains unpredicted at tradeable quality.** Every
   directional family, every model class (logistic, four GBMs, GRU, TCN,
   regime-conditioned ensemble), and the M1/M5 micro entry-timing block
   failed the pre-registered dev promotion bar (+0.02 AUC). After-cost
   return predictability (H10) fails per-pair; the pooled figure was a
   cross-pair artifact and is documented as such.
3. **Gate decision: `NOT_RECOMMENDED` — unchanged.** Stage D (after-cost
   expectancy ≥ +0.05 R under the frozen construction) cannot be met by
   direction-free signals, and no directional signal survived Stage A.
   Nothing is promoted; the V1 Champion is untouched.

## 2. What was run (all research-only, no production changes)

- Dataset: six pairs, hourly decision grid, elapsed-time labels
  (H ∈ {60, 120, 240}), first-passage barriers {(1,1), (1.5,1), (2,1)}
  × ATR(24×H1), outcome-availability partitioning, synchronized UTC
  boundaries (Amendment #1 map: dev ≤ 2025-04-01, val 2025-11..12,
  test 2026-01..03, fresh = 2026-11 from `m1-fresh2` only).
- Features: 102 causal features — PI-12 baseline block (exact port),
  market-structure pivots (H1/H4), Donchian/liquidity, trend/ADX/
  efficiency, volatility ratios/bandwidth, cross-currency correlations
  + USD/currency-strength ranks + EURUSD lead-lag, session phases,
  event-burst proxy, M1/M5 micro block.
- Models: logistic (B1/B2), XGBoost, LightGBM, CatBoost,
  HistGradientBoosting, ridge/HGB regressors for continuous targets,
  GRU(32) and causal TCN sequence models (torch 2.15 CPU,
  5 epochs, no search), regime-conditioned logistic mixture.
- Statistics: purged chronological 6-fold dev CV with 24 h embargo;
  moving-block bootstrap, 9,999 replicates, block length n^(1/3) with
  lag-1 inflator (HX parity); Holm step-down across the 14-hypothesis
  family; all seeds 20261129; every artifact JSON committed with inputs
  pinned by SHA-256.

## 3. Data-integrity findings

- **SIG-D1 (Amendment #1):** the on-disk `m1/` corpus holds 32–61 M1
  CSVs per pair (Apr–Sep windows of 2022/2024/2025 and 2026-04..10
  absent for EURUSD/GBPUSD/USDJPY/AUDUSD; USDCAD/USDCHF complete), while
  the restored-corpus census and the HX corpus manifest pin months that
  are not currently present (e.g. `EURUSD_202204_M1.csv`, 29,708 bars,
  sha256 `8b6664cb…`). Nothing was modified silently; partitions were
  re-mapped chronologically and the re-fetch task is logged as SIG-B1.
- `m1-fresh2/USDJPY_202611_M1.csv` is byte-distinct from
  `m1/USDJPY_202611_M1.csv`; fresh2 keeps its dedicated manifests and
  was read exactly once (Stage E). `m1-2023excl/` is stale relative to
  `m1/` and was not used; 2023-exclusion is derived at row level.
- 62 manifests carry verified label clocks (HX-era schema); 304 are
  pre-HX-schema (no clock record, not flagged); 0 flagged.

## 4. Dev discovery (Stage A — purged 6-fold CV, H = 240 primary)

| hypothesis | metric | dev result | bar | verdict |
|---|---|---|---|---|
| B1 logistic (PI-12) | AUC | 0.5092 | — | reference |
| B2 logistic (SIG all) | AUC | 0.5146 (+0.0054) | +0.02 | fail |
| H1 structure | AUC uplift | +0.0057 | +0.02 | fail |
| H2 volatility regime | AUC uplift | −0.0011 | +0.02 | fail |
| H3 session | AUC uplift | +0.0045 | +0.02 | fail |
| H4 cross-currency | AUC uplift | +0.0017 | +0.02 | fail |
| H5 exhaustion | AUC uplift | −0.0011 | +0.02 | fail |
| H12 GBM (best: LightGBM) | AUC uplift | +0.0093 vs B1 | +0.02 | fail |
| H13 GRU / TCN | AUC | 0.5011 / 0.5039 | > B2 | fail |
| H14 regime ensemble | AUC | 0.5099 | > B2 | fail |
| H11 M1/M5 micro | AUC uplift | +0.0009 vs B1 | +0.02 | fail |
| H7 P(TP before SL) | AUC | 0.5031 | 0.55 at C | fail |
| H10 after-cost return | per-pair Spearman | ≈ 0.00–0.03 (majors) | 0.05 | fail |
| **H6 magnitude** | Spearman | **0.374** | 0.05 | **pass** |
| **H8 MFE / MAE** | Spearman | **0.323 / 0.294** | 0.05 | **pass** |
| **H9 duration** | Spearman | **0.499** | 0.05 | **pass** |

H = 120 qualitatively identical (H6 0.384, H8-MFE 0.339, H9 0.365;
directional results remain below bars). The pooled H10 Spearman (0.62–0.76)
was traced to cross-pair distributional differences plus the rc
denominator structure; per-pair values are the accepted metric — majors
≈ 0. USDCAD/USDCHF pooled outliers (n = 1–4 predicted-positive rows) are
documented as non-tradeable.

**A-fortiori footnote (added 2026-11-30, session 3):** H10's costs were
computed with the USDCAD/USDCHF pip-size defect (pip 0.01 instead of
0.0001 — see the TM-campaign correction banner and
`AI_ENGINE_V2_TMD1_AMENDMENT2_20261130.md`). The defect made those two
pairs' after-cost returns MORE negative, so H10's per-pair FAIL verdict
is safe a fortiori; the four passing signals (H6/H8/H9) are pip-free
and unaffected. The rc denominator structure finding above stands for
the four clean pairs and is overstated for the two defective ones.

**Leakage controls that changed conclusions:** (a) the purged-fold mask
bug (train/val overlap) was caught by a shuffled-label control — a
LightGBM trained on randomly permuted labels returned OOF AUC 0.75
before the fix and 0.4996 after; (b) the barrier first-hit bug (SL-only
awarded TP) was caught by a direction-consistency check (P(correct|TP)
was 0.48, now 0.84). Both controls are permanent tests
(`v2_sig_tests.py`). Bootstrap p-values originally used a centred-tail
construction that is degenerate (always ≈ 1); replaced with the
uncorrected null-value tail, with a regression test.

## 5. Frozen-chain confirmation (Stage B/C/F/E, H = 240)

| hypothesis | B val | C test | MBB p (9,999) | F 2023-excl | E fresh untouched |
|---|---|---|---|---|---|
| H6 \|ret\| | 0.374 | **0.367** | ≈ 0 (Holm-pass) | 0.370 | **0.310** (n≈4k) |
| H8 MFE | 0.291 | **0.282** | ≈ 0 | 0.284 | **0.264** |
| H8 MAE | 0.265 | **0.297** | ≈ 0 | 0.282 | **0.222** |
| H9 duration | 0.466 | **0.458** | ≈ 0 | 0.462 | **0.465** |

All four clear C (≥ 0.08, p < 0.05 after Holm across m = 14), F
(sign agreement), and E (replication on data never touched by any
fitting). Per-pair test Spearman values are stored in
`sig-stage-bcfe-h240.json`.

Interpretation: the corpus's robust 120–240 m structure is **volatility
persistence** — how far price will travel, how large the favourable and
adverse excursions will be, and how fast barriers are hit — predictable
out-of-sample at Spearman 0.22–0.47. This is directly useful for
risk sizing, exit placement and expectancy accounting, but it is not a
direction signal and cannot, by itself, produce positive after-cost
expectancy under the frozen Stage-D construction.

## 6. Gate decision

`NOT_RECOMMENDED` (unchanged from HX). Stage D requires a frozen
construction with per-trade after-cost expectancy ≥ +0.05 R and a
9,999-replicate CI excluding zero; the only directional candidates
failed at Stage A, and the volatility signals are direction-free. The
continuation-rule baseline itself loses ≈ 0.08 R/trade after realistic
Pepperstone costs on the majors at 240 m. No V2 activation, no broker
provisioning, no production modification.

## 7. Honest path forward (backlog SIG-B2..B5)

- **SIG-B2** pre-register a volatility-conditioned *trade construction*
  study: the confirmed magnitude/MFE/MAE/duration signals as exit and
  sizing intelligence on top of an EXISTING (V1-consistent) entry rule —
  the one place where the confirmed signals can legally touch expectancy
  without re-optimizing a failed directional edge.
- **SIG-B3** alternative-provider backfill for the SIG-D1 missing
  windows (HistData re-fetch with sha256 verification against pinned
  manifests, or Dukascopy as an independent source), then re-run the
  directional screens on the completed corpus.
- **SIG-B4** economic-event integration: replace the burst proxy with a
  real calendar feed before re-testing H-event hypotheses.
- **SIG-B5** regime-conditional evaluation of the volatility signals
  (their value for exits may be regime-dependent; no new fitting on
  val/test — pre-register first).

## 8. Artifact index

- `runs/v2-sig-campaign-20261129/sig-stage-a-h240.json` / `-h120.json`
- `sig-stage-a2-h240.json` / `-h120.json` (H7–H10)
- `sig-stage-a3-h240.json` (GRU/TCN/regime ensemble)
- `sig-stage-a-h11.json` (micro block)
- `sig-stage-bcfe-h240.json` (frozen chain)
- `dataset/corpus-manifest.json`, `dataset-fresh2/corpus-manifest.json`
- Code: `apps/api/scripts/research/v2_sig_*.py`; tests:
  `v2_sig_tests.py`; CI: `.github/workflows/v2-sig-research-ci.yml`

*Research-only. No production engine, execution authority, or promotion
path was touched. Both positive and negative results are recorded.*
