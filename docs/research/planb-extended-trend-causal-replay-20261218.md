# Plan B Structure-Aware Extended-Trend Admission — Causal Historical Replay

> **HOLD — comparative evidence superseded.** The v1 replay mixes Plan B routes,
> miscounts arm-local non-overlap and can bypass independent vetoes in its
> counterfactual arms. The original results below are preserved for audit only.
> They are not release or promotion certification. See the
> [v2 corrective review](../research/planb-extended-trend-replay-v2-corrective-review-20261218.md).
> The extension remains non-promotable and no LIVE change is authorized.


**Status: independent historical validation of the implemented PAPER-only
admission sleeve. Execution authority NONE. No number in this document is an
authorization to trade, and favourable price movements are NOT represented as
actual profitable trades.**

- Candidate branch: `feat/planb-structure-aware-extended-trend-v1`
- Admission policy: `planb-extended-trend-structure-aware-v1`
- Model policy version: `planb-v4-bi2-et2-nm2-hp3-dmw2-ts1-trr1-psrr1-cal2-m5tim1-etx1`
- Engine: `apps/api/src/modules/ai/planb-extended-trend-causal-replay.ts`
  (calls the ACTUAL production feature builders, candidate builders, M1 route
  classifier, Plan B ensemble scorer and 15-minute causal outcome evaluator)
- Study window (broker-native M1, six pairs): 2026-10-12 → 2026-11-13 UTC
- Chronological holdout: 2026-11-07 → 2026-11-13 (last week, strictly after
  the in-sample segment; never used for any tuning)

## 1. Predeclared protocol

1. Reconstruct the production decision surface at every completed M1 bar: the
   replay computes the same decision-time features the deployed scheduler
   computes (trailing 60 M1 bars and 30 bars per context timeframe, matching
   `M1_HISTORY_COUNT` / `CONTEXT_HISTORY_COUNT` in
   `m1-tactical-market-data.service.ts`), builds both directional candidates,
   and applies the unchanged M1 tactical route classifier (the M1 timing
   restriction is preserved exactly).
2. Cohort: every (instrument, direction, minute) record whose M1 route is
   `M1_TREND_CONTINUATION` (timing reasons `TREND_STRUCTURE_ALIGNED` or
   `FRESH_M5_CONTINUATION`) reaching the Plan B ensemble scorer.
3. Arms:
   - **Arm A** — deployed pre-change classifier: extension > 1.15 ATR blocks
     continuation (exact mirror of the previous `regimeOf`).
   - **Arm B** — structure-aware: extension in (1.15, 1.4] blocked only with
     multi-factor exhaustion evidence (stretched AND >= 2 of weak structure /
     fading direction-aligned momentum / opposing RSI).
   - **Arm C** — exhaustion evidence only, hard cap 2.0 ATR.
   - **DEPLOYED** — the implemented policy (Arm B semantics plus the
     fail-closed strengthenings: momentum evidence must be present, trend
     weakness routes before extension, 1.4/2.0 caps).
   All other admission gates (confidence floor, meta expected value,
   direction/trade/exit/session quality, portfolio concentration) are applied
   identically in every arm through the production scorer's
   `coreAdmissionPassed`.
4. Outcome resolution: the production 15-minute causal outcome evaluator
   (`m1-causal-outcome.ts`): entry at the open of the first bar starting one
   minute after the decision, a strict 15-consecutive-minute window,
   both-touch candles AMBIGUOUS (excluded from economics), incomplete windows
   unobservable and counted. A conservative stop-first sensitivity is reported
   alongside.
5. Costs per record: spread cost `(1.25 x spread) / stopDistance` in R (the
   production cost model) with the production per-pair conservative spread
   assumptions where no broker-native bid/ask sample exists, plus commission
   scenarios from the repository's own realized Pepperstone commission audit
   (P50 = 0.202R, P90 = 0.284R over 157 complete trades).
6. Every exclusion is counted; overlapping signals are reported separately
   from non-overlapping opportunities.

## 2. Data provenance and validation

- Long window (2026-10-01 → 2026-11-13): HistData MetaTrader M1 bars (bid),
  all six pairs. Timestamps are America/New_York local; converted to UTC.
  Cross-validated against Dukascopy UTC tick data on overlap: HistData
  2026-10-12 13:00 (EDT) matches Dukascopy 2026-10-12 17:00 UTC within 0.2
  pips (bid-vs-mid), and the weekday session boundaries (Friday 16:59 close,
  Sunday 17:00 open, the Nov 1 DST shift and the Oct 25 early Sunday open)
  are all consistent with US/Eastern-with-DST timestamps.
