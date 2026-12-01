# AI Engine V2 — SIG Independent-Review Response (Phase 1)

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Scope:** resolution of the six independent-review findings on the SIG
signal-discovery campaign, per the operator's 2026-11-30 directive.

## R1 — Missing `v2_sig_stage_bc.py` confirmation runner: RESOLVED

The runner was never committed with the campaign; it has been
reconstructed and committed (`apps/api/scripts/research/v2_sig_stage_bc.py`)
from (a) the pre-registration, (b) the sibling runners, and (c) the
committed artifact, which pins the Stage-B recipe bit-exactly:

- pooled six-pair rows; 111 features (decTime excluded); frozen
  HistGradientBoostingRegressor(300/4/0.05, seed 20261129) fitted on the
  raw feature matrix (native NaN handling); trained on dev.
- **Stage B reproduces the committed artifact exactly for all four
  survivors (deltas 0.0)**: H6 0.374255, H8-MFE 0.290621, H8-MAE
  0.265415, H9 0.465598.
- Stage C/F/E could not be regenerated bit-exactly: the lost runner
  evidently refit on dev+val before the single-shot test (its F values
  sit between the dev-trained and dev+val-trained variants). The
  reconstruction implements the pre-registration's literal reading (one
  frozen dev-trained model through B → C → E; dev-minus-2023 refit for
  F) and records every reproduction delta in the artifact
  (`reproductionCheck`) — nothing is silently normalised. All pass/fail
  verdicts agree under every configuration examined; the four signals
  pass all frozen bars with large margins.

## R2 — Missing commit / CI verification: RESOLVED

The CI failure had two layers: the workflow syntax-checked the missing
runner file, and — once restored — the unit-test step failed because the
workflow never installed numpy/pandas (it had never run green since its
introduction). Both fixed; `sig-tests` is green on the branch head.

## R3 — Missing historical datasets vs pinned manifests: 355/366 RESTORED

99 of the 110 missing months were re-fetched through the fail-closed
HistData importer (clock-repair policy) and verified against the pinned
restored-corpus census — **355 of 366 months now match the pinned bar
counts exactly**. 11 months are provider-defective at source and were
REFUSED (never silently spliced):

- tick-ordering jumps of ~3,600 s: GBPUSD 202410/202510, USDJPY
  202410/202510, AUDUSD 202210/202410/202510, EURUSD 202510
- unanchorable/ambiguous label clocks: USDJPY 202209/202507/202604

These are queued for the Dukascopy alternative source (SIG-B3), to be
stored in a separate, separately-manifested directory — never merged
into the original corpus.

## R4 — Verify on genuinely new, untouched data: CONFIRMED

The 2026-04..10 window was in no partition ever used for fitting,
screening or threshold choice (dev ≤ 2025-03, val 2025-11..12, test
2026-01..03, fresh2 2026-11). Frozen dev-trained models evaluated on
six pairs, n = 14,588–21,230:

| signal | test (recomputed) | beyond (untouched) |
|---|---|---|
| H6 magnitude | 0.360 | **0.352** |
| H8 MFE | 0.276 | **0.295** |
| H8 MAE | 0.240 | **0.233** |
| H9 duration | 0.458 | **0.424** |

All four replicate out-of-sample on genuinely new data
(`sig-verify-untouched-sixpair.json`). USDCAD/USDCHF were additionally
verified from the original campaign dataset build (n = 5,043–7,262) with
the same result.

## R5 — Simple-baseline comparison: SIGNALS BEAT BASELINES DECISIVELY

On the untouched window the frozen models dominate every naive
volatility baseline (Spearman):

| signal | model | ATR-now | trailing RV24 | persistence | model−ATR 95% CI |
|---|---|---|---|---|---|
| H6 magnitude | 0.352 | 0.040 | 0.184 | 0.122 | [+0.278, +0.346] |
| H8 MFE | 0.295 | −0.065 | −0.039 | 0.034 | [+0.330, +0.393] |
| H8 MAE | 0.233 | −0.058 | −0.047 | 0.041 | [+0.260, +0.323] |
| H9 duration | 0.424 | 0.052 | −0.004 | −0.116 | [+0.350, +0.395] |

Every paired difference CI excludes zero (p = 0.001, dependence-aware
paired moving-block bootstrap). **The confirmed signals are not mere
volatility persistence** — the multi-feature models carry substantial
ranking information beyond any simple ATR/RV rule.

## R6 — Statistical corrections, cross-currency dependence, censoring: VERIFIED

- **Corrections:** the uncentred-tail bootstrap p-value fix and Holm
  step-down re-verified under permanent regression tests. One residual
  defect fixed: bootstrap p-values of exactly 0.0 are now floored at
  2/(B+1) (add-one convention) — reported as p < 0.0002 at B = 9,999.
- **Cross-currency dependence:** contemporaneous cross-pair Spearman of
  ATR-normalised magnitude averages **0.378** (up to 0.64 for
  EURUSD–GBPUSD) — the concern is legitimate. A time-synchronous joint
  block bootstrap (18-hour decision-time blocks) shows the four Stage-C
  statistics positively correlated (0.04–0.42) and the Holm conclusions
  survive the worst-case Bonferroni bound (14 × 0.0002 = 0.0028 < 0.05).
  The campaign's pair-major row blocking is retained for comparability;
  the time-synchronous CIs are reported alongside.
- **Duration censoring:** 29–32% of rows are timeouts (censored at the
  horizon). Decidedness is state-dependent (P(hit) AUC 0.769 on test),
  so H9 is conditional on a barrier hit by construction — documented.
  Sensitivity: imputing censored rows at the horizon leaves the ranking
  essentially unchanged (0.457 → 0.451); for trade management the
  conditional quantity is the relevant one.

## Gate

The SIG gate remains `NOT_RECOMMENDED` for directional trading. The four
volatility-structure signals are now verified on genuinely new data and
against simple baselines; they proceed into the pre-registered
trade-management study (SIG-B2/TM) as exit/sizing/selection
intelligence. No production activation, no broker execution, no
real-money promotion.

*Research-only. Both positive and negative results recorded.*
