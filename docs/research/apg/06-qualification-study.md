# APG 06 — Qualification Study & Decision (IREX-APG-002 §5–§7)

**Date:** 2026-12-22 · **Engine:** `apps/api/scripts/apg-replay-v2.ts` (the
EXACT v2 production pipeline; realistic execution) · **Frozen out-of-sample:**
364 deterministic entry lifecycles on real broker M1 paths
**2026-11-16 → 2026-12-18**, 6 pairs, SHA256
`d849d78be36decc7039e798c3f11cd4c610a138d1385ea382bfed38a19657310`,
frozen BEFORE the qualification run (FREEZE-MANIFEST.json). Training:
2026-10-01→10-30; calibration/validation: 2026-10-31→11-08 (position-grouped,
240-min embargo); secondary development test: Nov 9–13. Same-barrier
conservatism, costs and next-bar latency applied to EVERY policy.

---

## VERDICT

**No APG challenger is qualified for DEMO_ACTIVE. All remain SHADOW.**

The original research targets (profitable→losing frequency −50%, mean
giveback −30%, net expectancy improvement) are **not met** by any challenger
on the frozen out-of-sample window, and no challenger's net-benefit
confidence interval excludes zero.

**Strongest policy on both windows: the simple 1.5×ATR trailing stop (C15)**
— frozen-OOS net benefit **+77.45R vs the deployed ladder (CI95
[+0.143, +0.289] per trade — the only statistically significant
improvement)**, PF 1.18 vs 0.66, max drawdown 10.1R vs 62.2R. Per the
directive's own warning ("do not assume the most complex model is the
best"), the complexity ranking inverts: C15 > E2/E5 > E4 > E1/E3 ≈ A.
Deploying C15 would change the production exit policy — an owner
review-gated decision that this delivery deliberately does NOT take.

## 1. Frozen out-of-sample results (364 lifecycles, 2026-11-16→12-18)

| Policy | Mean R | Win | PF | MaxDD | W→L rate | Giveback | Net (R) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A deployed ladder | −0.163 | 52.8% | 0.66 | 62.2 | 41.8% | 2.632 | −59.2 |
| B fixed 50% | −0.114 | 27.2% | 0.57 | 41.9 | 67.3% | 2.583 | −41.5 |
| **C15 1.5×ATR trail** | **+0.050** | 46.7% | **1.18** | **10.1** | 47.8% | 2.419 | **+18.3** |
| C20 2.0×ATR trail | +0.017 | 41.8% | 1.05 | 17.9 | 52.8% | 2.452 | +6.1 |
| C25 2.5×ATR trail | −0.018 | 38.7% | 0.95 | 27.3 | 55.8% | 2.487 | −6.7 |
| D breakeven@+1R | −0.137 | 22.3% | 0.78 | 64.2 | 72.3% | 2.606 | −49.9 |
| E1 deterministic v2 | −0.159 | 28.0% | 0.49 | 58.2 | 66.5% | 2.629 | −58.0 |
| E2 LightGBM | −0.084 | 31.9% | 0.86 | 56.9 | 62.6% | 2.553 | −30.1 |
| E3 CatBoost taxonomy | −0.159 | 28.0% | 0.49 | 58.2 | 66.5% | 2.629 | −58.0 |
| E4 hazard survival | −0.124 | 31.3% | 0.80 | 63.8 | 63.2% | 2.593 | −45.1 |
| E5 calibrated ensemble | −0.084 | 31.9% | 0.86 | 56.9 | 62.6% | 2.553 | −30.1 |

Context: this window is an ADVERSE regime — the deployed baseline itself
loses (−0.163R, PF 0.66). Every policy's numbers must be read relative to A.

## 2. §6 preserve-profitable-continuation accounting (vs A, same lifecycles)

| Policy | Rescued | Sacrificed | Preserved (R) | Sacrificed (R) | Net benefit (R) | CI95 (per trade) | Premature-TP closes |
| --- | --- | --- | --- | --- | --- | --- | --- |
| C15 | 193 | 104 | 129.5 | 52.0 | **+77.5** | **[+0.143, +0.289]** | 98 |
| E2/E5 | 182 | 123 | 169.4 | 140.3 | +28.7 | [−0.032, +0.192] | 58 |
| E4 | 177 | 126 | 137.9 | 123.8 | +14.1 | [−0.066, +0.156] | 63 |
| E1/E3 | 167 | 164 | — | — | +1.2 | [−0.073, +0.085] | 100 |

E2/E5 cut premature-TP closures by 42% vs A (58 vs 100) and rescue more
trades than they sacrifice — but the rescued/sacrificed magnitude balance
(+169R/−140R) is far weaker than C15's (+130R/−52R). Promoting on rescue
counts alone would be exactly the failure mode §6 forbids; by overall
risk-adjusted performance the APG challengers do not qualify.

