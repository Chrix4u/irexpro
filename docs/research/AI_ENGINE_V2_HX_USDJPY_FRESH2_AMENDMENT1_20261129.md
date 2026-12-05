# iRexPro V2 — Pre-Registered Amendment #1 to the USDJPY 240m Replication Protocol (2026-11-29)

Amends `AI_ENGINE_V2_HX_USDJPY_FRESH2_REPLICATION_PROTOCOL_20261129.md`
(pre-registered and pushed at commit 697da7ff). Written, committed and
pushed BEFORE the untouched-segment data is fetched, built or evaluated.

## 1. Why an amendment is needed

The original protocol §2 defined the untouched segment as the provider's
(HistData generic-ASCII) 202611-vintage rows after 2026-11-13T21:59Z.
Verification performed at amendment time (2026-11-29, before any
evaluation): HistData's current 202611 zips for all six pairs were
re-fetched and are **byte-identical** to the committed corpus files —
each ends at 2026-11-13T21:59:00Z. The provider has not extended the
running month since the corpus was built, so no HistData rows after the
boundary exist to fetch. Waiting for the provider's month-end publication
(≥ 2 days away, length unknown) is not necessary: an equally genuine,
never-evaluated, authoritative source exists.

## 2. The amendment (data source only)

**Untouched-segment source: Dukascopy SA public tick datafeed archives**
(`https://datafeed.dukascopy.com/datafeed/USDJPY/{YYYY}/{MM-1 zero-based}/{DD}/{HH}h_ticks.bi5`,
no credentials, public). Every other protocol element is UNCHANGED —
same single hypothesis, same frozen constants, same decision rule,
same consequences.

### Frozen Dukascopy construction rules (fixed now, before the data is built)

1. Fetch window: hourly tick files for UTC 2026-11-01T00:00 .. fetch-time
   boundary; the last full trading day available (expected 2026-11-27,
   Friday; the actual end is whatever the archive holds and will be
   disclosed in the result). Weekend hours with no ticks are skipped.
2. Tick record decoding: LZMA-ALONE `.bi5`, 20-byte records
   `>IIIff` = (ms-offset-in-hour, ask-points, bid-points, askVolume,
   bidVolume); USDJPY point scale 1/1000; tick UTC time =
   file hour + ms offset.
3. M1 bar construction (mid basis): for each UTC minute with ≥ 1 tick,
   `open/high/low/close` = first/max/min/last of the minute's tick MID
   prices ((ask+bid)/2), rounded to 4 decimals (0.1 point resolution);
   `volume = tick_volume = tick count`; `spread_points` = the minute's
   median (ask−bid) in points, rounded to integer; `price_digits = 3`;
   `quote_volume = 0`. Minutes with zero ticks produce no bar (no
   interpolation — same policy as the corpus).
4. Only USDJPY is fetched: it is the only decision-relevant instrument
   under the pre-registered single hypothesis. No other pair is fetched
   or evaluated for this decision.
5. The resulting bars are written as a canonical-format month file
   `USDJPY_202611_M1.csv` in a SEPARATE view directory (symlinked corpus
   months + this file). The committed corpus in `data/m1` is untouched
   (operator directive 1). The view file must pass the audited RH loader's
   strict checks (header, minute alignment, ordering, month abutment).
6. Training pool: dev+val+test rows from months 202111..202610 of the
   committed corpus — **byte-identical to the campaign's** (verified:
   no test/dev/val row's labels depend on any 202611 bar). Therefore the
   trained model equals the campaign's fresh-evaluation model family
   with the same inputs.
7. Untouched boundary — UNCHANGED from the original protocol: decision
   rows with row time `t` strictly after 2026-11-13T21:59:00Z
   (the corpus's last fresh-1 bar start). Dukascopy bars before that
   boundary exist only for feature warmup and the provider-transfer
   overlap check, and are never part of the decision segment.
8. Provider-transfer overlap check (disclosure only, no effect on the
   decision): Dukascopy-vs-HistData minute-close differences over
   2026-11-01..13 — basis offset median/IQR and minute-return
   correlation, reported in the result document.

## 3. What does NOT change

Frozen constants (from the original protocol, unchanged): threshold
0.05; sigma 0.0026058214673987984; costRet 0.00008934582898570146
(1.4 pips round trip on entry price 156.6945); training pool n = 30,317;
9,999-replicate MBB CI, seed 20261129; weekend-closure exclusion;
decision rule (n ≥ 30 AND meanR > 0 AND CI lower bound > 0); one-sided
α = 0.05 single pre-specified test; consequences (§5 of the original).

A disclosed risk accepted in advance: the model trained on HistData-based
features is applied to Dukascopy-derived bars — a genuine cross-provider
transfer test. Feature scales (returns/vol ratios) are provider-basis
insensitive at these magnitudes; the basis offset (bid vs mid) is
disclosed via the overlap check. If the replication succeeds here, it is
the STRONGER finding (survives provider change); if it fails, failure
attribution is disclosed (protocol noise vs provider transfer), and the
pre-registered verdict stands as measured.

Research-only. Never order authority. No production change.
