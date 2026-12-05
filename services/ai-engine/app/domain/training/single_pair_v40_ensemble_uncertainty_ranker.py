"""USDJPY v40 ensemble uncertainty-aware expected-net ranker.

Research-only 5-minute architecture. Extends the v39 density-budgeted
expected-net ranker with three intelligence upgrades, every one of them
selected strictly on the inner early-stop tail of the training window:

1. Multi-seed bagged ensemble per side (K members with different seeds and
   reduced column subsampling). The ensemble mean is the friction-aware
   expected net return; the ensemble standard deviation of the selected
   side is an epistemic-uncertainty proxy.
2. Uncertainty-aware abstention: a candidate trades only when the selected
   side's ensemble dispersion is at or below a dispersion ceiling chosen
   inside the density budget on the inner tail.
3. Calibrated win-probability floor: an isotonic map from ensemble-mean
   predicted edge to realized P(net > 0) fitted on the inner tail only; a
   candidate trades only above the calibrated probability floor.

The outer validation fold and any future data never select the net-return
threshold, the dispersion ceiling or the probability floor. This module is
research only: it can never grant paper, DEMO or LIVE execution authority,
persist promotable weights, or modify admission, risk or accounting controls.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from sklearn.isotonic import IsotonicRegression
from xgboost import XGBRegressor

from app.domain.models.multitimeframe_features import MULTITIMEFRAME_FEATURE_COLUMNS
from app.domain.training.model_qualification import ACTIONABLE_TARGET_COLUMN, _summarize_predictions
from app.domain.training.train_multitimeframe import (
    EVENT_ACTIONABLE_TARGET_COLUMN,
    EVENT_BARRIER_RETURN_COLUMN,
    EVENT_DIRECTION_TARGET_COLUMN,
    EVENT_LONG_NET_RETURN_COLUMN,
    EVENT_SHORT_NET_RETURN_COLUMN,
    EVENT_STEP_COLUMN,
    LONG_NET_RETURN_COLUMN,
    QUALIFICATION_REGIME_COLUMNS,
    SHORT_NET_RETURN_COLUMN,
    TARGET_COLUMN,
    _split_internal_early_stopping_tail,
    _xgboost_n_jobs,
    load_and_prepare_corpora,
)
from app.domain.training.validation import iter_purged_walk_forward_time_splits

EXPERIMENT = "v40_ensemble_uncertainty_5m_expected_net_ranker"
HORIZON_BARS = 5
SUMMARY_CONFIDENCE_THRESHOLD = 0.60
MIN_CALIBRATION_DENSITY = 0.05
MIN_CALIBRATION_ROWS = 200
MIN_SIDE_FRACTION = 0.05
CALIBRATION_MIN_PF = 1.10
CALIBRATION_MIN_MEAN_BPS = 0.0

MAX_CALIBRATION_DENSITY = 0.25

# Ensemble configuration. Member count is tied to the seed tuple length so
# the report always states exactly which committee was fitted.
ENSEMBLE_SEEDS: tuple[int, ...] = (11, 23, 37, 51, 67)
ENSEMBLE_COLSAMPLE_BYTREE = 0.70

# Grids searched ONLY on the inner early-stop tail. The dispersion grid spans
# the practical member-disagreement scale so economics — not an arbitrary
# constant — decides how much committee uncertainty the strategy tolerates.
THRESHOLD_QUANTILES = tuple(np.linspace(0.0, 0.90, 37))
DISPERSION_CEILING_GRID_BPS = (0.10, 0.20, 0.35, 0.50, 0.75, 1.00, 1.50, 2.50, 4.00, 8.00)
PROBABILITY_FLOOR_GRID = (0.50, 0.55, 0.60, 0.65)

# Tree hyperparameters (module-level so CI tests can shrink them).
N_TREES = 900
EARLY_STOPPING_ROUNDS = 70

GATE = {
    "min_sharpe_ratio": 1.0,
    "min_profit_factor": 1.15,
    "max_drawdown": 0.12,
    "min_positive_fold_fraction": 0.60,
    "min_trade_evidence": 250,
    "min_trade_density": 0.05,
    "max_trade_density": 0.25,
    "max_median_minutes_between_entries": 5.0,
    "min_ensemble_agreement": 0.60,
}


def _regressor(seed: int) -> XGBRegressor:
    return XGBRegressor(
        objective="reg:squarederror",
        eval_metric="rmse",
        n_estimators=N_TREES,
        learning_rate=0.02,
        max_depth=5,
        min_child_weight=5.0,
        subsample=0.85,
        colsample_bytree=ENSEMBLE_COLSAMPLE_BYTREE,
        reg_alpha=0.10,
        reg_lambda=1.75,
        random_state=seed,
        n_jobs=_xgboost_n_jobs(),
        tree_method="hist",
        early_stopping_rounds=EARLY_STOPPING_ROUNDS,
    )


def _raw_pf(values_bps: np.ndarray) -> float | None:
    gains = float(values_bps[values_bps > 0].sum())
    losses = float(-values_bps[values_bps < 0].sum())
    if losses <= 0:
        return None if gains <= 0 else float("inf")
    return gains / losses


def _fit_ensemble(
    fit: pd.DataFrame,
    early: pd.DataFrame,
) -> dict[str, list[XGBRegressor]]:
    """Fit one bagged committee per side on the inner fit window only."""
    features = list(MULTITIMEFRAME_FEATURE_COLUMNS)
    models: dict[str, list[XGBRegressor]] = {}
    for side, column in (("long", LONG_NET_RETURN_COLUMN), ("short", SHORT_NET_RETURN_COLUMN)):
        y_fit = pd.to_numeric(fit[column], errors="raise").to_numpy(float) * 10_000.0
        y_early = pd.to_numeric(early[column], errors="raise").to_numpy(float) * 10_000.0
        members: list[XGBRegressor] = []
        for seed in ENSEMBLE_SEEDS:
            model = _regressor(seed)
            model.fit(
                fit[features],
                y_fit,
                eval_set=[(early[features], y_early)],
                verbose=False,
            )
            members.append(model)
        models[side] = members
    return models


def _ensemble_side_stats(
    source: pd.DataFrame,
    members: list[XGBRegressor],
) -> tuple[np.ndarray, np.ndarray]:
    """Return (ensemble mean, ensemble std) of predicted side net return in bps."""
    features = list(MULTITIMEFRAME_FEATURE_COLUMNS)
    predictions = np.vstack(
        [member.predict(source[features]).astype(float) for member in members]
    )
    return predictions.mean(axis=0), predictions.std(axis=0, ddof=0)


def _ensemble_agreement(
    long_pred_members: np.ndarray,
    short_pred_members: np.ndarray,
    pred_long: np.ndarray,
) -> np.ndarray:
    """Fraction of committee members agreeing with the ensemble side choice."""
    member_long = long_pred_members >= short_pred_members
    votes = np.where(pred_long, member_long, ~member_long)
    return votes.mean(axis=0)


def _fit_isotonic(
    predicted_edge_bps: np.ndarray,
    realized_selected_bps: np.ndarray,
) -> IsotonicRegression:
    """Map predicted edge to realized P(net > 0); fitted on inner tail only."""
    calibrator = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
    calibrator.fit(predicted_edge_bps, (realized_selected_bps > 0).astype(float))
    return calibrator


def select_uncertain_threshold(
    *,
    pred_long: np.ndarray,
    mean_best_bps: np.ndarray,
    dispersion_bps: np.ndarray,
    calibrated_probability: np.ndarray,
    realized_selected_bps: np.ndarray,
) -> dict[str, Any]:
    """Select (threshold, dispersion ceiling, probability floor) on inner rows only.

    Pure function over inner-tail arrays: no outer validation or future data
    may reach it. Candidates must respect the density budget, the economic
    minimums and the two-sided fraction floor; the strongest candidate by
    (profit factor, mean realized bps, density) wins.
    """
    total = int(len(pred_long))
    if total == 0:
        raise ValueError("v40 inner calibration received no rows")

    quantiles = np.asarray(THRESHOLD_QUANTILES, dtype=float)
    thresholds = sorted(set(float(np.quantile(mean_best_bps, q)) for q in quantiles))
    rows: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    for threshold in thresholds:
        for ceiling in DISPERSION_CEILING_GRID_BPS:
            for floor in PROBABILITY_FLOOR_GRID:
                mask = (
                    (mean_best_bps >= threshold)
                    & (dispersion_bps <= ceiling)
                    & (calibrated_probability >= floor)
                )
                count = int(mask.sum())
                if count == 0:
                    continue
                selected = realized_selected_bps[mask]
                sides = pred_long[mask]
                density = count / total
                long_fraction = float(sides.mean()) if count else 0.0
                short_fraction = 1.0 - long_fraction
                pf = _raw_pf(selected)
                row = {
                    "threshold_bps": threshold,
                    "dispersion_ceiling_bps": ceiling,
                    "probability_floor": floor,
                    "rows": count,
                    "density": density,
                    "mean_realized_bps": float(selected.mean()),
                    "median_realized_bps": float(np.median(selected)),
                    "win_rate": float((selected > 0).mean()),
                    "profit_factor": pf,
                    "long_fraction": long_fraction,
                    "short_fraction": short_fraction,
                }
                rows.append(row)
                if (
                    count >= MIN_CALIBRATION_ROWS
                    and density >= MIN_CALIBRATION_DENSITY
                    and density <= MAX_CALIBRATION_DENSITY
                    and float(selected.mean()) > CALIBRATION_MIN_MEAN_BPS
                    and pf is not None
                    and np.isfinite(pf)
                    and pf >= CALIBRATION_MIN_PF
                    and long_fraction >= MIN_SIDE_FRACTION
                    and short_fraction >= MIN_SIDE_FRACTION
                ):
                    eligible.append(row)

    if not eligible:
        # Fail-soft mirror of v39: keep the run alive with a density- and
        # two-sided-eligible candidate WITHOUT the economic minimums, and mark
        # calibration as not passed so the research gate can reject the fold.
        fallback = [
            r for r in rows
            if r["rows"] >= MIN_CALIBRATION_ROWS
            and r["density"] >= MIN_CALIBRATION_DENSITY
            and r["density"] <= MAX_CALIBRATION_DENSITY
            and r["long_fraction"] >= MIN_SIDE_FRACTION
            and r["short_fraction"] >= MIN_SIDE_FRACTION
            and r["profit_factor"] is not None
            and np.isfinite(r["profit_factor"])
        ]
        if not fallback:
            raise ValueError("v40 inner calibration has no density-eligible two-sided candidate")
        chosen = max(fallback, key=lambda x: (x["profit_factor"], x["mean_realized_bps"]))
        calibration_passed = False
    else:
        chosen = max(
            eligible,
            key=lambda x: (x["profit_factor"], x["mean_realized_bps"], x["density"]),
        )
        calibration_passed = True

    return {
        "chosen": chosen,
        "calibration_passed": calibration_passed,
        "candidate_count": len(rows),
        "eligible_candidate_count": len(eligible),
        "top_candidates_by_pf": sorted(
            [r for r in rows if r["profit_factor"] is not None and np.isfinite(r["profit_factor"])],
            key=lambda x: x["profit_factor"],
            reverse=True,
        )[:10],
    }


def _fit(training: pd.DataFrame):
    fit, early = _split_internal_early_stopping_tail(training, horizon_bars=HORIZON_BARS)
    models = _fit_ensemble(fit, early)

    long_mean, long_std = _ensemble_side_stats(early, models["long"])
    short_mean, short_std = _ensemble_side_stats(early, models["short"])
    pred_long = long_mean >= short_mean
    mean_best = np.maximum(long_mean, short_mean)
    dispersion = np.where(pred_long, long_std, short_std)

    realized_long = pd.to_numeric(early[LONG_NET_RETURN_COLUMN], errors="raise").to_numpy(float) * 10_000.0
    realized_short = pd.to_numeric(early[SHORT_NET_RETURN_COLUMN], errors="raise").to_numpy(float) * 10_000.0
    realized_selected = np.where(pred_long, realized_long, realized_short)

    calibrator = _fit_isotonic(mean_best, realized_selected)
    calibrated_probability = calibrator.predict(mean_best)

    selection = select_uncertain_threshold(
        pred_long=pred_long,
        mean_best_bps=mean_best,
        dispersion_bps=dispersion,
        calibrated_probability=calibrated_probability,
        realized_selected_bps=realized_selected,
    )
    chosen = selection["chosen"]
    calibration = {
        "fit_rows": int(len(fit)),
        "early_rows": int(len(early)),
        "ensemble_size": len(ENSEMBLE_SEEDS),
        "ensemble_seeds": list(ENSEMBLE_SEEDS),
        "calibration_passed": selection["calibration_passed"],
        "chosen": chosen,
        "candidate_count": selection["candidate_count"],
        "eligible_candidate_count": selection["eligible_candidate_count"],
        "top_candidates_by_pf": selection["top_candidates_by_pf"],
    }
    return models, calibrator, chosen, calibration


def _sigmoid_vector(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(x, -30, 30)))


def _predict(
    source: pd.DataFrame,
    models: dict[str, list[XGBRegressor]],
    calibrator: IsotonicRegression,
    chosen: dict[str, Any],
    fold: int,
) -> pd.DataFrame:
    features = list(MULTITIMEFRAME_FEATURE_COLUMNS)
    long_member_preds = np.vstack(
        [m.predict(source[features]).astype(float) for m in models["long"]]
    )
    short_member_preds = np.vstack(
        [m.predict(source[features]).astype(float) for m in models["short"]]
    )
    long_pred = long_member_preds.mean(axis=0)
    short_pred = short_member_preds.mean(axis=0)
    long_std = long_member_preds.std(axis=0, ddof=0)
    short_std = short_member_preds.std(axis=0, ddof=0)

    pred_long = long_pred >= short_pred
    predicted_best = np.maximum(long_pred, short_pred)
    predicted_margin = np.abs(long_pred - short_pred)
    dispersion = np.where(pred_long, long_std, short_std)
    agreement = _ensemble_agreement(long_member_preds, short_member_preds, pred_long)
    calibrated_probability = calibrator.predict(predicted_best)

    threshold_bps = float(chosen["threshold_bps"])
    dispersion_ceiling = float(chosen["dispersion_ceiling_bps"])
    probability_floor = float(chosen["probability_floor"])

    active = (
        (predicted_best >= threshold_bps)
        & (dispersion <= dispersion_ceiling)
        & (calibrated_probability >= probability_floor)
        & (agreement >= GATE["min_ensemble_agreement"])
    )

    exact_long = pd.to_numeric(source[LONG_NET_RETURN_COLUMN], errors="raise").to_numpy(float)
    exact_short = pd.to_numeric(source[SHORT_NET_RETURN_COLUMN], errors="raise").to_numpy(float)
    true_long = exact_long > exact_short
    dense_actionable = (np.maximum(exact_long, exact_short) >= 0.5 / 10_000.0)

    direction_p = _sigmoid_vector((long_pred - short_pred) / 0.75)
    confidence = np.minimum(
        np.maximum(direction_p, 1.0 - direction_p),
        calibrated_probability,
    )

    cols = [
        "decision_time", "instrument",
        EVENT_DIRECTION_TARGET_COLUMN, EVENT_ACTIONABLE_TARGET_COLUMN,
        EVENT_LONG_NET_RETURN_COLUMN, EVENT_SHORT_NET_RETURN_COLUMN,
        EVENT_STEP_COLUMN, EVENT_BARRIER_RETURN_COLUMN, "m1_spread_bps",
    ]
    cols += [c for c in QUALIFICATION_REGIME_COLUMNS if c in source.columns]
    out = source[cols].copy()
    out[TARGET_COLUMN] = true_long.astype(int)
    out[ACTIONABLE_TARGET_COLUMN] = dense_actionable.astype(int)
    out[LONG_NET_RETURN_COLUMN] = exact_long
    out[SHORT_NET_RETURN_COLUMN] = exact_short
    out["raw_positive_probability"] = direction_p
    out["positive_probability"] = direction_p
    out["predicted_long"] = pred_long
    out["direction_confidence"] = np.maximum(direction_p, 1.0 - direction_p)
    out["opportunity_probability"] = calibrated_probability
    out["predicted_opportunity"] = active
    out["confidence"] = confidence
    out["active_trade"] = active
    out["selected_net_return"] = np.where(pred_long, exact_long, exact_short)
    out["predicted_long_net_bps"] = long_pred
    out["predicted_short_net_bps"] = short_pred
    out["predicted_best_net_bps"] = predicted_best
    out["predicted_side_margin_bps"] = predicted_margin
    out["selected_dispersion_bps"] = dispersion
    out["ensemble_agreement"] = agreement
    out["calibrated_win_probability"] = calibrated_probability
    out["selected_threshold_bps"] = threshold_bps
    out["selected_dispersion_ceiling_bps"] = dispersion_ceiling
    out["selected_probability_floor"] = probability_floor
    out["fold"] = fold
    out["experiment"] = EXPERIMENT
    out["model_variant"] = EXPERIMENT
    out["calibration_method"] = "inner_early_stop_ensemble_uncertainty_isotonic_calibration"
    out["decision_threshold"] = 0.5
    out["confidence_floor"] = SUMMARY_CONFIDENCE_THRESHOLD
    out["confidence_policy"] = (
        "ensemble_mean_best_5m_net_gte_threshold_and_dispersion_le_ceiling_"
        "and_calibrated_probability_gte_floor_and_agreement_gte_min"
    )
    out["actionable_label_policy"] = "exact_5m_best_side_net_return_gte_0p5bps"
    out["event_label_policy"] = out["actionable_label_policy"]
    return out


def _density(pred: pd.DataFrame) -> dict[str, Any]:
    active = pred.loc[pred["active_trade"].astype(bool)].sort_values("decision_time")
    long_count = int(active["predicted_long"].astype(bool).sum())
    short_count = int(len(active) - long_count)
    interval = None
    mean_interval = None
    if len(active) > 1:
        delta = pd.to_datetime(active["decision_time"], utc=True).diff().dropna().dt.total_seconds() / 60
        interval = float(delta.median())
        mean_interval = float(delta.mean())
    mean_agreement = (
        float(active["ensemble_agreement"].astype(float).mean()) if len(active) else None
    )
    return {
        "rows": int(len(pred)),
        "trades": int(len(active)),
        "trade_density": float(len(active) / len(pred)) if len(pred) else 0.0,
        "long_trades": long_count,
        "short_trades": short_count,
        "median_calendar_minutes_between_entries": interval,
        "mean_calendar_minutes_between_entries": mean_interval,
        "mean_active_ensemble_agreement": mean_agreement,
    }


def run(dataset: Path, cutoff: str, output: Path) -> dict[str, Any]:
    pooled, hashes = load_and_prepare_corpora(
        {"USDJPY": dataset},
        horizon_bars=HORIZON_BARS,
        decision_time_before=cutoff,
        min_net_return_bps=0.0,
        commission_bps=0.0,
        slippage_bps=0.0,
    )
    periods = int(pooled["decision_time"].nunique())
    min_train = max(250, int(periods * 0.60))
    validation = max(100, int(periods * 0.07))
    splits = list(iter_purged_walk_forward_time_splits(
        pooled,
        time_column="decision_time",
        min_train_periods=min_train,
        validation_periods=validation,
        purge_periods=HORIZON_BARS,
        embargo_periods=HORIZON_BARS,
        max_splits=3,
    ))

    output.parent.mkdir(parents=True, exist_ok=True)
    cp_dir = output.parent / "checkpoints"
    cp_dir.mkdir(parents=True, exist_ok=True)
    folds = []
    all_pred = []
    for fold, (train, valid) in enumerate(splits, 1):
        models, calibrator, chosen, calibration = _fit(train)
        pred = _predict(valid, models, calibrator, chosen, fold)
        cp = cp_dir / f"fold-{fold:02d}-v40.csv"
        pred.to_csv(cp, index=False)
        summary = _summarize_predictions(
            pred,
            horizon_bars=HORIZON_BARS,
            confidence_threshold=SUMMARY_CONFIDENCE_THRESHOLD,
        )
        folds.append({
            "fold": fold,
            "threshold_bps": chosen["threshold_bps"],
            "dispersion_ceiling_bps": chosen["dispersion_ceiling_bps"],
            "probability_floor": chosen["probability_floor"],
            "calibration": calibration,
            "density": _density(pred),
            "trading": summary["trading"],
            "classification": summary["classification"],
            "checkpoint": str(cp),
        })
        all_pred.append(pred)

    combined = pd.concat(all_pred, ignore_index=True)
    overall = _summarize_predictions(
        combined,
        horizon_bars=HORIZON_BARS,
        confidence_threshold=SUMMARY_CONFIDENCE_THRESHOLD,
    )
    density = _density(combined)
    trading = overall["trading"]
    positive_fold_fraction = sum(float(f["trading"]["total_return"]) > 0 for f in folds) / len(folds)
    calibration_fraction = sum(bool(f["calibration"]["calibration_passed"]) for f in folds) / len(folds)
    mean_agreement = density["mean_active_ensemble_agreement"]
    checks = {
        "inner_calibration_stability": calibration_fraction >= 2 / 3,
        "sharpe_ratio": trading["sharpe_ratio"] is not None and float(trading["sharpe_ratio"]) >= GATE["min_sharpe_ratio"],
        "profit_factor": trading["profit_factor"] is not None and float(trading["profit_factor"]) >= GATE["min_profit_factor"],
        "max_drawdown": float(trading["max_drawdown"]) <= GATE["max_drawdown"],
        "positive_fold_fraction": positive_fold_fraction >= GATE["min_positive_fold_fraction"],
        "minimum_trade_evidence": int(trading["trade_or_period_count"]) >= GATE["min_trade_evidence"],
        "trade_density_min": density["trade_density"] >= GATE["min_trade_density"],
        "trade_density_max": density["trade_density"] <= GATE["max_trade_density"],
        "median_entry_interval": density["median_calendar_minutes_between_entries"] is not None and float(density["median_calendar_minutes_between_entries"]) <= GATE["max_median_minutes_between_entries"],
        "two_sided_execution": density["long_trades"] > 0 and density["short_trades"] > 0,
        "ensemble_agreement": mean_agreement is not None and float(mean_agreement) >= GATE["min_ensemble_agreement"],
    }
    report = {
        "experiment": EXPERIMENT,
        "research_only": True,
        "approved_for_paper": False,
        "approved_for_live": False,
        "dataset_sha256": hashes,
        "qualification_decision_time_before": cutoff,
        "horizon_bars": HORIZON_BARS,
        "policy": {
            "outer_validation_used_for_parameter_selection": False,
            "parameter_source": "inner_early_stop_only",
            "parameters": ("threshold_bps", "dispersion_ceiling_bps", "probability_floor"),
            "ensemble": {
                "members_per_side": len(ENSEMBLE_SEEDS),
                "seeds": list(ENSEMBLE_SEEDS),
                "colsample_bytree": ENSEMBLE_COLSAMPLE_BYTREE,
            },
            "uncertainty_policy": "selected_side_ensemble_std_bps_le_ceiling",
            "calibration_policy": "inner_tail_isotonic_win_probability_floor",
            "density_budget": {
                "min": MIN_CALIBRATION_DENSITY,
                "max": MAX_CALIBRATION_DENSITY,
            },
            "overlapping_entries_allowed_in_research": True,
        },
        "folds": folds,
        "overall": overall,
        "density": density,
        "positive_fold_fraction": positive_fold_fraction,
        "calibration_pass_fraction": calibration_fraction,
        "research_gate": {"thresholds": GATE, "checks": checks, "research_gate_passed": all(checks.values())},
    }
    output.write_text(json.dumps(report, indent=2, default=str))
    print(json.dumps({
        "output": str(output),
        "trading": trading,
        "density": density,
        "positive_fold_fraction": positive_fold_fraction,
        "calibration_pass_fraction": calibration_fraction,
        "folds": [{
            "fold": f["fold"],
            "threshold_bps": f["threshold_bps"],
            "dispersion_ceiling_bps": f["dispersion_ceiling_bps"],
            "probability_floor": f["probability_floor"],
            "density": f["density"],
            "trading": f["trading"],
        } for f in folds],
        "research_gate": report["research_gate"],
    }, indent=2, default=str))
    return report


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dataset", required=True)
    parser.add_argument("--cutoff", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    run(Path(args.dataset), args.cutoff, Path(args.output))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