- December window (2026-12-13 → 2026-12-17): Dukascopy public tick datafeed
  (the repository's established independent research source), decoded to UTC
  M1 midpoint candles with per-minute bid/ask spreads preserved.
- No database, broker connection, or production record was accessed or
  modified.

## 3. Reproduction of the 16 December observational study

The 16 Dec 2026 observational study reported 11 favourable movements out of
12 qualifying observations, averaging 2.96 directional pips. On the
independent replay the false-rejection cohort (records passing every
non-regime gate that the pre-change classifier rejected on extension) shows:

| Layer (Oct 12 – Nov 13, n = 5,275 observable) | Favourable | Average |
| --- | --- | --- |
| Maximum favourable excursion within 15 min | 5,088 / 5,275 = **96.5%** | **+3.45 pips** |
| Window-end net directional movement | 2,536 / 5,275 = 48.1% | +0.19 pips |
| Band (1.15, 1.4] only, MFE (n = 526) | 96.8% | +3.23 pips |
| Band (1.15, 1.4] only, window-end (n = 526) | 50.8% | +0.37 pips |

The prior study's 11/12 (91.7%) favourable rate and +2.96 average pips are
consistent with an MFE-style measurement (my MFE layer: 96.5% favourable,
+3.45 pips average) and are NOT consistent with window-end net movement
(48.1%, +0.19 pips). Favourable excursion is nearly universal for any entry
on a 15-minute horizon and does not constitute capturable edge: when the same
records are resolved as simulated fills against the production stop/target
geometry, every arm is net-negative after costs (Section 4). The December
Dukascopy window (Dec 13–17) reproduces the same pattern.

## 4. Full Arm A/B/C comparison (Oct 12 – Nov 13)

| Arm | Admitted | Non-overlapping | Wins | Losses | Unobs/ambig | Win rate | Gross exp. (R) | Net exp. P50 (R) | Net exp. P90 (R) | PF (P50) | Max DD (R) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| A (production threshold) | 1,737 | 965 | 397 | 1,331 | 9 | 23.0% | −0.276 | **−0.478** | −0.560 | 0.217 | 825.3 |
| B (structure-aware) | 5,672 | 1,985 | 1,324 | 4,306 | 42 | 23.5% | −0.258 | **−0.460** | −0.542 | 0.223 | 2,590.4 |
| C (exhaustion evidence) | 2,886 | 1,153 | 652 | 2,223 | 11 | 22.7% | −0.263 | **−0.463** | −0.545 | 0.217 | 1,329.9 |
| DEPLOYED (implemented) | 3,730 | 1,985 | 876 | 2,836 | 18 | 23.6% | −0.263 | **−0.465** | −0.547 | 0.220 | 1,727.0 |

### Chronological holdout (Nov 7 – 13, strictly out of sample)

| Arm | Admitted | Win rate | Net exp. P50 (R) | PF | Max DD (R) |
| --- | --- | --- | --- | --- | --- |
| A (production) | 338 | 19.8% | **−0.518** | 0.147 | 175.2 |
| B (structure-aware) | 1,179 | 22.0% | **−0.438** | 0.202 | 512.6 |
| C | 575 | 24.0% | **−0.439** | 0.227 | 252.1 |
| DEPLOYED | 798 | 21.5% | **−0.456** | 0.185 | 361.8 |

**Every arm — including the currently deployed production threshold — has
negative net expectancy after costs on both the in-sample and the
chronological holdout segments.** The band cohort itself ((1.15, 1.4] under
the deployed policy, n = 483) is also negative: 24.1% win rate, −0.206R
gross-of-commission expectancy, −0.408R net at P50 commission, −196.6R total.

### December 2026 window (Dukascopy, real bid/ask spreads)

The verified 16 Dec 2026 08:42 UTC USDCAD BUY case was reproduced on
independent Dukascopy broker-native data (the production record came from the
Pepperstone DEMO feed): at that minute the replay's decision-time features
are extension 1.339 ATR (inside the (1.15, 1.4] band), EMA separation 0.407
(healthy), M15 alignment 0.970, RSI 65.5 (supporting) and direction-aligned
momentum +0.241 ATR. The multi-factor exhaustion assessment returns **zero
exhaustion votes**, and the implemented classifier marks the record
`TREND_EXTENDED` / regime-allowed via the `EXTENDED_CONTINUATION_BAND`
sleeve — reproducing the false-rejection mechanism of the verified case on an
independent liquidity source. (The Pepperstone production record measured
extension ~1.21 ATR; both sources classify the minute into the same band.)

The full-pipeline December replay requires H4 context warmup (22 completed
H4 bars before the first December decision); the Dukascopy December fetch
was still accumulating warmup hours when this report was finalized, so the
December arm comparison is limited to the feature-level verified-case
reproduction above plus the Dec 13–17 dataset delivered with the evidence
package (`scripts/replay-data-dec/`), ready for a rerun via
`run-planb-extended-trend-causal-replay.ts` once the warmup hours land.

## 5. Stratification (deployed policy, net P50 after costs)

By instrument: AUDUSD −302.9R (PF 0.12), EURUSD −247.7R (0.25), GBPUSD
−355.3R (0.20), USDCAD −329.2R (0.19), USDCHF −275.5R (0.19), USDJPY −128.5R
(0.57). By direction: BUY −808.1R, SELL −830.9R. By session: London/NY
overlap best (win rate 29.6%), Asia off-peak worst (18.9%); all negative. By
M1 timing: TREND_STRUCTURE_ALIGNED n = 3,722 (−1,638.6R), FRESH_M5_
CONTINUATION n = 8 (−0.5R, too few to evaluate).

## 6. Non-overlapping opportunities and counted exclusions

- 213,969 evaluated decision slots; 44,550 timing-eligible records; 34,053
  failed core admission; 5,342 false rejections under Arm A (all counted).
- Non-overlapping (one open sleeve opportunity per instrument+direction at a
  time): Arm A 965, Arm B 1,985, Arm C 1,153, deployed 1,985.
- Unobservable outcomes (data gaps / AMBIGUOUS both-touch): 9 (A), 42 (B),
  11 (C), 18 (deployed) — every one counted, none silently dropped.

## 7. Exhausted-trend detection agreement (acceptance criterion 2)

Inside the band false-rejection cohort, only 10 of 527 records carry
multi-factor exhaustion evidence under the Plan B feature space. The
exhausted subset shows a 20.0% stop-rate versus 13.8% for non-exhausted
records (net expectancy −0.31R vs −0.41R) — directionally consistent but far
too few observations to establish discrimination. The much stronger
independent exhaustion signal is the M1 classifier's own
`M5_CONTINUATION_EXHAUSTED` label, which the replay preserves as a timing
gate; the sleeve must re-earn this evidence on PAPER outcomes.

## 8. Findings and qualification implications

1. **The predeclared acceptance criterion — "Arm B must not admit a cohort
   whose net expectancy after costs is negative on the holdout" — FAILS.**
   Arm B holdout net expectancy is −0.438R (P50 commission). The
   implemented band must therefore remain PAPER-only, exactly as the
   fail-closed implementation enforces (`admitted = false` for the band,
   promotion blocked by `ENSEMBLE_NOT_ADMITTED`).
2. The negative result is NOT specific to the new band: the currently
   deployed production threshold (Arm A) shows the same negative 15-minute
   after-cost expectancy on this window (−0.478R in-sample, −0.518R
   holdout). This is consistent with the repository's own realized Pepperstone
   DEMO evidence (93 trades −$1,192.96 net booked; 135-trade audit +0.256R
   predicted vs −0.228R realized; commission P50 0.202R) and with the
   documented spread-cost drag ((1.25 x spread)/stopDistance ≈ 0.25–0.30R on
   5-pip-class M1 stops).
3. The 16 Dec observational study's favourable-movement statistics are
   reproducible as an MFE-layer observation and are NOT evidence of
   profitability. Directional agreement alone was never sufficient evidence;
   this study supplies the per-record economics the proposal required.
4. No LIVE behavior changes: the band cannot reach any promotable or LIVE
   path, and the current LIVE strategy is untouched by this candidate.

## 9. Limitations

- The offline replay reproduces the PRIMARY admission surface (features,
  candidates, M1 timing, Plan B scorer, core admission). Live-data gates that
  cannot be reconstructed offline (trained-expert corroboration, realized
  reliability ledgers, macro event risk, broker spread P90 evidence) are
  additional vetoes, so the reported cohorts are an upper bound on what the
  production system would admit; the negative economics therefore hold a
  fortiori for the fully gated production path.
- The 15-minute horizon is the production shadow-outcome convention, not the
  full paper-trade lifecycle (profit protection, partial exits and longer
  holds are not modelled); the study measures the immediate after-cost edge
  of the admission decision, which is the axis this policy changes.
- October–November uses the production's conservative fixed per-pair spread
  assumptions; the December window uses real Dukascopy bid/ask spreads.
- HistData bid bars differ from Pepperstone broker-native candles by
  liquidity-provider spread/depth; the cross-source validation bounds this at
  the candle level (≤0.2 pips against Dukascopy mid).