## 3. Acceptance-target check (frozen OOS, vs A)

| Target | C15 | E2/E5 | E4 | E1/E3 |
| --- | --- | --- | --- | --- |
| W→L frequency ≥50% reduction | −14.5% ✗ | −54.0% ✗ | −51.3% ✗ | −59.2% ✗ |
| Mean giveback ≥30% reduction | +8.1% ✗ | +3.0% ✗ | +1.5% ✗ | +0.1% ✗ |
| Net expectancy improvement | +0.213R ✓ (significant) | +0.080R ✓ (n.s.) | +0.039R ✓ (n.s.) | +0.003R (n.s.) |

The W→L metric itself is structurally biased toward A's early tiny-profit
exits (a +0.05R ladder exit counts as a "saved winner" while a trend-riding
exit at −0.05R after a 2R peak counts as a loser); §6's economic accounting
is the honest arbiter, and it too fails the challengers.

## 4. §7 probability calibration (E2 on the frozen window)

Short horizons transfer well: PEAK@1m meanPred 0.093 vs observed 0.090
(Brier 0.0176); BREAKEVEN@30m 0.628 vs 0.620. At decision horizons the
ranking transfers but level calibration degrades in the adverse regime:
PEAK@15m meanPred 0.490 vs observed 0.231 (Brier 0.228) with bimodal
reliability (bin 0.4–0.5 → obs 0.137; bin 0.5–0.6 → obs 0.743). The
regime shift (Oct–Nov vs Dec) moved the base rates the validation-fitted
isotonic maps cannot know. Recalibration on production forensics data
(§4 runbook) with per-regime maps is the designated next step.

## 5. Run history & integrity disclosure (§10)

The frozen window was consumed twice: run 1 with a degenerate evaluator
(leaf-value format + double-shrinkage bugs ⇒ near-constant 0.5
probabilities; E2/E5 showed +29.1R), run 2 (FINAL, reported above) with the
corrected evaluator and retrained artifacts. Both runs' summaries are
preserved (`qualification-summary.json` = run 1,
`qualification-summary-final.json` = run 2). No threshold, feature, or
calibration was tuned against this window; the second run differs from the
first only by mechanically-verified bug fixes. **Any future promotion
decision must use a fresh untouched window.**

## 6. Consequences

1. **Operating mode stays SHADOW for every challenger** (E1–E5). DEMO_ACTIVE
   remains implemented but unqualified; LIVE stays structurally unreachable.
   No change to entry models, daily-loss protection, stop limits, or account
   authorization.
2. **C15 (1.5×ATR trailing stop) is the evidence-backed exit-policy
   candidate** — significant on both windows (secondary test: +0.125R vs
   A's +0.090R; frozen OOS: +0.050 vs −0.163 with CI excluding zero). A
   deployment proposal is an owner decision requiring its own review
   package; this delivery only records the evidence.
3. **APG's value proposition narrows honestly**: as an executed exit policy
   it is dominated by a simple trailing stop on this evidence; as a
   monitoring/evidence layer (per-decision features, calibrated
   probabilities, append-only audit) it remains fully functional and
   SHADOW-safe. Its predictive components are validated (calibration
   transfers at short horizons) but need production forensics data and
   per-regime recalibration before any re-qualification attempt.

## 7. Effective sample sizes

364 lifecycles (frozen OOS), 63 (secondary), 425 (train+val pool, 51,000
decision rows). Position-level bootstrap (1,000 resamples, seeded) for all
CIs. Instrument split: EURUSD 56, USDJPY 78, GBPUSD 60, AUDUSD 63, USDCHF
62, USDCAD 45 — no per-instrument qualification is claimed at this sample
size (all conclusions are pooled).

## 8. Reproduction

```bash
python3 scripts/apg/build-replay-lifecycles.py  # train/val corpus (APG-001 cache)
# + dense variant (seed_step 37) for the training corpus used here
cd apps/api && npx ts-node --transpile-only -O '{"module":"commonjs"}' \
  scripts/apg-replay-v2.ts --input <frozen-oos-lifecycles> \
  --out decisions.jsonl --summary summary.json \
  --e2-models ../../artifacts/apg/models/apg-e2 \
  --e3-models ../../artifacts/apg/models/apg-e3 \
  --e4-models ../../artifacts/apg/models/apg-e4 \
  --e5-models ../../artifacts/apg/models/apg-e5
```

Artifacts (delivery package): `apg002-frozen-oos/` (lifecycles +
FREEZE-MANIFEST + both run summaries + calibration audit),
`apg002-research-artifacts/` (APG-001 datasets + summaries, preserved),
`artifacts/apg/models/apg-e{2..5}/` (model artifacts + manifests +
training report), `apg002-pg18-migration-verification.log`.
