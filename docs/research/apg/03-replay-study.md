# APG 03 — Deterministic Replay Study & Qualification Decision (IREX-APG-001 Phases 19–20)

**Date:** 2026-12-22 · **Engine:** `apps/api/scripts/apg-replay.ts` (TypeScript —
replays the EXACT production modules; zero reimplementation drift) · **Sample:**
295 deterministic synthetic entry lifecycles on REAL broker M1 paths
(2026-10-01 → 2026-11-13, 6 pairs; entries from z-scored M5 momentum/pullback
rules computed only from pre-entry data; 240-minute observation windows;
TP 3R / SL 1R geometry; route-tagged; NOT historical trades — see §5 limits).

---

## VERDICT: Candidate E (APG deterministic ensemble) is **NOT QUALIFIED** for
## DEMO_ACTIVE. The subsystem ships and stays in **SHADOW** mode.

The acceptance targets (winner→loser ≥50% reduction, mean giveback ≥30%
reduction, net EV improvement, profit-factor improvement, drawdown
non-regression) are **NOT met** by the deterministic candidate on this sample.
Per the directive, the failure is reported honestly; no criterion was weakened
to force a pass.

## 1. Final counterfactual comparison (round 4, measurement bug fixed)

| Policy | Mean exit R | Win rate | Profit factor | Winner→loser rate* |
| --- | --- | --- | --- | --- |
| **A** deployed ladder (0.395R arm, 0.40–0.90 retention) | **+0.057** | 59.3% | 1.15 | 0.260 |
| B fixed 50% capture | −0.041 | 44.4% | 0.77 | — |
| C 1.5×ATR trailing stop | **+0.231** | 59.3% | 2.17 | — |
| D breakeven at +1R | −0.012 | 21.4% | 0.98 | — |
| **E** APG deterministic ensemble | −0.114 | 29.8% | 0.80 | 0.626 |

\* lifecycles whose path peak reached ≥0.15R but exited ≤0: A 61/235, E 147/235.

**E is dominated by A on every acceptance metric.** On the 293 lifecycles E
closed early: 117 improved vs 148 degraded relative to A's eventual outcome on
the same lifecycles (E mean −0.136R vs A +0.057R on that subset).

## 2. Why the deterministic rules fail here (root-cause analysis)

- 155/293 E closes came from `MAE_BUDGET_EXCEEDED` and 106 from
  `GENUINE_REVERSAL`/`STRUCTURE_INVALIDATED`. This entry population (tight-stop
  momentum breakouts, TP 3R) **routinely prints pullbacks deeper than 0.8R —
  and deeper than 1.25×ATR — before running to target**. Deterministic
  excursion budgets cannot distinguish those recoverable pullbacks from real
  failures; they cut the future winners at −0.1..−0.4R.
- Three calibration iterations were performed and are documented below
  (reversal strictness 3→4-of-5 votes with mandatory structure break and
  1.8 ATR depth; EV-gate tightening; volatility-scaled MAE budget). None
  changed the conclusion: the information needed to separate the populations
  is simply not present in deterministic thresholds. **That separation is
  exactly what the trained model overlay is for** — which is why the directive
  specified an ML pipeline in the first place.

## 3. Measurement bug found and fixed during the study (evidence of rigor)

Round 1 credited policy A (and B/C/D) with a **TP exit whenever either barrier
was touched in a candle** — inflating A to a spurious PF 4.97 / win 77%. The
bug was caught when E's numbers looked implausibly bad relative to A, audited,
and fixed (`barrierOutcome`: separate TP/SL classification; same-bar ambiguity
conservatively resolves to SL). **Corrected A statistics (PF 1.15, win 59.3%)
are the honest baseline.** All rounds below use the fixed measurement.

## 4. Iteration log (all on the same frozen 295-lifecycle sample)

| Round | Change | E mean R | E win | E PF | Conclusion |
| --- | --- | --- | --- | --- | --- |
| 1 | initial thresholds (3/5 reversal votes) | −0.023 | 41.0% | 0.94 | reversal over-fires (74% of closes) |
| 2 | reversal 4/5 + mandatory structure + 1.8 ATR; structure-thesis needs currentR < −0.25 | −0.113 | 29.8% | 0.80 | thesis MAE budget now dominant failure |
| 3 | (barrier measurement bug fixed — affects A/B/C/D, not E) | −0.113 | 29.8% | 0.80 | honest baseline established |
| 4 | volatility-scaled MAE budget `max(routeBudget, 1.25×ATR)` capped at 1R | −0.114 | 29.8% | 0.80 | no material change: population's pullbacks exceed even scaled budgets |

## 5. What this study does and does NOT establish (honest scope)

- It qualifies/un-qualifies **decision logic on a controlled sample**: synthetic
  entries on real price paths, deterministic replay, causal features only,
  observation ends at the last candle. It is NOT production trade P&L and NOT
  a claim about the owner's actual account.
- The deployed baseline A on this sample shows winner→loser 0.260 — the true
  production number requires the Phase 1 production forensics export (blocked,
  see doc 01 §1).
- Policy C (1.5×ATR trail, +0.231R, PF 2.17) is the strongest simple
  alternative on this sample — a **research observation only**; changing the
  deployed exit to C is a separate review-gated decision, not taken here.

## 6. Consequences for the delivery

1. **Operating mode stays SHADOW** (the default). `DEMO_ACTIVE` remains
   implemented but UNQUALIFIED — activation would contradict this evidence.
2. The **trained-model overlay** (Phase 20 pipeline: features → recovery
   labels → gradient-boosted survival models → calibration → walk-forward) is
   the designated path to qualification. It requires the production forensics
   export (Phase 1 blocker) for training data; the pipeline is delivered and
   self-tested on synthetic data, ready to run when data arrives.
3. Re-qualification protocol: freeze a NEW out-of-sample window (data after
   2026-11-13), re-run this exact replay engine, require E' (APG+model) to
   meet ALL acceptance targets vs A on the SAME lifecycles with position-level
   bootstrap confidence intervals — before any DEMO_ACTIVE request.

## 7. Reproduction

```bash
python3 scripts/apg/build-replay-lifecycles.py --per-day 4   # 295 lifecycles
cd apps/api && npx ts-node --transpile-only -O '{"module":"commonjs"}' \
  scripts/apg-replay.ts --input ../../artifacts/apg/replay-lifecycles.jsonl \
  --out ../../artifacts/apg/replay-decisions.jsonl \
  --summary ../../artifacts/apg/replay-summary.json
```

Artifacts: `artifacts/apg/replay-lifecycles.jsonl` (295),
`replay-decisions-r{1..4}.jsonl`, `replay-summary-r{1..4}.json` (rounds 1–4
preserved as evidence; the unfixed-measurement rounds are labeled in §3).
