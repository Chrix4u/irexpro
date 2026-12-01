# AI Engine V2 — SIG-TM-D1 Amendment #2: Corrected Cost Model

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Status:** PRE-REGISTERED AMENDMENT — committed before any TM-D1
simulation is run (the misaligned EURUSD checkpoint produced during the
Amendment-#1 diagnostics was deleted and never aggregated; no TM-D1
result exists). Amends `AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md`
and `AI_ENGINE_V2_TMD1_AMENDMENT1_20261130.md`.

## 1. The defect and its fix

`v2_sig_core.SIG_PIP_SIZE` assigned USDCAD/USDCHF a pip of 0.01 (100×
too large). All cost-based quantities for those two pairs — including
the TM campaign this study's motivation quoted — were distorted
(correction banner: `AI_ENGINE_V2_TM_RESULTS_20261130.md`). Fixed
before first TM-D1 execution; permanent regression truth-table added
(`v2_sig_tests.py` §11: per-pair pip sizes + USDCAD/USDCHF commission
and RT-cost ranges).

## 2. Corrected premise (replaces the pre-registration §0 motivation)

The motivating claim — "ATR-proportional brackets are untradeable at
low volatility; P5's cost-aware skipping improved per-trade expectancy
15×; skipped subsets averaged −3.5/−4.3 ATR" — is RETRACTED as an
artifact of the pip defect: P5's skipped population was ~exactly the
two poisoned pairs. The corrected cost reality (five-decimal majors at
pip 0.0001, USDJPY at 0.01, Pepperstone Razor RT = spread + $7/lot
commission + 0.2-pip slippage):

| pair | RT (pips) | ATR24h median (pips) | RT as % of 1-ATR risk |
|---|---|---|---|
| EURUSD | 1.00 | 10.1 | 10% |
| GBPUSD | 1.20 | 13.1 | 9% |
| USDJPY | 1.55 | 14.3 | 11% |
| AUDUSD | 1.00 | 8.9 | 11% |
| USDCAD | 1.10 | 9.8 | 11% |
| USDCHF | 1.14 | 9.9 | 12% |

The floor study's question survives, reframed honestly: in the
LOW-VOLATILITY TAIL (ATR ≲ 3×RT ≈ 3–5 pips — quiet sessions), the cost
share of an ATR-scaled bracket still rises toward dominance, and the
pre-registered P6 floor (SL/TP ≥ 3×RT) guarantees cost ≤ 1/3 of the
risk unit there. Whether that floor improves net-R outcomes — or
merely widens stops without benefit — is exactly what the single-shot
run measures. With corrected costs the floor is expected to bind on a
minority of trades (median-ATR trades have floor ≈ 0.3 ATR, below the
0.5-ATR clip), making P6 ≈ P4 at median volatility: the study tests
the tail mechanism, and FLOOR_INDIFFERENT is a fully admissible
outcome.

## 3. The run now also delivers the corrected TM isolation ladder

The same single-shot simulation (identical rows, engine and
statistics) yields P0/P4/P5 with CORRECTED costs on the Amendment-#1
reproducible subset. These numbers — not the retracted six-pair
aggregates — are the corrected isolation ladder of the TM campaign,
published in the TM-D1 results document under a clearly-labelled
"corrected TM ladder (subset)" section: P5 is expected to be ≈ P4
(nothing skipped); P1/P2/P3's small positive deltas from the defective
run are re-quantified only through P4−P0 (the full P1–P3 ladder is not
re-run: its per-policy isolation was already published as defective
and its conclusions were not load-bearing for any gate).

## 4. Everything else unchanged

Policies, P6 formula, primary net-R endpoints, Holm family (H1/H2),
verdict rules, windows, Amendment-#1 row construction and coverage
table, single-shot discipline, research-only scope: all unchanged.
