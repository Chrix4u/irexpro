"""USDJPY v41 side-calibrated non-negative-edge expected-net ranker.

Research-only 5-minute architecture. Evolves the v40 ensemble
uncertainty-aware ranker with three economics-first upgrades, every one of
them still selected strictly on the inner early-stop tail of the training
window:

1. Non-negative edge floor: a side may only trade when the committee's
   friction-aware expected net return for that side is at or above zero
   basis points. The v40 threshold grid included negative quantiles, which
   allowed a fold to enter trades the committee itself believed were
   net-losing after frictions; v41 removes that possibility structurally.
2. Side-specific gate economics: LONG and SHORT sleeves select their own
   (threshold, dispersion ceiling, probability floor) with their own
   economic minimums, then a joint pair selection maximizes pooled profit
   factor inside the combined density budget and the two-sided floor. The
   short sleeve is no longer forced through a long-calibrated global gate.
3. Per-side isotonic calibration: the win-probability map for each side is
   fitted on that side's inner-tail rows only (pooled fallback when a side
   is too sparse in the inner tail, recorded in the report).

The outer validation fold and any future data never select thresholds,
dispersion ceilings or probability floors. This module is research only:
it can never grant paper, DEMO or LIVE execution authority, persist
promotable weights, or modify admission, risk or accounting controls.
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

EXPERIMENT = "v41_side_calibrated_5m_expected_net_ranker"
HORIZON_BARS = 5
SUMMARY_CONFIDENCE_THRESHOLD = 0.60
MIN_CALIBRATION_DENSITY = 0.05
MAX_CALIBRATION_DENSITY = 0.25
MIN_CALIBRATION_ROWS = 200
MIN_CALIBRATION_ROWS_PER_SIDE = 100
MIN_SIDE_FRACTION = 0.05
CALIBRATION_MIN_PF = 1.10
CALIBRATION_MIN_MEAN_BPS = 0.0

# Ensemble configuration, unchanged from v40 (a proven committee design).
ENSEMBLE_SEEDS: tuple[int, ...] = (11, 23, 37, 51, 67)
ENSEMBLE_COLSAMPLE_BYTREE = 0.70

# Grids searched ONLY on the inner early-stop tail. Threshold candidates are
# the non-negative quantiles of the side's own predicted edge plus exactly
# zero, so a side can never require the committee to believe in a negative
# expected net return.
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


def _side_threshold_grid(side_edge_bps: np.ndarray) -> list[float]:
    """Non-negative quantile grid of the side's own predicted edge."""
    if side_edge_bps.size == 0:
        return []
    quantiles = np.asarray(THRESHOLD_QUANTILES, dtype=float)
    candidates = {0.0}
    for q in quantiles:
        value = float(np.quantile(side_edge_bps, q))
        if value > 0.0:
            candidates.add(value)
    return sorted(candidates)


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
    predictions = np.vstack([member.predict(source[features]).astype(float) for member in members])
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
    """Map predicted edge to realized P(net > 0); fitted on inner rows only."""
    calibrator = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
    calibrator.fit(predicted_edge_bps, (realized_selected_bps > 0).astype(float))
    return calibrator


def _fit_side_calibrators(
    pred_long: np.ndarray,
    long_edge_bps: np.ndarray,
    short_edge_bps: np.ndarray,
    realized_long_bps: np.ndarray,
    realized_short_bps: np.ndarray,
) -> tuple[dict[str, IsotonicRegression], dict[str, str]]:
    """Per-side isotonic win-probability maps fitted on inner rows only.

    A side with fewer than MIN_CALIBRATION_ROWS_PER_SIDE selected inner rows
    falls back to the pooled calibrator; the fallback is recorded so the
    report states exactly which committee fitted each floor.
    """

    realized_selected = np.where(pred_long, realized_long_bps, realized_short_bps)
    pooled = _fit_isotonic(
        np.where(pred_long, long_edge_bps, short_edge_bps),
        realized_selected,
    )

    calibrators: dict[str, IsotonicRegression] = {}
    provenance: dict[str, str] = {}
    for side, edge, realized in (
        ("long", long_edge_bps[pred_long], realized_long_bps[pred_long]),
        ("short", short_edge_bps[~pred_long], realized_short_bps[~pred_long]),
    ):
        if int(edge.shape[0]) >= MIN_CALIBRATION_ROWS_PER_SIDE:
            calibrators[side] = _fit_isotonic(edge, realized)
            provenance[side] = "inner_tail_side_isotonic"
        else:
            calibrators[side] = pooled
            provenance[side] = "inner_tail_pooled_fallback"
    return calibrators, provenance


