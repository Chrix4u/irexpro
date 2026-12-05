# iRexPro V2 — HX Sensitivity Analysis: Excluding Provider-Defective 2023 Datasets (2026-11-29)

Directive source: operator message 2026-11-29 item 3 ("Perform sensitivity
analysis excluding defective 2023 historical datasets"). Branch:
`research/ai-engine-v2-champion-challenger-20261127`. Research-only.

## 1. Question and design

The clock-validation phase (HX-15,
`AI_ENGINE_V2_HX_CLOCK_VALIDATION_20261129.md` §4) disclosed provider
data-quality defects in 33 pair-months: **2023-03..2023-07 for all six
pairs, plus 2023-02 for EURUSD, USDCAD and USDJPY** — alternating-hour
raw-file data holes (~90–120 missing hours per pair-month, ≈ 15–20% of
each affected month) with residual ±60-minute label-clock artifacts. The
main campaign evaluates those months as-is, disclosed but not
interpolated.

This sensitivity run asks: **do the HX-phase conclusions change when the
defective months are excluded entirely?**

- Method: a hardlink **view directory** over the committed corpus
  containing 333 of the 366 pair-months (the 33 defective ones removed);
  the corpus files in `data/m1` are untouched. Same audited runner,
  partitions, folds, models, thresholds-from-dev-OOF protocol, cost grid
  and 9,999-replicate MBB statistics.
- View manifest: `runs/v2-hx-campaign-2023excl-20261129/view-manifest.json`.
- Campaign artifact: `runs/v2-hx-campaign-2023excl-20261129/hx-results.json`
  (SHA-256 `aca2fd6da2ce147e…`, 12 MB) and
  `usdjpy-fresh-diagnostic.json` (SHA-256 `52b5aa7135e76428…`).
  The fresh segment is the same HistData 202611 file (2026-11-01..13)
  as the baseline campaign.
- Dev partitions shrink accordingly (e.g. EURUSD 25,139 → 22,885
  hourly rows; USDJPY 25,139 → 22,867), so **dev-OOF threshold selection
  is re-run on the reduced dev** — exactly what an honest re-selection
  means under a corpus change.

## 2. Headline findings

1. **The gate does not change: `NOT_RECOMMENDED` in both runs.** Zero
   primary-family (logistic-L2) cells survive Holm; zero cells of any
   model survive Benjamini-Hochberg. Full-cost realism still dominates
   the mild gross signal.
2. **The mild direction signal is NOT an artifact of the defective
   months.** Sealed-test AUCs for the primary family move by at most
   ±0.02 per cell (30-cell table below the artifact): the signal exists
   with or without the defective months. It was not created by them and
   is not masked by them.
3. **No primary cell becomes positive-with-CI-excluding-zero.** The
   baseline's only nominally positive test cell (USDJPY 240m
   logistic-L2, meanR +0.0552, CI spanning zero, n=51) turns slightly
   negative in the exclusion run (−0.0160, CI [−0.145, +0.090]). The
   borderline USDJPY advantage is fragile to corpus composition.
4. **The exploratory fresh-segment outlier is not robust to corpus
   perturbation.** Baseline (with defects): recency-logistic USDJPY 240m
   fresh meanR +0.1733, CI [+0.0337, +0.3597] (n = 64) — CI excluding
   zero. Exclusion run (reduced dev, threshold re-selected honestly):
   meanR +0.1194, CI [−0.0073, +0.2623] (n = 232) — CI now spans zero;
   logistic-L2's fresh cell likewise (+0.1860, CI [−0.1256, +0.4547],
   n = 18). A genuine after-cost edge should survive the removal of 5
   known-defective training months; an uncorrected 1-in-20 outlier
   should not, and does not.
5. **The threshold-transfer failure (operator item 6) is corroborated
   and amplified**: the exclusion run has MORE zero-trade sealed cells
   than the baseline (thresholds re-frozen on a perturbed dev partition
   land almost entirely outside the sealed score distributions).
   Quantified separately in the threshold-transfer diagnostic.

## 3. Primary-family sealed-test comparison (logistic-L2)

AUC (baseline → exclusion), meanR where trades exist:

| Pair | H | AUC base | AUC excl | meanR base | meanR excl |
| --- | --- | --- | --- | --- | --- |
| EURUSD | 240m | 0.5356 | 0.5412 | −0.0114 | −0.0142 |
| GBPUSD | 15m | 0.5260 | 0.5205 | −0.2477 | −0.2527 |
| USDJPY | 15m | 0.5432 | 0.5344 | −0.1130 | −0.3915 |
| USDJPY | 120m | 0.5416 | 0.5241 | −0.0385 | −0.0494 |
| USDJPY | 240m | 0.5418 | 0.5310 | +0.0552 | −0.0160 |
| AUDUSD | 120m | 0.5160 | 0.5320 | −0.1694 | (0 trades) |
| USDCAD | 15m | 0.5112 | 0.5045 | −0.4890 | −0.7330 |
| USDCHF | 240m | 0.5372 | 0.5363 | −0.1413 | −0.0579 |

(All 30 cells are in the artifact; remaining cells trade zero in one or
both runs under dev-frozen thresholds.)

## 4. Conclusion

The defective 2023 vintages are **not load-bearing for any HX-phase
verdict**: not for the NOT_RECOMMENDED gate, not for the mild direction
signal's existence, and not for the absence of after-cost edges. Their
removal additionally demonstrates that the exploratory fresh-segment
outlier fails a simple corpus-robustness check — independent of, and
prior to, the pre-registered untouched-data replication now in flight
(`AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_PROTOCOL_20261129.md`).

Follow-up recorded on the backlog (F-4 unchanged): a provider-side
inquiry or an alternative tick source for the 2023-03..2023-07 vintages
remains optional; any replacement corpus is a new campaign generation.

## 5. Honest limitations

- Exclusion removes whole months, not just defective hours — the dev
  regime mix changes (a slightly different 2023), so this is a
  corpus-robustness check, not a surgical repair.
- Threshold re-selection on reduced dev changes trade counts
  mechanically; zero-trade cells are reported as honest emptiness.
- Fresh segment (13 trading days) remains low-power in both runs.
