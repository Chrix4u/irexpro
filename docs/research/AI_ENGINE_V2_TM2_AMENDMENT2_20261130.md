# AI Engine V2 — SIG-TM2 Amendment #2: Actual DEMO Entry Replay

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Amends:** `AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md` and
supersedes `AI_ENGINE_V2_TM2_AMENDMENT1_20261130.md` §2 where they
conflict.

**Status:** TM2 has NOT run — it remains blocked on the operator-run
export. This amendment re-anchors the frozen layer BEFORE first use,
not after any result. Operator directive (2026-11-30): the qualification
workflow is strictly **DEMO → LIVE**; the replay must use the V1
Champion's **actual Pepperstone cTrader DEMO entries**, not paper
entries or hypothetical continuation signals.

## 1. Entry source: the actual DEMO export (replaces §2)

- Produced ONLY by `apps/api/scripts/research/v1_signal_history_export.cjs`
  (operator-run, database-enforced read-only), scope:
  `broker_id='pepperstone-ctrader'`, `account_type='DEMO'`, explicit
  owner + broker-connection scope, closed executed V1 Champion trades
  with actual entry/exit prices and timestamps, realized pnl,
  commission, swap, MFE/MAE with observation basis, per-side
  fill-evidence corroboration from the append-only ledger, and the
  associated decision history (intent identity + last pre-entry
  tactical decision).
- Export schema v2 (35 pseudonymized columns, SHA-256 manifest +
  sidecar, 0600 permissions, keyring-separated pseudonym salt).
- Per entry the replay uses: `instrument`, `direction`, `openedAt`,
  **`entryPrice` (the ACTUAL executed fill)**, and — for the V1
  descriptive arm and improvement/harm accounting — `impliedNetPnl`,
  `lotSize`, `pnlComposition`. Everything else is context only.
- **Actual entry prices are used for simulation. Earlier candle opening
  prices are never silently substituted**: barriers are measured from
  the actual fill, and the fill-vs-bar-open basis offset is recorded
  per entry and reported (mean/median basis in the results artifact).
  If an export row lacks a valid entry price the replay aborts
  (fail-closed), it does not fall back.

## 2. Arms (replaces §1's policy scoping and §5's family)

Identical entries for every simulated arm:

- **V1 (actual)** — the broker-realized outcomes from the export,
  reported descriptively (net USD, win rate, average win/loss, profit
  factor, cost completeness). This arm is evidence, not a policy.
- **P0** — naive management baseline (SL 1.0 ATR, TP 1.0 ATR, time
  exit at H = 240 min), unchanged.
- **P1 / P2 / P3** — **individually isolated exit-management
  enhancements** (adaptive barriers only / duration exits only /
  trailing only). The original §1 said these are not re-reported; on
  actual DEMO entries the operator requires the isolated ladder, so
  P1–P3 are re-included with the same frozen parameterization.
- **P4** — full AI management, unchanged.
- **P5** — cost-dominance veto overlay (per-entry flag), unchanged as a
  formula; evaluated under all-decision accounting (§4).

## 3. Replay mechanics (delta to §3)

- Corpus: the M1 corpus plus the **November 2026 extension** acquired
  for the actual DEMO period (§5). V1 entries whose pair is outside
  the six SIG pairs, or with no evaluable path, are excluded and
  counted — but see the coverage gate (§5).
- Prediction reference: last hourly decision row with
  `dec_time ≤ openedAt`, stale beyond 3,600 s excluded. The frozen eval
  dataset ends 2026-11-13, so the reference grid is EXTENDED through
  the DEMO period using the same frozen feature builder and the frozen
  dev-trained models (no retraining, no new features, seed unchanged);
  the extended dataset is a separately versioned artifact
  (`dataset-beyond-v2-<date>`) whose decision rows are bit-comparable
  on the overlap with `dataset-beyond-20261130` (SHA-256 verified, not
  count-matched — review finding 5).
- Entry bar and horizon: unchanged (first M1 bar closing after
  `openedAt`; horizon end at `openedAt + 240 min`), but the simulated
  entry PRICE is the actual fill (§1).
