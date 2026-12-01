# AI Engine V2 — SIG-TM-D1 Results: Cost-Dominance Floor Study + Corrected TM Isolation Ladder

**Date:** 2026-11-30 · **Branch:** `research/ai-engine-v2-signal-discovery-20261129`
**Pre-registration:** `AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md` ·
Amendment #1 (corpus-loss scoping) · Amendment #2 (corrected cost model)
— all committed BEFORE the single-shot run · **Artifact:**
`runs/v2-sig-campaign-20261129/sig-tmd1-20261130.json`
**Scope:** the amended reproducible subset (beyond window n = 10,781 of
the frozen 21,082; EURUSD/GBPUSD Apr–Oct, USDJPY May–Oct, AUDUSD April;
test window Jan–Feb only, reference) with the CORRECTED pip table.
Research-only; nothing activated, merged or deployed; V1 Champion
untouched.

## 1. Executive summary

Two defects were found and fixed before this run produced any result:
the sandbox lost 29 of the untouched view's 78 pair-month CSVs
(HistData now serves revised vintages — bit-exact restoration
impossible; Amendment #1 scopes the run to the sha256-verified
reproducible subset), and `SIG_PIP_SIZE` carried a 100× pip error for
USDCAD/USDCHF that had contaminated the published TM campaign (partial
retraction banner in `AI_ENGINE_V2_TM_RESULTS_20261130.md`; Amendment
#2). This single-shot run delivers, on corrected costs:

1. **The corrected TM isolation ladder (the load-bearing result).**
   Full AI management (P4: adaptive barriers + duration exit + trailing
   protection) improves per-trade after-cost return by **+0.026 net-R**
   vs naive 1-ATR brackets (P0: −0.1064 → −0.0804; Holm p = 0.0004) —
   a 25% per-trade loss reduction with average losses cut from −0.84 R
   to −0.48 R. Consistent on the Jan–Feb reference window (+0.040).
2. **Cost-aware selection (P5) is inert on corrected costs.** The
   pre-registered 3×RT magnitude filter skips **zero of 10,781**
   trades. The retracted campaign's "15× improvement from selection"
   was an artifact of the pip defect (P5 had skipped ~exactly the two
   poisoned pairs).
3. **The cost-dominance floor (P6) is structurally unreachable.** With
   a 24-hour ATR risk unit — a 24-bar SMOOTHING of hourly ranges — the
   risk unit never falls below ~5.5–6 pips on any pair (beyond-window
   1st percentile: EURUSD 6.2 pips, AUDUSD 5.5 pips), so 3× the
   round-trip cost (3.0–4.7 pips) sits below the 0.5-ATR bracket clip
   essentially everywhere: across ALL 21,082 frozen beyond rows the SL
   floor binds on 3 rows and the TP floor on 16. Measured effect:
   Δ(P6 − P4) = −0.00005 R (p = 0.73) — **FLOOR_INDIFFERENT** (verdict
   MIXED per the pre-registered rule because H2 = P6−P0 is
   significantly positive; the floor COMPONENT is the H1 comparison,
   which is null).
4. **Positive after-cost expectancy is NOT achieved** by any policy
   (P4 mean −0.0804, CI [−0.093, −0.069] excludes zero on the negative
   side) — exactly the theoretically expected outcome for a zero-edge
   entry, unchanged from the campaign's honest scope statement. The
   gate remains `NOT_RECOMMENDED`.

## 2. Results (beyond window, the primary untouched set; net-R per trade)

| policy | n | mean net-R | 95% MBB CI | win rate | avg loss | PF/trade | retention |
|---|---|---|---|---|---|---|---|
| P0 naive 1-ATR | 10,781 | −0.1064 | [−0.1266, −0.0864] | 0.466 | −0.837 R | 0.762 | −0.99 |
| P4 full AI mgmt | 10,781 | −0.0804 | [−0.0925, −0.0686] | 0.446 | −0.480 R | 0.698 | −0.79 |
| P5 + cost filter | 10,781 | −0.0804 | [−0.0925, −0.0686] | 0.446 | −0.480 R | 0.698 | −0.79 |
| P6 + cost floor | 10,781 | −0.0804 | [−0.0925, −0.0686] | 0.446 | −0.480 R | 0.698 | −0.79 |

Paired deltas (9,999-replicate MBB, seed 20261129): Δ(P6−P4) =
−0.00005 [−0.00014, 0.00000], p = 0.726 (Holm 0.726 — floor inert);
Δ(P6−P0) = +0.0260 [+0.0119, +0.0401], p = 0.0004 (Holm 0.0008 —
management value decisive). P5 overlay: 10,781 taken, 0 skipped.

Reference (test window, Jan–Feb subset — 202603 lost for every pair;
not comparable to the retracted campaign's test window): P0 −0.1400,
P4/P5/P6 −0.1003 (n = 5,924).

Portfolio at 1% risk, one concurrent position per pair: P0 final
equity 0.97% (max DD 99.1%, PF 0.78), P4 0.57% (max DD 99.5%, PF
0.71) — both compound to near-ruin over ~4–7k sequential negative-mean
trades; P4's shorter holds fit more trades, so its drawdown is
marginally deeper despite the better per-trade expectancy. Fixed-risk
ruin over a negative-expectancy, high-frequency sequence is expected
and reported without spin.

## 3. What stands, what changed (vs the retracted campaign doc)

- **Stands:** the four volatility-structure signals (pip-free, verified
  chain, untouched replication); the simulator mechanics; the zero-edge
  theorem; the direction of the management-layer improvement — the
  retracted run's P4−P0 was +0.021 on defective costs, the corrected
  subset value is +0.026, same sign, now trustworthy.
- **Changed/retracted:** P5's selection value (was "15×", now
  measured inert — the 3×RT filter as pre-registered has no work to
  do on corrected costs); the "cost-dominated dead zone" narrative
  (corrected RT is 9–14% of a 1-ATR risk unit at median, 17–28% at
  the observed ATR floor — material, never dominant); the
  "production-grade constructions need a cost-dominance floor"
  guidance (the floor cannot bind under a 24h-ATR risk unit — the
  correct statement is that a 24h-smoothed risk unit is already
  cost-robust at retail cost levels).
- **Corpus durability (new finding, escalated):** 29 view months and a
  large part of `data/m1` are unrecoverable from the provider
  (revised vintages). Every future campaign that needs raw M1 paths
  must either pin restored byte-exact copies outside the sandbox or
  re-register against a rebuilt corpus with its own census. The
  committed npz datasets remain the authoritative frozen evidence.

## 4. Integrity trail

Pre-registration → Amendment #1 (corpus loss; timestamp-derived bars;
coverage table) → pip-defect fix + TM retraction + Amendment #2 →
single-shot run (models cached once, per-pair checkpoints, aggregate) —
every step committed before the next; no parameter was tuned at any
point; the frozen engine (`v2_tm_engine.py`) was imported, never
modified. The pip defect is now under a permanent CI truth-table
(`v2_sig_tests.py` §11); the amended bar location under
`v2_tmd1_tests.py` (25 checks).

Research-only. Never order authority. No production imports. The V1
production Champion is untouched; the gate remains `NOT_RECOMMENDED`.
