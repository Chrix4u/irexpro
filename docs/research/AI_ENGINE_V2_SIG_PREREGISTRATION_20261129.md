# AI Engine V2 — SIG Signal-Discovery Campaign: Pre-Registration

**Date:** 2026-11-29 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Baseline:** PR #846 head `0d7dff91` · **Status:** PRE-REGISTERED (committed before
any validation/test/fresh evaluation)

## 0. Context and mandate

The HX phase is closed with an honest `NOT_RECOMMENDED` gate: the USDJPY
240m recency-logistic signal failed pre-registered untouched-data
replication, failed corpus robustness, and no trade construction converts
it under realistic Pepperstone costs. The operator directive for this
phase (2026-11-29) accepts these as **negative results** and forbids
repeating unsuccessful experiments "merely by adjusting thresholds or
trade frequency". The mandate is to discover **fundamentally stronger
predictive signals**, prioritising the 120–240-minute regime, with every
candidate compared against simple baselines ("model complexity alone is
not an achievement").

This document freezes — before any val/test/fresh evaluation — the
hypothesis family, the data protocol, the acceptance criteria, and the
promotion chain. Dev discovery is unrestricted; everything downstream is
single-shot.

## 1. Data protocol (frozen)

- **Corpus:** the restored five-year M1 corpus (2021-11 .. 2026-11, six
  pairs, 10,944,133 bars / 749,979,919 ticks, verified manifests,
  verified label clocks) at `/data/m1/`. **Preserved in place; no
  modification.**
- **Defective 2023 segments:** quarantined set
  `m1-quarantine-2023-provider-defects/` remains quarantined. The
  robustness variant uses `m1-2023excl/`. Alternative-provider data
  (Dukascopy) may only be used as an *independent* replication source,
  never spliced into the original corpus.
- **Untouched fresh data:** `m1-fresh2/` (2026-11, six pairs, manifests
  verified, never used for any fitting, screening or threshold choice in
  any prior session). Only Stage E may read it, and only once.
- **Decision grid:** hourly decisions at the close of the M1 bar whose
  close time is exactly `HH:00:00Z` (cadence-identical to the HX
  hourly M5 grid for comparability). Entry-timing study (H11) adds the
  M5-close grid.
- **Elapsed-time outcomes (reusing the audited HX rules):** decision at
  bar close `t`; target `T = t + H`; outcome price = close of the LAST
  M1 bar fully closed by `T` (a bar covering `T` is never used);
  outcome availability = that bar's close time; gap accounting flags
  closure spans (gap > 120 s). **Partition assignment is by outcome
  availability, never decision time** — no label crosses a boundary.
- **Synchronized UTC partitions (identical to HX):** dev ≤ 2026-01-01,
  val ≤ 2026-05-01, test ≤ 2026-11-01, fresh = 2026-11.
- **Leakage rules:** every feature is computed from bars fully closed at
  the decision time (closed-candle discipline). No normalisation using
  full-sample statistics; rolling statistics only, causal. Purged
  CV folds inside dev (6 folds, 24-hour embargo between train and fold).

## 2. Cost model (frozen, identical to HX F-2)

Pepperstone Razor, per round trip: published average spread (EURUSD 0.1,
GBPUSD 0.3, USDJPY 0.3, AUDUSD 0.1, USDCAD 0.2, USDCHF 0.2 pips) +
commission $7.00/lot RT converted at live pip value (USDJPY at 157 ⇒
$6.37/pip ⇒ 1.10 commission-pips) + 0.2 pips slippage. Financing
sensitivity: +2.5 % p.a. on holds crossing 22:00 UTC. Reported per pair
and pooled.

## 3. Prediction objectives (frozen)

Beyond binary direction (L1), the campaign pre-registers:
- **L2** signed-agnostic magnitude |r_H| (Spearman on dev/val/test).
- **L3** P(hit +a before −b), barriers a/b ∈ {1.0, 1.5, 2.0} ×
  ATR(H-proxy, 24×H1) with a/b = (1,1), (1.5,1), (2,1), first-passage
  on the M1 path, censored at T (AUC).
- **L4** MFE and MAE over the horizon in ATR units (Spearman).
- **L5** time-to-first-barrier, censored at T (log-duration Spearman).
- **L6** after-cost return r_H − RT-cost (Spearman and per-trade R).
- **L7** P(continuation): sign(r_H) == sign(r_{past H}).

## 4. Feature families (SIG market intelligence; all causal)

- **FF1 structure:** H1/H4 fractal pivots (k=2), last-swing distances,
  HH/HL sequence counts, break-of-structure flag, position inside last
  swing range.
- **FF2 liquidity:** Donchian position (20/55 H1), days-since-extreme,
  equal-extremes (double top/bottom proxy within 0.1 ATR), range
  compression near extremes.
- **FF3 trend:** EMA(20/50) spread z, ADX proxy, consecutive closes
  above/below EMA, Kaufman efficiency ratio (H1/H4).
- **FF4 volatility:** ATR(14)/ATR(100) (expansion/contraction), Bollinger
  bandwidth percentile, 5d/20d realised-vol ratio, vol-of-vol.
- **FF5 cross-currency:** rolling 72 h pairwise correlations, USD-strength
  index (equal-weight USD vs EUR/GBP/AUD/CAD/CHF/JPY from the six pairs),
  currency-strength ranks, EURUSD lead-lag into USDJPY.
- **FF6 session:** Asia/London/NY/overlap phase from UTC hour, session
  elapsed, session range percentile, day-of-week, London-open drive,
  Friday-close proximity.
- **FF7 regime:** trailing realised-vol tercile × efficiency-ratio regime
  tags (one-hot).
- **FF8 exhaustion:** RSI(14) H1/H4 and slope, distance from 20-bar mean
  in ATRs, directional run length, momentum acceleration (mom(H)−mom(H/2)).
- **FF9 event proxy:** data-derived burst detector (|5-min return| z > 4
  at 8:30/10:00 ET anchors), minutes-since-burst. Limitation documented:
  no external calendar is used; this is a volatility-burst proxy, not an
  events feed.
- **FF10 micro (M1/M5, H11 only):** spread percentile, tick-volume
  imbalance (up/down volume 30/120 min), micro range compression,
  15-min micro-momentum, micro swing position.

## 5. Models (frozen)

- **B0** no-skill; **B1** logistic on the established PI-12 features
  (existing reference); **B2** logistic on the SIG feature set.
- **M-GBM:** XGBoost, LightGBM, CatBoost, sklearn HistGradientBoosting
  (fixed, modest hyperparameters, listed in the runner; no search on
  val/test).
- **M-SEQ:** TCN / GRU (torch if installable; else a bounded numpy GRU
  with fixed architecture trained on a deterministic subsample —
  documented as a compute-bounded approximation).
- **M-REGIME:** regime-conditioned mixture (logistic + GBM per FF7 tag).
- Complexity discipline: any model that cannot beat **B2** on dev OOF
  and val is rejected; complexity never substitutes for evidence.

## 6. Hypothesis family (Holm-corrected as one family)

| ID | Hypothesis (uplift vs B1 unless stated) | Metric |
|----|------------------------------------------|--------|
| H1 | FF1 structure | AUC |
| H2 | FF4 volatility regime | AUC |
| H3 | FF6 session | AUC |
| H4 | FF5 cross-currency strength | AUC |
| H5 | FF8 exhaustion | AUC |
| H6 | magnitude predictability (FF-mix vs B0) | Spearman |
| H7 | P(TP before SL) predictability | AUC |
| H8 | MFE/MAE predictability | Spearman |
| H9 | duration predictability | Spearman |
| H10| after-cost return predictability | Spearman |
| H11| FF10 micro uplift for 240 m direction | AUC |
| H12| GBM > logistic on same SIG features | AUC |
| H13| sequence models > B2 | AUC |
| H14| regime-conditioned ensemble > B2 | AUC |

## 7. Acceptance criteria and promotion chain (frozen)

- **Stage A (dev only):** purged 6-fold chronological CV on dev.
  Promotion requires dev uplift ≥ +0.02 AUC vs B1 (direction) or dev
  Spearman ≥ 0.05 (continuous) — evaluated once per pre-registered
  hypothesis; **no re-specification loops**.
- **Stage B (val, once):** sign agreement with dev and uplift ≥ 0.5 ×
  dev uplift, else the hypothesis is dead and recorded as negative.
- **Stage C (test, single-shot):** test AUC ≥ 0.55 (direction) or test
  Spearman ≥ 0.08 (continuous), stationary bootstrap ≥ 9,999 replicates,
  p < 0.05 after Holm across the 14-hypothesis family.
- **Stage D (after-cost):** the FIXED construction — enter at the next
  M1 open after the decision in the model's direction, exit at horizon
  end, risk unit 1 × ATR(24×H1), RT cost per §2 — pass requires
  per-trade after-cost expectancy ≥ +0.05 R with a 9,999-replicate
  stationary-bootstrap CI excluding 0. No threshold grids, no frequency
  tuning — the construction is frozen before Stage D.
- **Stage E (fresh untouched, once):** frozen artifacts (features +
  model + construction) applied to `m1-fresh2`; pass requires fresh
  after-cost expectancy > 0 (CI excluding 0) and fresh AUC ≥ 0.52.
- **Stage F (corpus robustness):** `m1-2023excl` variant must agree in
  sign at Stage C/D.
- **Gate:** recommend a V2 challenger candidate ONLY if D ∧ E ∧ F all
  pass for the same frozen artifact. Otherwise the honest outcome is a
  documented negative result. Decision authority on promotion remains
  the operator's; nothing is activated, merged or deployed.

## 8. Reproducibility and hygiene

Deterministic seeds (20261129) everywhere; every artifact JSON records
its input SHA-256, code commit and seed; artifacts land in
`runs/v2-sig-campaign-20261129/`; research-only paths under
`apps/api/scripts/research/v2-sig-*.py`; unit tests wired into the
existing research CI workflow; V1 production engine untouched; no broker
execution or real-money promotion.

*This pre-registration is committed before any Stage B/C/D/E/F data
touch. Stage A dev-screening may proceed in parallel but cannot alter
the frozen criteria.*