def _side_candidates(
    *,
    side_mask: np.ndarray,
    side_edge_bps: np.ndarray,
    dispersion_bps: np.ndarray,
    calibrated_probability: np.ndarray,
    realized_side_bps: np.ndarray,
    total_rows: int,
) -> list[dict[str, Any]]:
    """Enumerate one side's gate candidates on inner rows of that side only."""
    edge = side_edge_bps[side_mask]
    disp = dispersion_bps[side_mask]
    prob = calibrated_probability[side_mask]
    realized = realized_side_bps[side_mask]
    rows: list[dict[str, Any]] = []
    if edge.size == 0:
        return rows
    for threshold in _side_threshold_grid(edge):
        for ceiling in DISPERSION_CEILING_GRID_BPS:
            for floor in PROBABILITY_FLOOR_GRID:
                mask = (edge >= threshold) & (disp <= ceiling) & (prob >= floor)
                count = int(mask.sum())
                if count == 0:
                    continue
                selected = realized[mask]
                pf = _raw_pf(selected)
                rows.append(
                    {
                        "threshold_bps": threshold,
                        "dispersion_ceiling_bps": ceiling,
                        "probability_floor": floor,
                        "rows": count,
                        "density": count / total_rows,
                        "gains_bps": float(selected[selected > 0].sum()),
                        "losses_bps": float(-selected[selected < 0].sum()),
                        "mean_realized_bps": float(selected.mean()),
                        "win_rate": float((selected > 0).mean()),
                        "profit_factor": pf,
                    }
                )
    return rows


