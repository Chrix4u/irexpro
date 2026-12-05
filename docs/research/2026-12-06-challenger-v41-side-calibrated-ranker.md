# Challenger v41: side-calibrated non-negative-edge ranker — 2026-12-06

## Status in one line

v41 is the next research-only generation of the USDJPY single-pair
challenger lineage (v39 density-budgeted expected-net ranker, v40
ensemble uncertainty-aware ranker). Its machinery is fully tested in CI
on synthetic fixtures; **no profitability claim is made here** and
nothing in it can grant paper, DEMO or LIVE execution authority.

## Motivation: the honest weaknesses v40 exposed

The v40 synthetic end-to-end mechanics check ran the full purged
walk-forward pipeline and its fail-closed research gate behaved exactly
as designed (it reported `research_gate_passed=false` on the
`minimum_trade_evidence` check). Two structural weaknesses motivated
v41:

1. **Negative-edge entries were structurally possible.** v40's threshold
   grid was built from unconditional quantiles of the committee's best
   predicted net, which include negative values; in the mechanics run
   one fold selected a threshold of -0.126 bps, meaning the strategy
   could enter trades its own committee believed were net-losing after
   frictions. A profitable strategy must never be able to do that.
2. **One global gate for both sleeves.** A single
   (threshold, dispersion ceiling, probability floor) triple governed
   LONG and SHORT entries together, even though the two sleeves have
   different payoff scales, different committee dispersion and
   different calibration curves. In the mechanics run the long sleeve
   dominated the short sleeve roughly 6:1.

## What changed relative to v40

1. **Structurally non-negative edge floor.** Each side's threshold grid
   is the non-negative quantiles of that side's own predicted expected
   net (plus exactly zero). A side can only trade when the committee
   believes that side's friction-aware expected net return is at or
   above zero basis points. This is not a tuned parameter; it is a
   structural property pinned by tests.
2. **Side-specific gate economics.** LONG and SHORT sleeves each select
   their own (threshold, dispersion ceiling, probability floor) from
   pre-declared grids on the inner early-stop tail only, each clearing
   per-side economic minimums (>= 100 rows, PF >= 1.10, mean > 0 bps).
   A vectorized joint pair selection then maximizes pooled profit
   factor subject to the combined [0.05, 0.25] density budget, the
   pooled >= 200-row floor and the two-sided fraction floor (each side
   >= 5% of combined trades).
3. **Per-side isotonic calibration.** The win-probability map for each
   side is fitted on that side's inner-tail rows only. When a side is
   too sparse in the inner tail (< 100 selected rows) it falls back to
   the pooled calibrator and the report records
   `inner_tail_pooled_fallback` for that side, so no calibration is
   ever silently shared.

Everything else is deliberately preserved from v40: the five-member
bagged committee per side (seeds 11/23/37/51/67), 5-minute horizon,
purged walk-forward with horizon-sized purge and embargo, expanding
training windows, inner-tail-only parameter selection, the two-sided
fraction floor, the committee-agreement gate (>= 60%), the strict
research gate (Sharpe >= 1.0, PF >= 1.15, max drawdown <= 12%, >= 60%
positive folds, >= 250 trades, bounded median entry interval) and the
fail-soft inner calibration fallback that reports
`calibration_passed=false` instead of silently weakening floors. The
research gate additionally asserts
`non_negative_side_thresholds=true` for every fold.

## What is verified (CI, synthetic fixtures)

The suite in `tests/test_single_pair_v41_side_calibrated.py` pins:

- locked governance floors, the five-member committee definition and
  the per-side row floor;
- the threshold grid is structurally non-negative even when a side's
  predicted edge is mostly negative, and an empty side yields no
  candidates;
- inner-tail pair selection respects the combined density budget,
  pooled row floor, two-sided floors and per-side economic minimums,
  with each side's gate drawn from the pre-declared grids;
- the chosen per-side gates reproduce exactly the masks used during
  selection, and no row is ever gated by the opposite side's
  parameters;
- fail-soft fallback when no economically eligible pair exists and
  fail-closed `ValueError` when no density-eligible two-sided pair
  exists at all;
- side isotonic calibrators are monotone, bounded to [0, 1], and a
  starved side falls back to the pooled calibrator with recorded
  provenance;
- **no-leakage proof**: with identical features, altering realized
  outcomes never changes `active_trade`, `predicted_long` or the
  calibrated probability;
- a positive control with causal synthetic edges on BOTH sides: the
  pipeline finds an eligible two-sided pair with side-isotonic
  calibration — this proves the machinery can detect per-side edge
  when present, **not** that the real market has one;
- `_fit` is deterministic for fixed data and seeds.

## What is NOT established

- No run on the real frozen USDJPY corpus has happened yet. The new
  `USDJPY v41 Side-Calibrated Research` workflow performs it: a
  qualification walk-forward strictly before the 2026-09-22T18:00:00Z
  holdout boundary, and only on a passing gate a full-corpus
  prospective run whose final folds validate after that boundary.
- Whether side-specific economics increase trade evidence enough to
  clear the >= 250-trade gate on the real corpus is an empirical
  question the workflow will answer honestly, including a HOLD.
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