- Portfolio: event-time accounting as corrected in `v2_tm_engine.py`
  (exit-order settlement, settled-equity sizing, aggregate exposure,
  insolvency halt) — the corrected engine is part of the frozen layer
  for this campaign.

## 4. Windows, provenance and hypotheses (replaces §4–§5)

Provenance reclassification (independent review finding 4): the
original "untouched subset 2026-04-01..2026-11-01" is reclassified —
that window was examined by the prior HX research program (including
its May–Oct sealed test), so it is **SIG-out-of-fit, HX-examined**, not
globally untouched. The actual DEMO evidence window (from 2026-11-14)
is **SIG-out-of-fit and beyond the HX sealed-test window**, but within
the HX corpus collection range; this provenance is disclosed in the
results artifact and no "untouched confirmation" claim is made anywhere
in TM2.

Because the DEMO account began trading after 2026-11-14, the original
H2 untouched window would contain zero DEMO entries. The
pre-registered family is therefore re-scoped (before first execution):

- **H1 (management value, full set):** Δ = mean net-ATR(P4 − P0) > 0
  with MBB CI excluding 0 (paired, seed 20261129).
- **H2 (veto selection value):** mean net-ATR(P0) of entries the P5
  veto would skip < mean net-ATR(P0) of kept entries (one-sided MBB,
  two-subset, as before).
- Holm across m = 2, α = 0.05.
- **Descriptive (no acceptance role):** the isolated ladder deltas
  (P1/P2/P3 − P0); V1-actual side-by-side; **how many historically
  losing trades P4 would have improved and how many profitable trades
  it would have harmed** (per-trade paired counts at the actual lot
  size); all-decision accounting including abstentions (review finding
  6): the P5 overlay reports the unconditional all-decision mean
  (vetoed entries book zero) alongside the conditional kept-only mean,
  and the portfolio reports abstentions — selection is never reported
  as edge.
- **INSUFFICIENT_N guard:** the full set must have ≥ **100** evaluable
  entries. The original 300 was sized for months of paper entries; the
  DEMO evidence scale is weeks. Below 100 the campaign reports
  `INSUFFICIENT_N`, claims NOTHING, and any follow-up requires a new
  pre-registration. (Guard change made before first execution, with
  the entry-source change that motivates it.)

Secondary reporting (unchanged list, plus): net profitability, profit
factor, drawdown (realized-only basis, disclosed), profit retention,
average win, average loss, trading costs, exit-reason mix, entry basis
offsets, max concurrent positions, max locked risk.

## 5. Data-coverage gate (new)

The frozen M1 corpus ends 2026-11-13; the DEMO period requires market
data through the last exported close + 240 min. Before the replay:

1. Acquire the matching historical M1 data for the DEMO window
   (November 2026 onwards) for the six pairs — resumable Dukascopy
   alt-source fetcher (`hx_dukascopy_altsource.py`) or an
   operator-side acquisition; original corpus months are never
   modified; a new vintage is a NEW dataset version (P5 archive
   tooling).
2. Extend the decision grid (§3) and verify overlap integrity by
   SHA-256.
3. **Fail-closed coverage guard:** if more than 10% of export rows are
   excluded (no path / stale reference / no ATR), the replay aborts
   with `DATA_COVERAGE_INSUFFICIENT` and writes no results — replaying
   a silently biased subset of the DEMO window is forbidden.

## 6. Integrity rules (unchanged except)

- Single-shot on the frozen export + frozen extended dataset; any
  re-run, subset re-analysis or parameter change requires a new
  pre-registration committed first.
- The V1 production Champion, its code, its authority and its evidence
  base are untouched (read-only, pseudonymized export). Nothing here
  feeds execution. No model is activated, promoted or deployed.
- Result artifact: `runs/v2-sig-campaign-20261129/sig-tm2-replay.json`
  + `docs/research/AI_ENGINE_V2_TM2_RESULTS_<date>.md`.
