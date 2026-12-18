# iRexPro V2 — RH Phase: Failure Analysis — Why Previously Developed iRexPro Models Failed to Generalize

Phase: **Real historical market intelligence** (directive 2026-11-28, item 8).
Method: this analysis is grounded in the in-repo evidence — the ~30 numbered
research families and their code (`services/ai-engine/app/domain/training/`),
the independent audit findings (`AI_ENGINE_V2_AUDIT_FINDINGS_20261127.md` §4d),
the component map (`AI_ENGINE_V2_COMPONENT_MAP_20261127.md`), the terminal
campaign's own docstring (`bounded_final_campaign.py`), and the E-10 results
of this program (`runs/v2-e10-campaign-20261128/e10-results.json`).

## 1. What "the previously developed models" were

- A long version treadmill of research families: `single_pair_v11` …
  `single_pair_v39` (USDJPY single-pair first: calibrated gating,
  two-sided economic, short-regime, rank-calibrated net, temporal
  consistency, barrier-normalized payoff, conditional event payoff,
  profitability classifier/tail safety, high-frequency three-class,
  microstructure triple barrier, density-budgeted ranker …), then the
  six-pair family `six_pair_v73…v75` (profitability router, micro-EV
  router, quote sleeve router, pair specialists), plus `demo_*` and
  `ood_*` shadow lines, and finally `bounded_final_campaign.py` — the
  explicit terminal attempt to stop the treadmill.
- The owner's own generated logistic (`ai/owner-demo-entry-outcome-model.generated.ts`)
  was trained on **53 long + 45 short samples** (component map P4,
  cutoff 2026-11-19, RESEARCH_ONLY).

## 2. Documented failure mechanisms (each with its evidence)

1. **Multiple-comparisons treadmill (audit D2).** ~30 families, each
   passing a per-family research gate (balanced accuracy ≥ 0.52, Sharpe
   ≥ 1.0, PF ≥ 1.15, maxDD ≤ 0.12, ≥ 100 non-overlapping periods) — but
   applied AFTER iterating families. The probability that some family
   passes by chance is far above the per-family error rate. Nothing was
   family-wise controlled; winners of that lottery then failed live/demo
   generalization. This is the single most-documented root cause.
2. **Reported-metric contamination (audit D1).** In `train_xgboost.py`
   the early-stopping `eval_set` is the same validation slice whose
   metrics are reported — a mild but real optimistic bias baked into
   headline offline numbers.
3. **Untouched data was repeatedly re-purposed.** Every "new" family
   consumed the same finite historical windows; "holdout" successively
   became development data for the next numbered family
   (`bounded_final_campaign.py` had to FORBID new future holdouts to
   stop exactly this).
4. **Uncontrolled iteration left unreproducible state (audit A6).** Five
   research modules import files that were never committed
   (`quote_microstructure`, `single_pair_v41/v42`); stale `__pycache__`
   artifacts prove they ran locally. Results that cannot be reproduced
   in-repo cannot be audited — an overfitting surface that is invisible
   by construction.
5. **Exit-policy confounding.** Exit management is the dominant economic
   lever (audit A7: five+ divergent exit/protection implementations for
   the same concept). Families attributed improvements to their
   "prediction" component while much of the measured difference came from
   exit/threshold/protection tuning — the E-10 campaign of this program
   demonstrated exactly that: exit-policy variants moved netR while
   prediction stayed null, and after costs every matrix cell stayed
   negative (−0.248 … −0.391 R).
6. **Cost realism gaps.** `2026-11-04-commission-r-calibration-gap.md`
   documents the historical friction underestimation; the broker
   evidence window's own implied friction (~0.6 USD/lot commission
   family) was not in the v-series cost models. Cost-normalized edge
   claims were therefore optimistic.
7. **Tiny effective samples for the owner-generated models.** 53/45
   samples for the generated logistic is far below any credible
   estimation floor for a 13-feature model; the research gate's
   ≥100-period requirement was not matched by effective sample size of
   the deployed artifacts.
8. **Selection on correlated evidence, not independent confirmation.**
   `zai_economics_first_gate.py` (PBO ≤ 0.5, DSR > 0, two independent
   windows) was the right idea but defined for exactly one family line —
   the treadmill outside it never adopted it.

## 3. Why they failed to GENERALIZE (the synthesis)

The failure is not that every family lacked signal; it is that the
evaluation protocol could not distinguish (a) real signal, (b) selection
noise from ~30 parallel attempts, and (c) exit-policy economics. With
post-hoc per-family gates, contaminated validation, re-purposed holdouts,
and underestimated costs, the "passing" families were dominated by (b)
and (c) — which do not transfer out-of-sample. The E-10 and PI phases of
this program independently confirmed: threshold/exit tuning alone does
not create predictive advantage (all cells negative after costs), and
synthetic-only validation cannot establish real-data value.

## 4. What the RH campaign does differently (the registered new hypothesis)

**Registered hypothesis for this campaign:** "classical low-complexity
baselines (prior, L2 logistic, recency-weighted logistic, ridge, AR(p),
shallow boosted stumps), under leakage-controlled chronological
evaluation on genuine multi-instrument public market data, with
identical fixed-horizon outcome definitions for all candidates, a
sealed untouched test partition, family-wise multiplicity disclosure,
and real measured transaction costs, are the right first evaluation of
predictive intelligence."

Corresponding controls (all implemented and tested in-repo):

| Failure mechanism | RH control |
| --- | --- |
| Multiple comparisons | family count declared (5 direction + 4 regression models); untouched test read ONCE; multiplicity note in the gate; family-wise correction reported |
| Validation contamination | chronological walk-forward with purge + embargo; train-only scaler; train-only thresholds; sealed untouched test (2 months) never touched for tuning |
| Holdout re-purposing | the test partition is sealed by construction; no next-numbered family exists |
| Exit confounding | Layer A (prediction quality, FULL grid) strictly separated from Layer B (one identical standardized fixed-horizon policy; direction-quality differences only) |
| Cost optimism | real measured tick spreads per symbol + commission baseline 0.2 pips + 0.6 pips sensitivity schedule |
| Tiny samples | 24,416 dev / 6,336 val / 6,317 test rows on 2.2M real M1 bars |
| Non-reproducible state | deterministic scripts; committed run artifact with SHA-256; byte-identical reruns verified |

**Do NOT repeat unsuccessful model families without a documented new
hypothesis.** The v-series families (XGBoost event/actionability
classifiers, profitability routers, pair specialists, triple-barrier
microstructure rankers) are not re-evaluated in this campaign. Any future
reuse requires ALL of: a written new hypothesis distinct from §2's
mechanisms; family-wise pre-registration with counted multiplicity;
nested selection with purged/embargoed untouched outer folds; effective
sample size stated; real-cost Layer B with the Layer A/B separation; and
a pre-declared stopping rule. The current campaign's honest outcome
(direction AUC 0.518 on untouched test for the logistic family; after-cost
CI still including zero; gate NOT_RECOMMENDED) is itself the baseline any
future family must beat on the same sealed protocol — family-wise.

## 5. Standing conclusions

- The v-series did not fail because "ML cannot work"; it failed because
  the evaluation could not prove it worked. The program now has an
  evaluation stack that CAN prove or disprove it, and the first honest
  real-data answer is: a small real direction edge exists (~0.52 AUC,
  logistic family only) and is not yet sufficient after costs; robust
  vol-regime predictability exists (~0.60 AUC) but is not an edge.
- Every claim in §2/§3 is code-grounded and reproducible from the repo.
