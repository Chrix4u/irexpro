# APG 07 — IREX-APG-003: Regime-Adaptive Protection & Fresh-Window Qualification

**Date:** 2026-12-24 · **Engine:** `apps/api/scripts/apg-replay-v2.ts` v2.1.0 (the
exact production decision pipeline; realistic execution) · **Base:** the APG-002
delivery merged with `main` @ `3c318f0f` (daily-loss unification #1081/#1084 and
the LIVE authorization series #1083/#1085–#1087 coexisting with the APG panel;
sole conflict `apps/web/src/app/trade/page.tsx` resolved keeping both).

## What APG-003 adds

1. **Shared regime layer** (`model-adapters.ts`): `apgMarketRegime` classifies
   STRESSED / TRENDING / RANGE / INCOMPLETE from the same decision-time feature
   vector the guardian already computes. Threshold frozen on the TRAIN window
   only (realizedVolR q75 = 0.2111, n=31,460 rows). Exact parity with the
   Python fit scripts; 7 new unit tests (`apg-regime-adapters.spec.ts`).
2. **E2R — per-regime isotonic recalibration** of E2 (`apg-e2-regime/`): the
   designated fix for the APG-002 §4 adverse-regime level drift (PEAK@15m
   meanPred 0.490 vs observed 0.231). Same calibration budget as the original
   (validation window 2026-10-31..11-08; no new data, no OOS leakage). Brier
   improves in every regime × target cell at fit time and in all 32 cells on
   the dev window (Nov 9–13, verification only).
3. **C15R — regime-adaptive trailing stop** (`c15r/frozen-k-map.json`):
   per-regime k selected by train-window coordinate ascent over the grid
   {1.0, 1.2, 1.5, 1.8, 2.0, 2.5} with a pre-specified 1-SE robustness rule.
   The offline Python walker was validated **2550/2550 exact** against the TS
   engine's six constant-k trainval runs before any selection. The original SL
   barrier stays active underneath (a trail can never lose more than initial
   risk).
4. **Replay v2.1.0**: `--e2r-models`, `--c15r-map`, `--dump-outcomes`
   (per-lifecycle evidence rows), one canonical policy-key list.

## VERDICT — fresh out-of-sample window (2026-12-21 → 12-23)

**No policy meets the acceptance targets. Every challenger stays SHADOW.**

35 deterministic entry lifecycles, 6 pairs (EURUSD 5, USDJPY 9, GBPUSD 7,
AUDUSD 6, USDCAD 5, USDCHF 3), frozen BEFORE the first and only replay
(FREEZE-MANIFEST sha256 `726f44fb…53889`, verified at run time). The consumed
APG-002 window (2026-11-16..12-18) was NOT reused. Regime mix at decision
time: RANGE 38%, TRENDING 37%, STRESSED 17%, INCOMPLETE 8%.

### 1. Policy results (35 lifecycles)

| Policy | Mean R | Win | PF | MaxDD | Net benefit vs A | CI95 (per trade) |
| --- | --- | --- | --- | --- | --- | --- |
| A deployed ladder | −0.138 | 48.6% | 0.67 | 5.80 | — | — |
| B fixed 50% | −0.120 | 20.0% | 0.50 | 4.18 | +0.63 | [−0.211, +0.235] |
| **C15 1.5×ATR trail** | **+0.021** | 48.6% | **1.10** | **2.86** | **+5.54** | [−0.123, +0.384] n.s. |
| C20 2.0×ATR trail | −0.050 | 34.3% | 0.80 | 4.04 | +3.06 | [−0.206, +0.320] |
| C25 2.5×ATR trail | −0.129 | 31.4% | 0.57 | 5.46 | +0.29 | [−0.273, +0.235] |
| D breakeven@+1R | −0.330 | 20.0% | 0.47 | 14.43 | −6.72 | [−0.416, +0.056] |
| C15R regime-adaptive | +0.003 | 48.6% | 1.01 | 3.03 | +4.90 | [−0.144, +0.370] n.s. |
| E1 deterministic v2 | −0.189 | 22.9% | 0.24 | 6.62 | −1.81 | [−0.351, +0.219] |
| E2 LightGBM | −0.466 | 20.0% | 0.25 | 16.93 | **−11.49** | [−0.619, −0.088] **sig. worse** |
| E2R + regime calibration | −0.429 | 20.0% | 0.31 | 16.99 | **−10.21** | [−0.593, −0.027] **sig. worse** |
| E3 taxonomy | −0.189 | 22.9% | 0.24 | 6.62 | −1.81 | [−0.351, +0.219] |
| E4 hazard survival | −0.428 | 20.0% | 0.32 | 16.94 | −10.17 | [−0.603, −0.018] sig. worse |
| E5 ensemble | −0.466 | 20.0% | 0.25 | 16.93 | −11.49 | [−0.619, −0.088] sig. worse |

### 2. Acceptance-target check (vs A)

| Target | C15 | C15R | E-family |
| --- | --- | --- | --- |
| W→L frequency ≥50% reduction | 0% ✗ | 0% ✗ | negative (worse) ✗ |
| Mean giveback ≥30% reduction | 10% ✗ | 8.8% ✗ | negative ✗ |
| Net expectancy improvement | +5.54R ✓ (n.s.) | +4.90R ✓ (n.s.) | negative ✗ |

