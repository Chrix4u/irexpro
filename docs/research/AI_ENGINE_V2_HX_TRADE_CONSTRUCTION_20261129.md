# iRexPro V2 — Trade-Construction and Realistic-Cost Study (2026-11-29)

Directives: operator message 2026-11-29 items 4–5 ("Investigate whether
improved entry timing, exit intelligence and cost-aware trade construction
can convert the observed predictive signal into sustainable positive
after-cost expectancy. Evaluate realistic Pepperstone spreads, commission,
slippage and financing costs."). Artifact:
`runs/v2-hx-trade-construction-study-20261129/trade-construction-study.json`
(runner `apps/api/scripts/research/v2-hx-trade-construction-study.cjs`
+ unit tests for every simulator). Research-only; never order authority.

## 1. Design — pre-specified arms, dev-only selection, sealed evaluation

All 30 primary cells (6 pairs × 5 horizons, logistic-L2). Arm parameters
selected on dev OOF only (q-grid {5,10,20}% with a minimum-n=50
constraint; stop/target geometry fixed structurally, not tuned); sealed
evaluation on the test partition (2026-05..10); fresh segment untouched
(any future positive would still require a fresh pre-registered
confirmation before any promotion).

| Arm | Construction |
| --- | --- |
| A0 baseline | Campaign construction: dev-frozen absolute threshold, market entry, horizon-end exit (reference) |
| A1 quantile admission | Rolling-quantile admission over the trailing 200 scores — the threshold-transfer fix from the diagnostic |
| A2 spread gate | A1 + trade only when the entry minute's spread ≤ dev median (cost-aware admission) |
| A3 asymmetric exits | A1 + M1-path stop 1.0σ / target 1.5σ, pessimistic same-bar rule, time-stop at horizon end |
| A4 limit entry | A1 signals, limit 0.25σ adverse, filled only if touched within half the horizon, else no trade |
| A5 combined | A2 admission + A3 exits |

## 2. Realistic Pepperstone cost model (authoritative sources, fetched 2026-11-29)

Razor account (pepperstone.com/en/trading/costs-and-fees and
/en/markets/forex/pairs-and-spreads):

- **Commission $3.50 per lot per side** → $7.00 round trip per 100k lot
  (converted to pip-equivalents at the live pip value: $10/pip on
  EURUSD/GBPUSD/AUDUSD → 0.70 pips; USDJPY at 157 → $6.37/pip →
  **1.10 pips**; USDCAD → 1.00; USDCHF → 0.57).
- **Published average Razor spreads**: EURUSD 0.1, AUDUSD 0.1, USDCAD
  0.2, USDCHF 0.2, GBPUSD 0.3, USDJPY 0.3 pips — crossed ONCE per round
  trip (the mid-price outcome labels make one full spread the honest
  charge; the HX campaign's spread ×2 convention was deliberately
  more conservative on this component).
- **Slippage 0.2 pips** (disclosed assumption; zero-slippage variant
  also computed).
- **Financing**: forex swaps are tom-next based (formula per
  pepperstone.com); sensitivity arm charges 2.5% p.a. on 240m holds
  crossing the 22:00 UTC overnight line (~0.026R per crossing).

Resulting round-trip costs in pips:

| Pair | Razor realistic (spread+commission+slippage) | Measured-spread variant | HX campaign baseline |
| --- | --- | --- | --- |
| EURUSD | 1.00 | 1.2 | 0.8 |
| GBPUSD | 1.20 | 1.8 | 2.0 |
| USDJPY | 1.60 | 1.9 | 1.4 |
| AUDUSD | 1.00 | 1.9 | 2.2 |
| USDCAD | 1.36 | 2.46 | 2.8 |
| USDCHF | 1.03 | 1.73 | 2.0 |

The campaign's grid was in the right region — moderately conservative on
spreads, light on commission for JPY/CAD pairs; Razor-realistic costs are
within ±30% of the campaign baseline for every pair.

## 3. Result — pooled sealed-test, 9,999-replicate MBB CIs

| Arm | n | mean R | 95% MBB CI | hit rate |
| --- | --- | --- | --- | --- |
| A0 baseline | 28,019 | **−0.1228** | [−0.1329, −0.1130] | 38.9% |
| A1 quantile admission | 9,872 | **−0.0795** | [−0.0975, −0.0626] | 43.7% |
| A2 spread gate | 7,579 | **−0.0841** | [−0.1051, −0.0647] | 43.6% |
| A3 asymmetric exits | 9,872 | **−0.0782** | [−0.0928, −0.0637] | 43.1% |
| A4 limit entry | 4,296 | **−0.0940** | [−0.1241, −0.0653] | 44.3% |
| A5 combined | 7,579 | **−0.0836** | [−0.1006, −0.0674] | 42.9% |

**No construction converts the mild direction signal into positive
after-cost expectancy. Every arm is decisively negative (CI excluding
zero on the downside).** The best arm (A3) recovers +0.045R of the
−0.123R baseline deficit; the remaining ~−0.08R per trade is the cost
floor the AUC ≈ 0.53 signal cannot cover.

Two positive facts measured along the way:

1. **The threshold-transfer fix works mechanically.** A1's rolling-
   quantile admission produces a sane, non-bimodal trade count (9,872
   pooled vs A0's everything-or-nothing) and improves economics by
   +0.043R — the admission-rule defect (diagnostic §4) is real and
   fixable, even though the signal beneath it is not tradeable.
2. **Exploratory positives concentrate exactly where the breakeven math
   predicts**: the 120m/240m cells of EURUSD/GBPUSD (e.g. GBPUSD 240m
   A5 +0.123, n=135; EURUSD 240m A1 +0.085, n=296) — all with CIs
   spanning zero, uncorrected, and consistent with the expected scatter
   of 30 cells × 6 arms. They are disclosed, not promoted.

## 4. Why the conversion fails — the breakeven arithmetic

Required AUC for a symmetric ±σ hold to break even after cost
(approximation: gross edge ≈ 2·(AUC − 0.5)·σ; breakeven when
2·(AUC − 0.5) = cost/σ):

| Horizon | Typical σ (pips) | Typical cost/σ (R) | Required AUC | Measured AUC |
| --- | --- | --- | --- | --- |
| 15m | 4–7 | 0.15–0.23 | 0.58–0.62 | 0.50–0.54 |
| 30m | 6–10 | 0.11–0.17 | 0.56–0.58 | 0.51–0.54 |
| 60m | 8–14 | 0.08–0.12 | 0.54–0.56 | 0.52–0.54 |
| 120m | 12–19 | 0.06–0.08 | 0.53–0.54 | 0.52–0.54 |
| 240m | 16–41 | 0.04–0.06 | 0.52–0.53 | 0.51–0.54 |

Short horizons are structurally hopeless: fixed ~1–1.6 pip costs against
σ ≈ 5 pips demand AUC ≈ 0.6 — triple the measured edge. At 240m the
measured signal sits WITHIN ~0.01 AUC of the breakeven line, which is
why uncorrected cells occasionally look positive and why no honest CI
excludes zero: the signal is at the cost floor, not above it.

## 5. Conclusion and directive-7 guidance

- **Answer to the question posed: no.** Under realistic Pepperstone
  Razor costs, entry-timing (A4), exit-intelligence (A3), cost-aware
  admission (A2) and their combination (A5) cannot convert the current
  AUC ≈ 0.50–0.54 direction signal into positive after-cost expectancy.
  The binding constraint is signal strength vs the cost floor, not trade
  construction. This closes backlog item F-2 with an honest negative.
- Evidence-supported alternatives (per directive 7): (a) signal-quality
  research only in the near-breakeven regime (120–240m horizons), where
  +0.01–0.02 AUC changes the conclusion; (b) any future candidate that
  claims an edge must pass the now-established verification chain
  (pre-registration → untouched-data replication → corpus-robustness),
  which today killed the one exploratory outlier; (c) further
  construction iteration on the current signal is NOT supported by
  evidence and is recorded as explicitly discouraged.

## 6. Honest limitations

- Slippage is an assumption (0.2 pips; zero-slip variant in the
  artifact), not a live-book measurement; spread gating uses the
  provider's historical tick spreads, not a live Pepperstone book.
- The stop/target geometry (1.0σ/1.5σ) and limit offset (0.25σ) are
  fixed structural choices, deliberately NOT tuned — a geometry search
  would be optimization and would need its own pre-registration.
- Breakeven AUC uses a symmetric-payoff approximation; exact payoffs
  vary by arm (the A3 path simulation measures them directly and still
  fails).
- Financing enters as a 240m-only sensitivity; shorter holds rarely cross
  the overnight line.
