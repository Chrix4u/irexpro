# AI Engine V2 — SIG-TM2: V1-Champion Entry Replay Pre-Registration

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED — committed before any TM2 replay is run.
**Blocked on:** the operator-run V1 signal-history export (see §2). All
infrastructure (export tool, replay runner, tests) is committed with this
document; the replay executes once, single-shot, the moment the frozen
export exists. No parameter of this document may change after that.

## 0. Mandate and honest scope

Operator Phase-3 requirement (backlog SIG-TM2): replay the research-only
TM management layer on the **V1 production paper Champion's actual
historical entry signals** — identical entries, naive vs AI management —
"the only setting where management intelligence can legally touch live
expectancy." This is the controlled comparison of the management layer
under entries that the production system really chose.

Theoretical honesty, unchanged from the TM campaign: the four confirmed
signals carry no directional information. Whether P4 management can
produce positive after-cost expectancy on V1 entries depends on the V1
entries' own directional edge, which is NOT under test here and is NOT
re-estimated, re-optimized or re-tuned by this campaign. This campaign
measures the MANAGEMENT layer's contribution (Δ vs naive) and the
cost-aware veto's selection value. V1 stays untouched; nothing is
activated, merged, deployed or promoted.

## 1. Frozen management layer (imported verbatim from the TM campaign)

- Engine: `v2_tm_engine.py` — M1-path first-passage, conservative
  same-bar ties (SL > trail > TP), close-based trailing, Pepperstone
  Razor RT costs + 0.2-pip slippage + 2.5% p.a. financing per 22:00 UTC
  line, permanent CI truth-table tests (`v2_tm_tests.py`).
- Models: the four frozen dev-trained regressors (mag / mfe / mae /
  dur; Stage-B-exact recipe, seed 20261129, trained ONLY on the original
  campaign dev partition ≤ 2025-03; reused byte-for-byte via
  `v2_tm_run.frozen_models()` — no retraining, no new features).
- Policies: **P0** naive (SL 1.0 ATR, TP 1.0 ATR, time exit at H=240
  min) and **P4** full AI management (adaptive barriers
  SL=clip(mae,0.5,2.0) ATR, TP=clip(0.8·mfe,0.5,3.0) ATR, duration exit
  min(H, 1.25·dur), trailing protection). P1/P2/P3 are NOT re-reported
  (already isolated in the TM campaign); TM2 answers the V1-entry
  question only.
- **P5 is an overlay, not an entry policy.** The identical-entry ladder
  is P0 vs P4 on every evaluable V1 entry. Separately, the P5 veto rule
  (skip iff predicted magnitude < 3×RT cost) is evaluated as a
  would-have-vetoed flag per V1 entry (§5 H3).

## 2. Entry set: the frozen V1 signal-history export

- Produced ONLY by `apps/api/scripts/research/v1_signal_history_export.cjs`
  (operator-run, read-only) from the production evidence database:
  paper-broker scope, `signal_source='EXTERNAL_PROVIDER'`,
  `external_provider_code='irexpro-multimodel-ensemble-v1'`, status
  CLOSED with fill price and realised pnl, ordered by `opened_at`.
- The export CSV + manifest (sha256, scope, row counts) are frozen
  artifacts; the replay records both hashes in its results JSON. Any
  re-export invalidates the campaign and requires a new pre-registration.
- Per entry the replay uses exactly three fields: `instrument`,
  `direction` (BUY→long, SELL→short), `openedAt`. Everything else
  (fill/exit prices, lot size, V1's own SL/TP/pnl) is descriptive
  context only, reported in §6 and never an acceptance input.

## 3. Replay mechanics (frozen)

- Corpus: the untouched M1 corpus `data/m1-beyondwin` (2026-01..2026-10)
  and the frozen eval dataset `runs/v2-sig-campaign-20261129/
  dataset-beyond-20261130` (hourly decision rows + features), exactly as
  used by the TM campaign. V1 entries whose pair is outside the six SIG
  pairs, or whose `openedAt` falls outside M1 coverage, are excluded and
  counted (no interpolation).
- **Prediction reference:** the last hourly decision row with
  `dec_time ≤ openedAt` for the entry's pair. This guarantees the
  models see only information available before the V1 entry (features
  are built from bars closed at or before `dec_time`). If the reference
  is stale (`openedAt − dec_time > 3,600 s`, i.e. a data gap) the entry
  is excluded and counted. Risk unit = that row's `atr24h`.
- **Entry bar:** the first M1 bar whose close time > `openedAt` (the bar
  covering the entry moment); entry price = that bar's open. Horizon
  window ends at the last bar with close time ≤ `openedAt + 240 min`.
  Time exits are referenced to `openedAt` (the V1 entry moment, NOT the
  reference decision — documented deviation from the TM campaign, where
  the entry followed the decision by one minute).
- **P5 veto flag:** `take` from `policy_params("P5", …)` evaluated on
  the reference row's predictions — the would-have-taken decision.
- Sizing and portfolio: identical to the TM campaign (1% risk budget,
  policy's own stop = 1 R, one concurrent position per pair, sequential
  accounting). Reported per policy in net-ATR and net-R.

## 4. Windows

- **Full set:** every evaluable V1 entry (primary — maximum n).
- **Untouched subset:** entries with `openedAt` in 2026-04-01..
  2026-11-01 (the window never used for any fit in the SIG program;
  confirmatory split).
- **INSUFFICIENT_N guard:** if the full set has fewer than **300**
  evaluable entries, the campaign reports `INSUFFICIENT_N`, claims
  NOTHING, and a new pre-registration is required for any follow-up.

## 5. Endpoints and acceptance (frozen)

Primary family (Holm-adjusted, m = 3, α = 0.05; 9,999-replicate paired
moving-block bootstrap, seed 20261129):

- **H1 (management value, full set):** Δ = mean net-ATR(P4 − P0) > 0
  with CI excluding 0.
- **H2 (management value, untouched subset):** same, restricted to the
  untouched window.
- **H3 (veto selection value):** mean net-ATR(P0) of V1 entries the P5
  veto would have skipped < mean net-ATR(P0) of kept entries (one-sided
  paired-structure test via MBB on the two subset means).

PASS criteria (pre-registered): the management layer is reported as
**DELIVERS_VALUE_ON_V1_ENTRIES** iff H1 and H2 both pass Holm. H3 alone
is reported as selection intelligence transferring to V1 entries. A
separate descriptive line reports whether P4's after-cost mean is
positive with CI excluding zero (expectancy CHECK, not a management
PASS — it depends on V1's entry edge, which is not under test).

Secondary (reported, no acceptance role): win rate, profit factor,
average loss, profit retention (net/MFE on MFE>0.1 trades), portfolio
max drawdown at 1% risk, mean cost pips, mean hold hours, exit-reason
mix, and V1's own descriptive realized outcomes (realised pnl per trade
normalized to pips via lot size and pip value) side by side with P0/P4.

## 6. Integrity rules

- Single-shot: the replay runs exactly once on the frozen export; any
  re-run, subset re-analysis or parameter change requires a new
  pre-registration committed first.
- No threshold loops, no re-tuning of any model, policy constant, cost
  parameter or window. All constants are imported from the frozen TM
  campaign modules.
- The V1 production Champion, its code, its authority and its evidence
  base are untouched (read-only export). Nothing here feeds execution.
- Result artifact: `runs/v2-sig-campaign-20261129/sig-tm2-replay.json`
  + `docs/research/AI_ENGINE_V2_TM2_RESULTS_<date>.md`.
