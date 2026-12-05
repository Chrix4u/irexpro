# Challenger v40: ensemble uncertainty-aware expected-net ranker — 2026-12-06

## Status in one line

v40 is the next research-only generation of the USDJPY single-pair
challenger lineage (v38 triple-barrier classifier, v39 density-budgeted
expected-net ranker). Its machinery is fully tested in CI on synthetic
fixtures; **no profitability claim is made here** and nothing in it can
grant paper, DEMO or LIVE execution authority.

## What changed relative to v39

1. **Bagged committee per side.** Five XGBoost regressors per side
   (seeds 11/23/37/51/67, `colsample_bytree` 0.70) replace the single
   v39 regressor. The ensemble mean is the friction-aware expected net
   return; member dispersion is an epistemic-uncertainty proxy.
2. **Uncertainty-aware abstention.** A candidate trades only when the
   selected side's ensemble standard deviation is at or below a
   dispersion ceiling, chosen on the inner early-stop tail inside the
   density budget. High committee disagreement abstains.
3. **Calibrated win-probability floor.** An isotonic map from predicted
   edge to realized P(net > 0), fitted on the inner tail only, replaces
   v39's fixed sigmoid heuristic; a floor from a pre-declared grid gates
   every candidate.
4. **Committee-agreement gate.** At least 60% of members must agree with
   the ensemble side choice before a trade can activate.

Everything else is deliberately preserved from v39: 5-minute horizon,
purged walk-forward with horizon-sized purge and embargo, expanding
training windows, inner-tail-only parameter selection, the [0.05, 0.25]
density budget, the two-sided fraction floor, the strict research gate
(Sharpe >= 1.0, PF >= 1.15, max drawdown <= 12%, >= 60% positive folds,
>= 250 trades, bounded median entry interval) and the fail-soft inner
calibration fallback that reports `calibration_passed=false` instead of
silently weakening floors.

## What is verified (CI, synthetic fixtures)

The suite in `tests/test_single_pair_v40_ensemble_uncertainty.py` pins:

- locked governance floors and the five-member committee definition;
- inner-tail selection respects the density budget, two-sided floors and
  economic minimums (PF >= 1.10, mean > 0) with pre-declared grids;
- fail-soft fallback when no economically eligible candidate exists and
  fail-closed `ValueError` when no density-eligible two-sided candidate
  exists at all;
- rows above the chosen dispersion ceiling can never activate;
- isotonic calibration is monotone and bounded to [0, 1];
- **no-leakage proof**: with identical features, altering realized
  outcomes never changes `active_trade`, `predicted_long` or the
  calibrated probability;
- density accounting reports two-sided evidence and mean active
  committee agreement;
- a positive control: with a strong causal synthetic edge the pipeline
  finds an eligible two-sided candidate — this proves the machinery can
  detect edge when present, **not** that the real market has one;
- `_fit` is deterministic for fixed data and seeds.

## What is NOT established

- No run on the real frozen USDJPY corpus has happened yet. The new
  `USDJPY v40 Ensemble Research` workflow performs it: a qualification
  walk-forward strictly before the 2026-09-22T18:00:00Z holdout
  boundary, and only on a passing gate a full-corpus prospective run
  whose final folds validate after that boundary.
- The synthetic positive control is a mechanics check on clearly
  labelled artificial data. It is not evidence of market edge and must
  never be quoted as one.
- As with every earlier challenger in this lineage, quote-close proxy
  economics are not broker fills: real commission, financing,
  slippage, tick ordering and fill eligibility remain unreproduced.

## Promotion boundaries (unchanged)

- `approved_for_paper=false` and `approved_for_live=false` are hard-coded
  in every report this module writes.
- The module never persists promotable weights, never touches the model
  registry, and cannot modify admission, risk, sizing or accounting
  controls.
- Even a passing research gate earns only the right to propose a
  separately reviewed, tiny paper-shadow trial with unchanged
  production strategy authority. Production Plan B/M1 routing is not
  affected by this research in any way.
