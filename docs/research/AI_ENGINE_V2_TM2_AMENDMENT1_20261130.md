# AI Engine V2 — SIG-TM2 Amendment #1: Cost-Model Defect Note

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Amends:** `AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md` (committed
before any TM2 replay; TM2 has NOT run — it remains blocked on the
operator export, so this note corrects the frozen layer BEFORE first
use, not after any result).

## 1. The defect

`v2_sig_core.SIG_PIP_SIZE` wrongly assigned USDCAD and USDCHF a pip of
0.01 (JPY-style); both are five-decimal majors with pip 0.0001. Every
Pepperstone cost computed for those pairs under the frozen TM layer was
~100× distorted. The defect was found on 2026-11-30 (session 3) during
TM-D1 pre-execution diagnostics, fixed in `v2_sig_core.py`, and placed
under a permanent regression truth-table (`v2_sig_tests.py` §11). See
the correction banner in `AI_ENGINE_V2_TM_RESULTS_20261130.md` for the
contamination statement of the already-published TM campaign.

## 2. What changes for TM2

- **Nothing in the pre-registered formulas, policies, windows,
  hypotheses or acceptance criteria.** The P5 overlay rule ("skip iff
  predicted magnitude < 3×RT cost") is unchanged as a formula; it now
  evaluates against the CORRECT RT costs. With corrected pips the
  3×RT filter is expected to skip ~0% of trades at median volatility
  (RT ≈ 9–14% of a 1-ATR risk unit) — H3 (veto selection value) is
  therefore likely underpowered by construction rather than wrong; the
  pre-registered INSUFFICIENT_N guard and honest reporting apply
  unchanged, and H3's outcome must be reported as measured, including
  the likely case of an inert filter.
- The corrected TM-campaign isolation context referenced by TM2 §1 is
  the corrected-ladder publication in `AI_ENGINE_V2_TMD1_RESULTS_
  20261130.md` (subset-scoped per TM-D1 Amendment #1), not the
  retracted six-pair aggregates.

## 3. No result impact

TM2 has produced no results; no replay has been executed on any export.
Nothing to retract.
