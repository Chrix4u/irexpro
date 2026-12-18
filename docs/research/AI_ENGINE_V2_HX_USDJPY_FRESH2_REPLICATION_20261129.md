# iRexPro V2 — Result: USDJPY 240m Recency-Logistic Replication on Genuinely Untouched Data (2026-11-29)

Pre-registered protocol:
`AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_PROTOCOL_20261129.md`
(commit 697da7ff) + amendment #1
(`AI_ENGINE_V2_HX_USDJPY_FRESH2_AMENDMENT1_20261129.md`, commit 8dcc5c1d)
— both pushed BEFORE any untouched data was fetched, built or evaluated.
This document reports the single pre-specified decision exactly as
measured. Research-only; never order authority.

## 1. Verdict (pre-registered decision rule, applied as written)

**REPLICATION_NOT_ESTABLISHED.**

| Quantity | Value |
| --- | --- |
| Untouched-segment decision rows | 239 (2026-11-15T22:10Z .. 2026-11-27T21:10Z) |
| Trades (threshold 0.05, closure holds excluded) | 86 |
| Mean after-cost R | **−0.0241** |
| 9,999-replicate MBB 95% CI | **[−0.1492, +0.0862]** (spans zero) |
| Hit rate | 46.5% |
| AUC on untouched rows | **0.4594** (below chance) |
| Closure-spanning signals (excluded, counted) | 9 |

Acceptance required n ≥ 30 ✓ (86), meanR > 0 ✗ (negative), CI lower
bound > 0 ✗. The decision rule fails on both economic criteria; the
direction quality itself did not transfer either (AUC 0.459 < 0.5,
vs 0.5713 on the original fresh-1 segment).

## 2. What was tested (frozen, fail-closed, verified)

- Identical model and mechanics as the campaign's fresh cell:
  `recency-logistic`, default iterations, scaler fit on the training
  pool; training pool = dev + val + test = 30,317 rows
  (availability ≤ 2026-11-01), verified byte-equivalent to the campaign
  (σ = 0.0026058214673987984, costRet = 0.00008934582898570146,
  partition counts 25139/2038/3140 — all exact-match verified by the
  runner before evaluation; any mismatch refuses the run).
- Threshold 0.05 (frozen from dev OOF in the HX campaign), baseline cost
  1.4 pips round trip (2 × 0.6 measured median spread + 0.2 commission),
  9,999-replicate MBB CI, seed 20261129.

## 3. Untouched-segment provenance (amendment #1)

- Source: Dukascopy SA public tick datafeed (LZMA-ALONE `.bi5` hourly
  archives; 487 hour-files fetched OK, 5 failed as rate-limited losses —
  those hours contribute no bars, nothing is interpolated). USDJPY
  mid-basis M1 bars, canonical importer format; 28,620 bars
  (2026-11-01T22:01Z .. 2026-11-27T21:59Z), 14,319 of them strictly
  after the untouched boundary 2026-11-13T21:59Z.
- **Provider-transfer overlap check (2026-11-01..13, disclosure only):**
  14,301 overlapping minutes vs the committed HistData corpus; close
  differences median 0.0 points (IQR 0.0, mean −0.0); minute-return
  correlation **0.999974**. The Dukascopy mid-basis bars are numerically
  indistinguishable from HistData closes at this resolution — the
  provider switch is not a confound.
- Corpus integrity: `data/m1` untouched (hardlink view; the view's
  202611 file is Dukascopy-built, sha256 recorded in the artifact
  manifest). Fetch log: `data/hx-dukascopy-usdjpy-20261129.json`;
  committed source manifest:
  `runs/v2-hx-fresh2-replication-20261129/dukascopy-source-manifest.json`.
- The training partitions were verified identical to the campaign's,
  so the model applied to the untouched segment is the same model
  family trained on the same inputs as the campaign's fresh evaluation.

## 4. Secondary context (exploratory, non-decisional, disclosed in full)

- **Pooled fresh-1 + fresh-2** (the full November sample, n = 150
  trades): meanR +0.060, CI [−0.047, +0.180] — spans zero. Even with
  the original outlier rows pooled in, the configuration carries no
  CI-excluding-zero edge.
- Other models on the untouched segment (exploratory): logistic-L2
  n=20, meanR −0.001 (AUC 0.511); logistic-vol 0 trades (AUC 0.563 —
  again the threshold-transfer failure); prior 0 trades.

## 5. Interpretation (honest)

1. The single pre-registered hypothesis — that the fresh-1 exploratory
   outlier (meanR +0.173, CI [+0.034, +0.360], AUC 0.571, n = 64) was
   a real property of the USDJPY 240m recency-logistic configuration —
   is **rejected on genuinely untouched data**: meanR −0.024,
   CI spanning zero, AUC 0.459 on 239 untouched rows.
2. Combined with the same-day 2023-exclusion sensitivity run
   (`AI_ENGINE_V2_HX_2023_SENSITIVITY_20261129.md`), the outlier has
   now failed BOTH independent robustness tests (corpus perturbation
   and untouched-data replication). The 1-in-20 expected-false-positive
   accounting in the HX report is the best available explanation.
3. The protocol's pre-committed consequence applies: the cell is
   reclassified as consistent with sampling noise; the HX gate
   conclusion (`NOT_RECOMMENDED`) is unchanged; research continues per
   directive 7 (alternatives where evidence supports them). No
   production change of any kind.
4. What remains genuinely open is the milder, more robust observation:
   the primary family's above-chance direction quality (test AUC
   ≈ 0.50–0.54) that is insensitive to the 2023 defects — the subject
   of the trade-construction/cost study (F-2) already in flight.

## 6. Artifacts

- Decision artifact: `runs/v2-hx-fresh2-replication-20261129/replication.json`
  (SHA-256 `f70ade8ca9a1c7fde80bd92127408ec228bf2bbb266a5e343ad2b27043d3c761`,
  2,115 bytes, deterministic).
- Runner: `apps/api/scripts/research/v2-hx-fresh2-replication.cjs`
  (+ unit tests: decision rule, trade rule, frozen constants, fail-closed
  refusals).
- Fetcher (reproducibility): `apps/api/scripts/research/v2-hx-fresh2-dk-fetch.py`.