The W→L metric remains structurally biased toward A's early tiny-profit exits
(APG-002 §3 finding, unchanged). No net-benefit CI excludes zero at n=35 —
except the E2/E2R/E4/E5 CIs, which exclude zero on the **wrong side**.

### 3. Honest findings

1. **C15 (1.5×ATR trailing stop) remains the best exit policy on every window
   tested** (trainval-val +0.115 vs C15R-1SE +0.080; dev +0.125 vs +0.119;
   APG-002 frozen OOS +0.050 vs A −0.163, CI excluding zero at n=364; fresh
   window +0.021 vs A −0.138, n.s. at n=35). Directionally consistent,
   economically positive, but the formal acceptance targets are not met on the
   fresh window and the fresh sample is too small for significance on its own.
   Deploying C15 remains an owner-review-gated exit-policy change; the pooled
   evidence across windows is the case for it, not this single window.
2. **Regime-adaptive k does not beat constant k=1.5.** The train-window argmax
   picks k=1.0 for STRESSED/TRENDING (tighter trails) but the pre-specified
   1-SE rule collapses to k=2.5 for all complete regimes — and both variants
   lose to plain C15 on the verification splits and the fresh window
   (C15R +4.90R vs C15 +5.54R). This is the second consecutive delivery where
   the simplest robust policy dominates the adaptive machinery (APG-002 §1
   finding, now confirmed under a fresh regime mix). C15R is retained as a
   SHADOW reference implementation, not a promotion candidate.
3. **The E2R calibration fix works as calibration but does not qualify the
   challenger.** Brier improves in every fit cell and all 32 dev cells; on the
   fresh window the transfer is mixed (STOP@60m/120m improve: 0.0867→0.0853 /
   0.1036→0.1017; TP@30–120m degrade slightly), and the APG-002 level-drift
   pathology does not manifest in this window for either map (PEAK@15m: E2
   meanPred 0.209 vs observed 0.195). Economically E2R slightly beats E2
   (−10.21R vs −11.49R net benefit, PF 0.31 vs 0.25) but both remain
   significantly worse than the deployed baseline. **Calibration quality ≠
   qualification.**
4. **E4's fresh-window showing (−0.428, PF 0.32) confirms the APG-002
   assessment**: registered for reproducibility, not recommended.

### 4. Operating consequences

1. Every APG model stays **SHADOW (or DISABLED)** — `registry.json` r3,
   `promotion: NONE`. DEMO_ACTIVE remains implemented but unqualified; LIVE
   stays structurally unreachable. No change to entry models, daily-loss
   protection, stop limits, or account authorization.
2. The APG value proposition narrows further, honestly: as executed exit
   policies the E-family is dominated by C15 and even by the deployed ladder
   on this window; as a **monitoring/evidence layer** (per-decision features,
   regime-conditional calibrated probabilities, append-only audit,
   per-lifecycle outcome evidence) it is fully functional and SHADOW-safe, and
   the E2R regime maps are the best-calibrated probabilities produced so far.
3. C15 deployment remains the owner's decision (see APG-002 `BLOCKERS.md` §B1).
   The fresh window adds directional support but not statistical significance;
   a pooled analysis across all four windows (n=425+63+364+35) is the natural
   next evidence step if the owner wants it, followed by a production
   forensics-based requalification (APG-002 §4 runbook, still not executed).

### 5. Integrity disclosure

- The fresh window was fetched read-only from Dukascopy's public datafeed
  (2026-12-19..12-24 UTC), built with the identical deterministic lifecycle
  rules (`apg2-build-lifecycles-dense.py`, per_day=3, seed_step=37), and frozen
  (sha256 recorded) BEFORE the first and only replay. No APG-003 model,
  threshold, or map saw it beforehand.
- The C15R k-map and E2R maps were frozen on train/validation data only; the
  dev window (Nov 9–13) was used for verification, not tuning, exactly as
  disclosed in APG-002.
- The APG-002 frozen window was NOT reused for any selection or calibration.
- The offline walker matched the TS engine **2550/2550 exact** (425 trainval
  lifecycles × 6 constant-k maps) before the k-selection ran.
- One run, no reruns: the numbers in §1 are the first and only fresh-window
  evaluation.

### 6. Reproduction

```bash
cd apps/api && npx ts-node --transpile-only -O '{"module":"commonjs"}' \
  scripts/apg-replay-v2.ts \
  --input <apg003-fresh-oos/fresh-lifecycles.jsonl> \
  --out decisions.jsonl --summary summary.json \
  --dump-features features.jsonl --dump-outcomes outcomes.jsonl \
  --e2-models ../../artifacts/apg/models/apg-e2 \
  --e2r-models ../../artifacts/apg/models/apg-e2-regime \
  --e3-models ../../artifacts/apg/models/apg-e3 \
  --e4-models ../../artifacts/apg/models/apg-e4 \
  --e5-models ../../artifacts/apg/models/apg-e5 \
  --c15r-map ../../artifacts/apg/models/c15r/frozen-k-map.json
```

Qualification artifacts (delivery package): `apg003-fresh-oos/` (frozen
lifecycles + manifest), `apg003-qualification/` (summary, per-lifecycle
outcomes, decisions, features, calibration audit), `apg-e2-regime/` (maps +
fit report + dev audit), `c15r/frozen-k-map.json` (in-repo).
