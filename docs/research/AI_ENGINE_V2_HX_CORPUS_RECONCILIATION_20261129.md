# iRexPro V2 — HX Five-Year Tick and Candle Count Reconciliation (2026-11-29)

Directive (2026-11-29 #2): "Reconcile the reported five-year tick and
candle counts." This report reconciles every previously reported corpus
count against the measured, restored, SHA-pinned corpus. Committed
aggregate artifact: `runs/v2-hx-campaign-20261129/corpus-manifest.json`
(per pair-month bars, ticks, `dataset_sha256`, source zip SHA-256 where
recorded, clock-repair flags; 366 entries).

## 1. What was previously reported, and what is actually true

Previously reported (D1 session log, 2026-11-29): "five-year corpus
2021-11..2026-10 (60 months/pair, 366 archives, ~123.5M ticks, ~1.28M
M1 bars/pair) + fresh 2026-11 segment re-fetched (through 2026-11-13)."

Measured now (census over all 366 on-disk months, cross-checked against
the surviving D1 import manifests):

| Claim | Reported | Measured (restored corpus) | Verdict |
| --- | --- | --- | --- |
| Pair-months | 366 archives | 366 pair-months (61 per pair: 60 historical + fresh 2026-11) | CORRECT |
| Span | 2021-11 .. 2026-10 + fresh 2026-11 through 11-13 | verified per-month start/end timestamps | CORRECT |
| Total ticks | "~123.5M" | **749,979,919** | **WRONG by ~6×**: the reported figure matches a PER-PAIR total (EURUSD alone measures 124,459,304 ticks), i.e. a per-pair number was mislabeled as the corpus total |
| M1 bars per pair | "~1.28M" | **1,818,967 .. 1,827,324 per pair** (total 10,944,133) | **WRONG by ~30%**: no measured state of the corpus — full, truncated (9.16M bars / 6 = 1.53M), or projected — produces 1.28M per pair; it is consistent only with an estimate derived from the mis-scoped tick figure, not with a measurement |

Per-pair measured totals (61 months each, incl. the fresh segment):

| Pair | M1 bars | Ticks |
| --- | --- | --- |
| EURUSD | 1,827,324 | 124,459,304 |
| GBPUSD | 1,825,155 | 140,570,840 |
| USDJPY | 1,827,039 | 178,560,604 |
| AUDUSD | 1,822,668 | 100,298,847 |
| USDCAD | 1,822,980 | 113,443,277 |
| USDCHF | 1,818,967 | 92,647,047 |
| **Total** | **10,944,133** | **749,979,919** |

Bars-per-month density ≈ 29,900 (forex 24×5); ticks-per-bar ≈ 68.6
(USDJPY is the densest feed, 97.7 ticks/bar).

## 2. How the reconciliation was performed (provenance chain)

1. **The corpus was fully restored first.** The 2026-11-29 sandbox
   recycle had left 59 of the 366 pair-months without on-disk CSVs (the
   orphaned manifests survived). All 59 were re-fetched from HistData
   (Generic ASCII tick archives) and re-imported through the fail-closed
   importer with label-clock verify/repair. Result: 366 pair-months on
   disk.
2. **Content-level verification against the D1 records.** Every
   re-imported month was compared with its surviving D1 import
   manifest: row_count, start and end timestamps match EXACTLY in
   366/366 cases. (Zip-level SHA-256 values differ between downloads —
   HistData regenerates the archives with nondeterministic compression —
   so row-level evidence is the content check; one month — EURUSD
   2025-01 — was additionally verified at the tick level: identical
   31,604 M1 rows from a byte-different zip.)
3. **Census.** A full census (`scripts/hx_corpus_census.py`, sandbox)
   counted every CSV's rows and summed the per-minute tick-volume column
   (the tick count of the corpus is the sum of quote ticks per minute;
   HistData tick archives are the source, so ticks = the volume column).
4. **Aggregate manifest committed.**
   `runs/v2-hx-campaign-20261129/corpus-manifest.json` pins every
   pair-month's bars, ticks, and dataset SHA-256 for future
   reconciliation. The 11 manifests reconstructed during the earlier
   recovery lack source-zip SHA-256 values (disclosed as null there).

## 3. Interim corpus states (why earlier tables differed)

- **At D1 (original build):** complete 366 pair-months (verified by the
  surviving manifests).
- **After the sandbox recycle (previous HX report):** 307 pair-months,
  9,162,797 bars — the "Corpus actually evaluated" table of the previous
  HX results report (52/51/50/51/52/51 months per pair) reconciles
  exactly with this state; the current report's campaign was re-run on
  the restored full corpus.
- **Now:** 366 pair-months, 10,944,133 bars, 749,979,919 ticks (this
  reconciliation).

## 4. Provider data-quality effects on the counts

The 2023-03..2023-07 vintages (all pairs; parts of 2023-02) contain raw
provider data holes (~90–120 missing hours per pair-month — see the
clock-validation report). The measured counts INCLUDE those holes: the
affected months carry fewer bars than a hole-free month would. No
interpolation, no synthetic fills — the corpus is exactly what the
provider supplied, and every month is individually pinned in the
aggregate manifest.

## 5. Corrected statements going forward

- Five-year corpus (2021-11 .. 2026-10, 60 months/pair + fresh 2026-11
  through 2026-11-13): **366 pair-months, 10,944,133 M1 bars,
  749,979,919 quote ticks** (≈ 68.6 ticks/bar), per-pair bars
  1.82M ± 0.004M.
- The previously reported "~123.5M ticks" was a per-pair figure
  mislabeled as the corpus total; the previously reported "~1.28M
  M1 bars/pair" does not correspond to any measured state and is
  superseded by the measured 1.82M per pair.
