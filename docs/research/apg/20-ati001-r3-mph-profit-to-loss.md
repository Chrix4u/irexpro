# IREX-ATI-001 (APG-005) R3 — MPH Profit-to-Loss Investigation and Repair

**Study:** ATI-001 R3 §5b · **Date:** 2026-12-26 · **Challenger:** `MPH_P2L` (harness-side research policy, `ati-replay.ts`) · **Posture:** SHADOW — diagnostics on consumed windows only; no qualification claim; would need its own fresh-window pre-registration (doc 19 discipline)

## 1. The review question

"Investigate why micro-profit harvesting achieved a relatively high win rate but negative net returns. Improve the profit-to-loss relationship rather than merely increasing win rate."

## 2. Anatomy: why 67% wins still lose money

Both windows, identical mechanism (all values net R, 1× costs; exit-reason decomposition from the replay outcomes):

| Window | n | win rate | mean win | mean loss | payoff \|w/l\| | net/trade | breakeven payoff at this win rate |
| --- | --- | --- | --- | --- | --- | --- | --- |
| DEV 2026-11-16..12-18 | 364 | 0.668 | +0.239 | −0.887 | **0.27** | −0.135 | 0.50 |
| EVAL 2026-12-21..24 | 45 | 0.667 | +0.217 | −0.865 | **0.25** | −0.143 | 0.50 |

Exit-reason decomposition (DEV):

| Exit | n | mean R | total R |
| --- | --- | --- | --- |
| target reached (harvest) | 236 | +0.245 | +57.9 |
| early cut (unsuccessful entry) | 67 | −0.714 | −47.8 |
| full stop | 52 | −1.118 | −58.1 |
| protective stop (trail) | 7 | +0.045 | +0.3 |
| run-to-end | 2 | −0.658 | −1.3 |

The mechanism, precisely:

1. **The harvest target is cost-driven and tiny.** The production target
   geometry (`exitCost × 1.6 + 0.05R`, volatility floor, cap 0.35R that never
   binds) lands at ≈0.18–0.20R — the cap is never reached. Every win pays the
   exit leg (≈0.07–0.08R), so **costs consume ~30% of every harvested win**.
2. **Losses run to the full stop**: −1.118R average on the 52 full stops;
   one full stop erases ~4.6 harvested targets. The 14% of trades that stop
   out fully account for −58R — more than the entire +58R harvest stream.
3. **The early cut under-delivers**: it triggers on a 0.55R adverse excursion
   within 5 minutes but FILLS at the next bar open — realizing −0.714R on
   average (0.16R of trigger-to-fill slippage), 64% of a full stop.
4. The arithmetic: at a 0.67 win rate, breakeven needs payoff ≥ 0.50; MPH
   produces 0.25–0.27. Expectancy = 0.667×0.239 − 0.333×0.887 = −0.135R ✓.

## 3. The repair (two iterations, both measured)

### 3.1 v1 — half-harvest + C15 trail on the remainder

P1 momentum-scaled target · P2 harvest HALF at target, trail the remainder at
1.5×ATR(15) · P3 barrier-level hard early stop (armed at −0.40R close, stop at
the −0.55R price level — a barrier fill instead of the next-open cut).

| Variant (DEV) | win rate | mean win | mean loss | payoff | net/trade |
| --- | --- | --- | --- | --- | --- |
| MPH (production) | 0.668 | +0.239 | −0.887 | 0.27 | −0.1349 |
| v1 half+trail | 0.599 | +0.248 | **−0.718** | **0.35** | −0.1395 |

The loss side repaired exactly as designed (full stops 52 → 4; mean loss
−0.89 → −0.72) — but a micro-target + wide-trail remainder structurally exits
at breakeven (309 exits at −0.02R average), giving back the win side. Net
unchanged-to-slightly-worse. **Diagnosis: the right tail cannot materialize
from a +0.2R peak with a 1.5×ATR trail.**

### 3.2 v2 — registered repair: target floor + hard stop, full harvest

Keeps P1 + P3, restores FULL harvest, keeps the production small-profit trail,
and adds the decisive lever found by the DEV sweep — a **target floor**:

