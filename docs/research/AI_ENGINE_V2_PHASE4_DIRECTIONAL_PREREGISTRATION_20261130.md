# AI Engine V2 — Phase 4 Directional-Intelligence Studies: Pre-Registration

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed before any evaluation. Execution
may follow in later sessions; nothing here may be re-specified after
data contact.

## 0. Mandate and exclusions

The operator's Phase-4 directive (2026-11-30): continue directional
research via **genuinely different information sources** — economic
events, currency-strength relationships, market microstructure — and do
NOT repeatedly optimise the failed model families (pooled logistic/GBM/
GRU/TCN/regime-ensemble on SIG features; all documented negative) against
previously evaluated datasets. Accordingly:

- every study below uses a NEW information source, not a re-tuning of a
  failed family;
- the frozen SIG verification chain applies unchanged (dev discovery →
  val once → single-shot test with 9,999-replicate MBB + Holm → 2023-
  exclusion robustness → untouched-fresh replication);
- the already-evaluated test window (2026-01..03) is NOT reused for
  tuning; the untouched 2026-04..10 window is reserved as an additional
  confirmation window for any survivor, read once;
- all seeds 20261129; every artifact records commit, input sha256, seed.

## 1. SIG-EV — economic-event intelligence (real calendar, replaces the FF9 burst proxy)

**Source:** the in-repo BLS calendar providers
(`services/ai-engine/app/domain/agents/providers/bls_calendar.py`,
`bls_historical_schedule.py`) — scheduled top-tier USD releases (NFP/
employment situation, CPI, PPI) with exact release timestamps; the
research copy is read-only. FOMC dates are pre-registered as an explicit
operator-supplied list before any run (no post-hoc additions).

Hypotheses (H = 120/240 minutes from the first M1 close at least 5
minutes after the release):

- **EV1 post-release momentum:** the sign of the first-5-minute
  post-release return predicts the sign of r_H (AUC ≥ 0.55 at Stage C,
  dev uplift bar +0.02 over 0.5).
- **EV2 pre-positioning reversal:** the sign of the 60-minute pre-release
  return predicts the sign of r_H AFTER the release with AUC ≤ 0.45
  (reversal), dev bar −0.02.
- **EV3 event-conditioned magnitude sharpening:** the confirmed H6
  magnitude model's Spearman on post-release windows exceeds its
  all-hours value by ≥ +0.05 (the vol signals should be sharpest when
  vol clusters).

Power honesty: ≈ 250 scheduled releases in five years; per-pair cells
are small — the family is evaluated pooled with cross-pair dependence
handled by the time-synchronous bootstrap, and a negative result from
limited power is reported as inconclusive-negative, never as pass.

## 2. SIG-CS — currency-strength / cross-sectional relative value

A genuinely different construction from the failed pooled AUC-lift
approach: cross-SECTIONAL ranks, not pooled features.

From the six pairs, compute each of the seven currencies' rolling
strength (equal-weight mean of signed log returns over the trailing
window, USD-signed convention as in FF5 but used cross-sectionally).

- **CS1 cross-sectional momentum:** at each hourly decision, take the
  strongest and weakest currency; if a tradable pair among the six
  connects them, trade the strong currency's side; H = 240. Pass at
  Stage C: after-cost expectancy ≥ +0.05 R (Stage-D bar) — this study
  is a CONSTRUCTION study from the start, not a classification study.
- **CS2 extreme-divergence reversion:** when the strength gap between
  the two currencies behind a pair is in its top/bottom decile over the
  trailing 90 days, trade the REVERSION side; same Stage-D bar.

## 3. SIG-MI — tick-level microstructure (749,979,919-tick corpus)

The failed H11 used M1/M5-derived micro proxies. Tick-level information
is a different source:

- **MI1 tick-rule order-flow imbalance:** sign of consecutive tick
  mid-price changes aggregated over 30/120 minutes before each hourly
  decision, as a direction feature at H = 120/240 (Stage-A dev uplift
  bar +0.02 AUC vs the B1 reference; pooled and per-pair).
- **MI2 tick-intensity magnitude features:** inter-tick duration
  percentiles and tick-rate bursts over the trailing hour as magnitude
  features (bar: ≥ +0.05 Spearman uplift over the confirmed H6 model on
  dev).

## 4. Execution order and gating

1. SIG-EV (uses existing in-repo calendar infrastructure; cheapest).
2. SIG-CS (pure corpus construction; no new data).
3. SIG-MI (heaviest: tick-corpus feature extraction).
4. Any survivor proceeds through the full frozen chain and, if it
   clears Stage D after costs, becomes a V2 challenger CANDIDATE —
   operator decision authority unchanged; no activation, no broker
   execution, no real-money promotion.
5. If all three families fail: the honest outcome is a documented
   negative result; directional research continues only with another
   genuinely new source, never a re-tune.

*Research-only. Never order authority.*