def select_side_calibrated_gates(
    *,
    pred_long: np.ndarray,
    long_edge_bps: np.ndarray,
    short_edge_bps: np.ndarray,
    long_dispersion_bps: np.ndarray,
    short_dispersion_bps: np.ndarray,
    long_probability: np.ndarray,
    short_probability: np.ndarray,
    realized_long_bps: np.ndarray,
    realized_short_bps: np.ndarray,
) -> dict[str, Any]:
    """Jointly select per-side gates on inner rows only.

    Pure function over inner-tail arrays: no outer validation or future data
    may reach it. Each side must clear its own economic minimums; the chosen
    pair must respect the combined density budget and the two-sided fraction
    floor. The strongest pair by pooled (profit factor, mean realized bps,
    density) wins.
    """
    total = int(len(pred_long))
    if total == 0:
        raise ValueError("v41 inner calibration received no rows")

    long_rows = _side_candidates(
        side_mask=pred_long,
        side_edge_bps=long_edge_bps,
        dispersion_bps=long_dispersion_bps,
        calibrated_probability=long_probability,
        realized_side_bps=realized_long_bps,
        total_rows=total,
    )
    short_rows = _side_candidates(
        side_mask=~pred_long,
        side_edge_bps=short_edge_bps,
        dispersion_bps=short_dispersion_bps,
        calibrated_probability=short_probability,
        realized_side_bps=realized_short_bps,
        total_rows=total,
    )

    def _economic(row: dict[str, Any]) -> bool:
        pf = row["profit_factor"]
        return (
            row["rows"] >= MIN_CALIBRATION_ROWS_PER_SIDE
            and row["mean_realized_bps"] > CALIBRATION_MIN_MEAN_BPS
            and pf is not None
            and np.isfinite(pf)
            and pf >= CALIBRATION_MIN_PF
        )

    chosen_pair = None
    calibration_passed = False
    for economic in (True, False):

        def _keep(row: dict[str, Any]) -> bool:
            if row["density"] > MAX_CALIBRATION_DENSITY:
                return False
            return _economic(row) if economic else True

        long_kept = [row for row in long_rows if _keep(row)]
        short_kept = [row for row in short_rows if _keep(row)]
        if not long_kept or not short_kept:
            continue

        # Vectorized pair evaluation. Long and short candidate row sets are
        # disjoint (a row's committee side is either long or short), so
        # pooled statistics are simple sums over the broadcasted grids.
        gains_l = np.array([r["gains_bps"] for r in long_kept], dtype=float)
        losses_l = np.array([r["losses_bps"] for r in long_kept], dtype=float)
        count_l = np.array([r["rows"] for r in long_kept], dtype=float)
        sum_l = np.array([r["mean_realized_bps"] * r["rows"] for r in long_kept], dtype=float)
        gains_s = np.array([r["gains_bps"] for r in short_kept], dtype=float)
        losses_s = np.array([r["losses_bps"] for r in short_kept], dtype=float)
        count_s = np.array([r["rows"] for r in short_kept], dtype=float)
        sum_s = np.array([r["mean_realized_bps"] * r["rows"] for r in short_kept], dtype=float)

        gains = gains_l[:, None] + gains_s[None, :]
        losses = losses_l[:, None] + losses_s[None, :]
        count = count_l[:, None] + count_s[None, :]
        density = count / total
        pooled_sum = sum_l[:, None] + sum_s[None, :]
        with np.errstate(divide="ignore", invalid="ignore"):
            pooled_pf = np.where(losses > 0, gains / np.where(losses > 0, losses, 1.0), np.inf)
        pooled_mean = pooled_sum / count
        long_fraction = count_l[:, None] / count
        short_fraction = count_s[None, :] / count

        valid = (
            (density >= MIN_CALIBRATION_DENSITY)
            & (density <= MAX_CALIBRATION_DENSITY)
            & (count >= MIN_CALIBRATION_ROWS)
            & (long_fraction >= MIN_SIDE_FRACTION)
            & (short_fraction >= MIN_SIDE_FRACTION)
            & np.isfinite(pooled_pf)
        )
        if not valid.any():
            continue
        # Lexicographic maximum of (profit factor, mean realized bps, density)
        # exactly like v40's tuple comparison: lexsort with the last key
        # primary over the flattened pair grid, then the last valid position.
        order = np.lexsort((density.ravel(), pooled_mean.ravel(), pooled_pf.ravel()))
        positions = np.flatnonzero(valid.ravel()[order])
        if positions.size == 0:
            continue
        li, si = np.unravel_index(int(order[positions[-1]]), pooled_pf.shape)
        chosen_pair = (
            long_kept[int(li)],
            short_kept[int(si)],
            {
                "rows": int(count[li, si]),
                "density": float(density[li, si]),
                "mean_realized_bps": float(pooled_mean[li, si]),
                "profit_factor": float(pooled_pf[li, si]),
                "long_fraction": float(long_fraction[li, si]),
                "short_fraction": float(short_fraction[li, si]),
            },
        )
        calibration_passed = economic
        break

    if chosen_pair is None:
        raise ValueError("v41 inner calibration has no density-eligible two-sided candidate")

    long_chosen, short_chosen, pooled = chosen_pair
    return {
        "chosen": {
            "long": {
                k: long_chosen[k]
                for k in (
                    "threshold_bps",
                    "dispersion_ceiling_bps",
                    "probability_floor",
                    "rows",
                    "density",
                    "mean_realized_bps",
                    "win_rate",
                    "profit_factor",
                )
            },
            "short": {
                k: short_chosen[k]
                for k in (
                    "threshold_bps",
                    "dispersion_ceiling_bps",
                    "probability_floor",
                    "rows",
                    "density",
                    "mean_realized_bps",
                    "win_rate",
                    "profit_factor",
                )
            },
            "pooled": pooled,
        },
        "calibration_passed": calibration_passed,
        "long_candidate_count": len(long_rows),
        "short_candidate_count": len(short_rows),
        "top_candidates_by_pf": sorted(
            [
                r
                for r in long_rows + short_rows
                if r["profit_factor"] is not None and np.isfinite(r["profit_factor"])
            ],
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

    realized_long = (
        pd.to_numeric(early[LONG_NET_RETURN_COLUMN], errors="raise").to_numpy(float) * 10_000.0
    )
    realized_short = (
        pd.to_numeric(early[SHORT_NET_RETURN_COLUMN], errors="raise").to_numpy(float) * 10_000.0
    )

    calibrators, provenance = _fit_side_calibrators(
        pred_long=pred_long,
        long_edge_bps=long_mean,
        short_edge_bps=short_mean,
        realized_long_bps=realized_long,
        realized_short_bps=realized_short,
    )

    selection = select_side_calibrated_gates(
        pred_long=pred_long,
        long_edge_bps=long_mean,
        short_edge_bps=short_mean,
        long_dispersion_bps=long_std,
        short_dispersion_bps=short_std,
        long_probability=calibrators["long"].predict(long_mean),
        short_probability=calibrators["short"].predict(short_mean),
        realized_long_bps=realized_long,
        realized_short_bps=realized_short,
    )
    chosen = selection["chosen"]
    calibration = {
        "fit_rows": int(len(fit)),
        "early_rows": int(len(early)),
        "ensemble_size": len(ENSEMBLE_SEEDS),
        "ensemble_seeds": list(ENSEMBLE_SEEDS),
        "calibration_passed": selection["calibration_passed"],
        "calibrator_provenance": provenance,
        "chosen": chosen,
        "long_candidate_count": selection["long_candidate_count"],
        "short_candidate_count": selection["short_candidate_count"],
        "top_candidates_by_pf": selection["top_candidates_by_pf"],
    }
    return models, calibrators, chosen, calibration


def _sigmoid_vector(x: np.ndarray) -> np.ndarray:
    return 1.0 / (1.0 + np.exp(-np.clip(x, -30, 30)))


def _predict(
    source: pd.DataFrame,
    models: dict[str, list[XGBRegressor]],
    calibrators: dict[str, IsotonicRegression],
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
    calibrated_probability = np.where(
        pred_long,
        calibrators["long"].predict(long_pred),
        calibrators["short"].predict(short_pred),
    )

    long_gate = chosen["long"]
    short_gate = chosen["short"]
    long_active = (
        pred_long
        & (long_pred >= float(long_gate["threshold_bps"]))
        & (long_std <= float(long_gate["dispersion_ceiling_bps"]))
        & (calibrators["long"].predict(long_pred) >= float(long_gate["probability_floor"]))
    )
    short_active = (
        (~pred_long)
        & (short_pred >= float(short_gate["threshold_bps"]))
        & (short_std <= float(short_gate["dispersion_ceiling_bps"]))
        & (calibrators["short"].predict(short_pred) >= float(short_gate["probability_floor"]))
    )
    active = (long_active | short_active) & (agreement >= GATE["min_ensemble_agreement"])

    exact_long = pd.to_numeric(source[LONG_NET_RETURN_COLUMN], errors="raise").to_numpy(float)
    exact_short = pd.to_numeric(source[SHORT_NET_RETURN_COLUMN], errors="raise").to_numpy(float)
    true_long = exact_long > exact_short
    dense_actionable = np.maximum(exact_long, exact_short) >= 0.5 / 10_000.0

    direction_p = _sigmoid_vector((long_pred - short_pred) / 0.75)
    confidence = np.minimum(
        np.maximum(direction_p, 1.0 - direction_p),
        calibrated_probability,
    )

    cols = [
        "decision_time",
        "instrument",
        EVENT_DIRECTION_TARGET_COLUMN,
        EVENT_ACTIONABLE_TARGET_COLUMN,
        EVENT_LONG_NET_RETURN_COLUMN,
        EVENT_SHORT_NET_RETURN_COLUMN,
        EVENT_STEP_COLUMN,
        EVENT_BARRIER_RETURN_COLUMN,
        "m1_spread_bps",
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
    out["side_threshold_bps"] = np.where(
        pred_long, long_gate["threshold_bps"], short_gate["threshold_bps"]
    )
    out["side_dispersion_ceiling_bps"] = np.where(
        pred_long, long_gate["dispersion_ceiling_bps"], short_gate["dispersion_ceiling_bps"]
    )
    out["side_probability_floor"] = np.where(
        pred_long, long_gate["probability_floor"], short_gate["probability_floor"]
    )
    out["fold"] = fold
    out["experiment"] = EXPERIMENT
    out["model_variant"] = EXPERIMENT
    out["calibration_method"] = "inner_early_stop_side_isotonic_calibration"
    out["decision_threshold"] = 0.5
    out["confidence_floor"] = SUMMARY_CONFIDENCE_THRESHOLD
    out["confidence_policy"] = (
        "side_ensemble_mean_5m_net_gte_side_threshold_and_side_dispersion_le_ceiling_"
        "and_side_calibrated_probability_gte_floor_and_agreement_gte_min"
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
        delta = (
            pd.to_datetime(active["decision_time"], utc=True).diff().dropna().dt.total_seconds()
            / 60
        )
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
    splits = list(
        iter_purged_walk_forward_time_splits(
            pooled,
            time_column="decision_time",
            min_train_periods=min_train,
            validation_periods=validation,
            purge_periods=HORIZON_BARS,
            embargo_periods=HORIZON_BARS,
            max_splits=3,
        )
    )

    output.parent.mkdir(parents=True, exist_ok=True)
    cp_dir = output.parent / "checkpoints"
    cp_dir.mkdir(parents=True, exist_ok=True)
    folds = []
    all_pred = []
    for fold, (train, valid) in enumerate(splits, 1):
        models, calibrators, chosen, calibration = _fit(train)
        pred = _predict(valid, models, calibrators, chosen, fold)
        cp = cp_dir / f"fold-{fold:02d}-v41.csv"
        pred.to_csv(cp, index=False)
        summary = _summarize_predictions(
            pred,
            horizon_bars=HORIZON_BARS,
            confidence_threshold=SUMMARY_CONFIDENCE_THRESHOLD,
        )
        folds.append(
            {
                "fold": fold,
                "side_parameters": {
                    "long": {
                        "threshold_bps": chosen["long"]["threshold_bps"],
                        "dispersion_ceiling_bps": chosen["long"]["dispersion_ceiling_bps"],
                        "probability_floor": chosen["long"]["probability_floor"],
                    },
                    "short": {
                        "threshold_bps": chosen["short"]["threshold_bps"],
                        "dispersion_ceiling_bps": chosen["short"]["dispersion_ceiling_bps"],
                        "probability_floor": chosen["short"]["probability_floor"],
                    },
                },
                "calibration": calibration,
                "density": _density(pred),
                "trading": summary["trading"],
                "classification": summary["classification"],
                "checkpoint": str(cp),
            }
        )
        all_pred.append(pred)

    combined = pd.concat(all_pred, ignore_index=True)
    overall = _summarize_predictions(
        combined,
        horizon_bars=HORIZON_BARS,
        confidence_threshold=SUMMARY_CONFIDENCE_THRESHOLD,
    )
    density = _density(combined)
    trading = overall["trading"]
    positive_fold_fraction = sum(float(f["trading"]["total_return"]) > 0 for f in folds) / len(
        folds
    )
    calibration_fraction = sum(bool(f["calibration"]["calibration_passed"]) for f in folds) / len(
        folds
    )
    mean_agreement = density["mean_active_ensemble_agreement"]
    checks = {
        "inner_calibration_stability": calibration_fraction >= 2 / 3,
        "sharpe_ratio": trading["sharpe_ratio"] is not None
        and float(trading["sharpe_ratio"]) >= GATE["min_sharpe_ratio"],
        "profit_factor": trading["profit_factor"] is not None
        and float(trading["profit_factor"]) >= GATE["min_profit_factor"],
        "max_drawdown": float(trading["max_drawdown"]) <= GATE["max_drawdown"],
        "positive_fold_fraction": positive_fold_fraction >= GATE["min_positive_fold_fraction"],
        "minimum_trade_evidence": int(trading["trade_or_period_count"])
        >= GATE["min_trade_evidence"],
        "trade_density_min": density["trade_density"] >= GATE["min_trade_density"],
        "trade_density_max": density["trade_density"] <= GATE["max_trade_density"],
        "median_entry_interval": density["median_calendar_minutes_between_entries"] is not None
        and float(density["median_calendar_minutes_between_entries"])
        <= GATE["max_median_minutes_between_entries"],
        "two_sided_execution": density["long_trades"] > 0 and density["short_trades"] > 0,
        "ensemble_agreement": mean_agreement is not None
        and float(mean_agreement) >= GATE["min_ensemble_agreement"],
        "non_negative_side_thresholds": all(
            float(f["side_parameters"][side]["threshold_bps"]) >= 0.0
            for f in folds
            for side in ("long", "short")
        ),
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
            "parameters": (
                "side_threshold_bps",
                "side_dispersion_ceiling_bps",
                "side_probability_floor",
            ),
            "ensemble": {
                "members_per_side": len(ENSEMBLE_SEEDS),
                "seeds": list(ENSEMBLE_SEEDS),
                "colsample_bytree": ENSEMBLE_COLSAMPLE_BYTREE,
            },
            "edge_floor_policy": "side_expected_net_bps_must_be_non_negative",
            "uncertainty_policy": "selected_side_ensemble_std_bps_le_side_ceiling",
            "calibration_policy": "inner_tail_side_isotonic_win_probability_floor",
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
        "research_gate": {
            "thresholds": GATE,
            "checks": checks,
            "research_gate_passed": all(checks.values()),
        },
    }
    output.write_text(json.dumps(report, indent=2, default=str))
    print(
        json.dumps(
            {
                "output": str(output),
                "trading": trading,
                "density": density,
                "positive_fold_fraction": positive_fold_fraction,
                "calibration_pass_fraction": calibration_fraction,
                "folds": [
                    {
                        "fold": f["fold"],
                        "side_parameters": f["side_parameters"],
                        "density": f["density"],
                        "trading": f["trading"],
                    }
                    for f in folds
                ],
                "research_gate": report["research_gate"],
            },
            indent=2,
            default=str,
        )
    )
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