| min target floor (DEV, n=364) | win rate | mean win | mean loss | payoff | net/trade |
| --- | --- | --- | --- | --- | --- |
| 0 (production ≈0.19R effective) | 0.607 | +0.241 | −0.719 | 0.34 | −0.1361 |
| 0.30R | 0.596 | +0.265 | −0.718 | 0.37 | −0.1318 |
| **0.50R (registered)** | **0.582** | **+0.317** | −0.726 | **0.44** | **−0.1183** |
| 0.80R | 0.582 | +0.313 | −0.726 | 0.43 | −0.1208 |
| 1.20R | 0.582 | +0.313 | −0.726 | 0.43 | −0.1208 |

The floor raises the mean win +32% and the payoff 0.34 → 0.44 while the win
rate DROPS (0.607 → 0.582) — **a profit-to-loss repair, not a win-rate
patch**, exactly as directed. Floors above 0.5R saturate (the trades that can
reach them are the same); 0.5R is the knee. The momentum-scaled target bonus
proved inert (the MHPE short-horizon heads are barely informative at these
horizons — AUC 0.51–0.55, doc 11) and is retained only as a harmless
hold-into-agreement rule.

### 3.3 Registered variant, both windows and two cost scales

| Policy | DEV 1× | DEV 2× | EVAL 1× | EVAL 2× |
| --- | --- | --- | --- | --- |
| MPH (production) | −0.1349 | −0.2731 | −0.1433 | −0.2358 |
| **MPH_P2L (registered)** | **−0.1183** | **−0.2538** | −0.1660 | −0.2496 |
| Δ | **+0.017** | **+0.019** | −0.023 | −0.014 |

The improvement is consistent and cost-robust on the 8× larger DEV window
(+6.1R and +6.8R on the window at 1×/2×); the EVAL window (n=45, one week)
shows the opposite sign with a difference (−0.023R) far inside its noise band.
The honest split verdict: **the profit-to-loss relationship improves
decisively (payoff 0.27 → 0.44, mean loss −0.89 → −0.73, full stops 52 → 4);
net expectancy improves on DEV but is NOT established as positive anywhere —
MPH_P2L remains a negative-expectancy policy on both windows.**

## 4. Why no harvest design fixes the net (the structural ceiling)

- At the best achievable operating point (win 0.58, payoff 0.44) the
  expectancy is 0.58×0.317 − 0.42×0.726 = −0.118R: the breakeven payoff at
  0.58 wins is 0.72 — the sweep shows the frontier saturates at 0.44.
- The binding constraint is the entry edge, not the exit: on the SAME
  lifecycles the best exit family known (C15/F6B trails) reaches only
  +0.05..+0.19R/trade (doc 18), and the §2 forensics attribution bounds what
  exit management can add. The micro-profit band (median hold 4–6 minutes)
  additionally pays the highest cost-to-win ratio of any family (~30% of
  every win).
- Recommendation: do NOT pursue the micro-profit band for execution. The
  harvest concept survives only as a component inside wider-stop families
  (ATH's partial harvest). The ISS cost gates already exclude MPH from
  selection; the priority remains the pre-registered F6B confirmation
  (doc 19).

## 5. Deliverables and discipline

- `MPH_P2L` is implemented as a harness-side research challenger in
  `ati-replay.ts` (APG E-family precedent: research policies live in the
  engine; the production families in `ati-strategies.ts` are UNCHANGED). The
  sweep flags (`--p2l-min-target`, `--p2l-target-bonus`, `--p2l-target-cap`,
  `--p2l-base-cap`) are research-only; the registered defaults are baked in.
- Every number above is from consumed windows (DEV in-sample, EVAL
  MHPE-out-of-sample) — **no qualification claim is made**; MPH_P2L stays
  SHADOW and would require its own fresh-window pre-registration before any
  promotion discussion.
- Production impact: none. No orchestrator, no runtime config, no LIVE path
  touches MPH_P2L; the deployed ladder, C15 and F6B postures are unchanged.
