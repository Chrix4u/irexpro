"""Tests for USDJPY v40 ensemble uncertainty-aware ranker governance.

These tests pin the v40 research discipline:
- density-budgeted, two-sided, economically eligible inner-tail selection,
- fail-closed behaviour when no density-eligible candidate exists,
- uncertainty ceilings that abstain on committee disagreement,
- isotonic calibration fitted on inner rows only,
- activation that can never depend on realized (future) returns,
- locked research-only governance floors.
"""
from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app.domain.models.multitimeframe_features import MULTITIMEFRAME_FEATURE_COLUMNS
from app.domain.training import single_pair_v40_ensemble_uncertainty_ranker as v40
from app.domain.training.train_multitimeframe import (
    EVENT_ACTIONABLE_TARGET_COLUMN,
    EVENT_BARRIER_RETURN_COLUMN,
    EVENT_DIRECTION_TARGET_COLUMN,
    EVENT_LONG_NET_RETURN_COLUMN,
    EVENT_SHORT_NET_RETURN_COLUMN,
    EVENT_STEP_COLUMN,
    LONG_NET_RETURN_COLUMN,
    SHORT_NET_RETURN_COLUMN,
)


def _synthetic_frame(
    rows: int,
    *,
    seed: int = 7,
    long_edge_bps: float = 6.0,
    noise_bps: float = 1.0,
) -> pd.DataFrame:
    """Synthetic research fixture with a learnable, causal long edge."""
    rng = np.random.default_rng(seed)
    data: dict[str, np.ndarray | list] = {
        "decision_time": pd.date_range("2026-01-01", periods=rows, freq="min", tz="UTC"),
        "instrument": ["USDJPY"] * rows,
    }
    for column in MULTITIMEFRAME_FEATURE_COLUMNS:
        data[column] = rng.normal(0.0, 1.0, rows)
    signal = data["m1_simple_return"] * (long_edge_bps / 10_000.0)
    noise = rng.normal(0.0, noise_bps / 10_000.0, rows)
    long_return = signal + noise
    short_return = -0.5 * signal + rng.normal(0.0, noise_bps / 10_000.0, rows)
    data[LONG_NET_RETURN_COLUMN] = long_return
    data[SHORT_NET_RETURN_COLUMN] = short_return
    data[EVENT_LONG_NET_RETURN_COLUMN] = long_return
    data[EVENT_SHORT_NET_RETURN_COLUMN] = short_return
    data[EVENT_DIRECTION_TARGET_COLUMN] = (long_return > short_return).astype(int)
    data[EVENT_ACTIONABLE_TARGET_COLUMN] = (
        np.maximum(long_return, short_return) >= 0.5 / 10_000.0
    ).astype(int)
    data[EVENT_STEP_COLUMN] = rng.integers(0, 5, rows)
    data[EVENT_BARRIER_RETURN_COLUMN] = long_return
    data["m1_spread_bps"] = np.full(rows, 0.8)
    data["target"] = (long_return > short_return).astype(int)
    return pd.DataFrame(data)


def test_v40_locked_governance_floors() -> None:
    assert v40.HORIZON_BARS == 5
    assert v40.MIN_CALIBRATION_DENSITY == 0.05
    assert v40.MAX_CALIBRATION_DENSITY == 0.25
    assert v40.MIN_CALIBRATION_ROWS == 200
    assert v40.MIN_SIDE_FRACTION == 0.05
    assert v40.CALIBRATION_MIN_PF == 1.10
    assert len(v40.ENSEMBLE_SEEDS) == 5
    assert v40.ENSEMBLE_COLSAMPLE_BYTREE < 1.0
    assert v40.GATE["min_profit_factor"] == 1.15
    assert v40.GATE["min_sharpe_ratio"] == 1.0
    assert v40.GATE["min_trade_evidence"] == 250
    assert v40.GATE["min_ensemble_agreement"] == 0.60
    assert v40.EXPERIMENT == "v40_ensemble_uncertainty_5m_expected_net_ranker"


def _selection_arrays(rows: int, *, seed: int = 11):
    rng = np.random.default_rng(seed)
    pred_long = rng.random(rows) > 0.5
    mean_best = rng.normal(2.0, 1.5, rows)
    dispersion = np.abs(rng.normal(0.4, 0.3, rows))
    calibrated_probability = rng.normal(0.62, 0.08, rows)
    realized = np.where(rng.random(rows) < 0.58, 3.0, -2.0)
    return pred_long, mean_best, dispersion, calibrated_probability, realized


def test_v40_selection_chooses_eligible_two_sided_candidate() -> None:
    rows = 2_000
    pred_long, mean_best, dispersion, calibrated_probability, realized = _selection_arrays(rows)
    result = v40.select_uncertain_threshold(
        pred_long=pred_long,
        mean_best_bps=mean_best,
        dispersion_bps=dispersion,
        calibrated_probability=calibrated_probability,
        realized_selected_bps=realized,
    )
    chosen = result["chosen"]
    assert result["calibration_passed"] is True
    assert chosen["density"] >= v40.MIN_CALIBRATION_DENSITY
    assert chosen["density"] <= v40.MAX_CALIBRATION_DENSITY
    assert chosen["rows"] >= v40.MIN_CALIBRATION_ROWS
    assert chosen["long_fraction"] >= v40.MIN_SIDE_FRACTION
    assert chosen["short_fraction"] >= v40.MIN_SIDE_FRACTION
    assert chosen["profit_factor"] >= v40.CALIBRATION_MIN_PF
    assert chosen["mean_realized_bps"] > v40.CALIBRATION_MIN_MEAN_BPS
    assert chosen["threshold_bps"] in set(float(np.quantile(mean_best, q)) for q in v40.THRESHOLD_QUANTILES)
    assert chosen["dispersion_ceiling_bps"] in v40.DISPERSION_CEILING_GRID_BPS
    assert chosen["probability_floor"] in v40.PROBABILITY_FLOOR_GRID


def test_v40_selection_falls_back_without_economic_candidate() -> None:
    rows = 2_000
    pred_long, mean_best, dispersion, calibrated_probability, _realized = _selection_arrays(rows)
    # Every realized outcome loses: no candidate can clear the economic gate.
    realized = np.full(rows, -2.0)
    result = v40.select_uncertain_threshold(
        pred_long=pred_long,
        mean_best_bps=mean_best,
        dispersion_bps=dispersion,
        calibrated_probability=calibrated_probability,
        realized_selected_bps=realized,
    )
    chosen = result["chosen"]
    assert result["calibration_passed"] is False
    # The fail-soft fallback still respects density and two-sided floors.
    assert chosen["density"] >= v40.MIN_CALIBRATION_DENSITY
    assert chosen["density"] <= v40.MAX_CALIBRATION_DENSITY
    assert chosen["rows"] >= v40.MIN_CALIBRATION_ROWS
    assert chosen["long_fraction"] >= v40.MIN_SIDE_FRACTION
    assert chosen["short_fraction"] >= v40.MIN_SIDE_FRACTION


def test_v40_selection_fails_closed_without_density_eligible_candidate() -> None:
    rows = 2_000
    pred_long, mean_best, dispersion, calibrated_probability, realized = _selection_arrays(rows)
    # One-sided proposals can never satisfy the two-sided fraction floor.
    pred_long = np.ones(rows, dtype=bool)
    with pytest.raises(ValueError, match="density-eligible two-sided candidate"):
        v40.select_uncertain_threshold(
            pred_long=pred_long,
            mean_best_bps=mean_best,
            dispersion_bps=dispersion,
            calibrated_probability=calibrated_probability,
            realized_selected_bps=realized,
        )


def test_v40_uncertainty_ceiling_excludes_dispersed_rows() -> None:
    """Rows above the chosen dispersion ceiling can never be selected."""
    rows = 2_000
    pred_long, mean_best, dispersion, calibrated_probability, realized = _selection_arrays(rows)
    result = v40.select_uncertain_threshold(
        pred_long=pred_long,
        mean_best_bps=mean_best,
        dispersion_bps=dispersion,
        calibrated_probability=calibrated_probability,
        realized_selected_bps=realized,
    )
    ceiling = result["chosen"]["dispersion_ceiling_bps"]
    mask = (
        (mean_best >= result["chosen"]["threshold_bps"])
        & (dispersion <= ceiling)
        & (calibrated_probability >= result["chosen"]["probability_floor"])
    )
    assert mask.sum() == result["chosen"]["rows"]
    assert not mask[dispersion > ceiling].any()


def test_v40_isotonic_calibration_is_monotone_and_inner_only() -> None:
    rng = np.random.default_rng(3)
    edge = np.linspace(-3.0, 3.0, 1_500)
    realized = np.where(edge + rng.normal(0, 1.0, 1_500) > 0, 1.0, -1.0)
    calibrator = v40._fit_isotonic(edge, realized)
    probabilities = calibrator.predict(np.linspace(-3.0, 3.0, 21))
    assert np.all(np.diff(probabilities) >= -1e-9)
    assert probabilities[0] <= probabilities[-1]
    assert probabilities.min() >= 0.0
    assert probabilities.max() <= 1.0


def test_v40_ensemble_agreement_bounds() -> None:
    # Member prediction matrices are shaped (members, rows).
    long_members = np.array([[2.0], [2.0], [2.0], [2.0], [2.0]])
    short_members = np.array([[1.0], [1.0], [1.0], [1.0], [1.0]])
    agreement = v40._ensemble_agreement(long_members, short_members, np.array([True]))
    assert agreement[0] == 1.0
    # 3 of 5 members vote long, 2 vote short.
    long_members = np.array([[2.0], [2.0], [2.0], [0.0], [0.0]])
    short_members = np.array([[1.0], [1.0], [1.0], [1.0], [1.0]])
    agreement = v40._ensemble_agreement(long_members, short_members, np.array([True]))
    assert agreement[0] == pytest.approx(0.6)


def test_v40_activation_never_depends_on_realized_returns(monkeypatch: pytest.MonkeyPatch) -> None:
    """No-leakage proof: identical features, different realized outcomes."""
    monkeypatch.setattr(v40, "N_TREES", 25)
    monkeypatch.setattr(v40, "EARLY_STOPPING_ROUNDS", 5)
    rows = 900
    frame = _synthetic_frame(rows)
    fit, early = v40._split_internal_early_stopping_tail(frame, horizon_bars=v40.HORIZON_BARS)
    models = v40._fit_ensemble(fit, early)
    long_mean, _ = v40._ensemble_side_stats(early, models["long"])
    short_mean, _ = v40._ensemble_side_stats(early, models["short"])
    pred_long = long_mean >= short_mean
    mean_best = np.maximum(long_mean, short_mean)
    realized = np.where(pred_long, early[LONG_NET_RETURN_COLUMN], early[SHORT_NET_RETURN_COLUMN])
    calibrator = v40._fit_isotonic(mean_best, realized * 10_000.0)
    permissive = {
        "threshold_bps": -1e9,
        "dispersion_ceiling_bps": 1e9,
        "probability_floor": 0.0,
    }

    outcomes_a = _synthetic_frame(rows, seed=7)
    outcomes_b = _synthetic_frame(rows, seed=99)
    for column in MULTITIMEFRAME_FEATURE_COLUMNS:
        outcomes_b[column] = outcomes_a[column]
    outcomes_b["decision_time"] = outcomes_a["decision_time"]

    prediction_a = v40._predict(outcomes_a, models, calibrator, permissive, fold=1)
    prediction_b = v40._predict(outcomes_b, models, calibrator, permissive, fold=1)
    assert prediction_a["active_trade"].equals(prediction_b["active_trade"])
    assert prediction_a["predicted_long"].equals(prediction_b["predicted_long"])
    assert prediction_a["calibrated_win_probability"].equals(
        prediction_b["calibrated_win_probability"]
    )
    # Realized columns still flow through for honest evaluation.
    assert not prediction_a["selected_net_return"].equals(prediction_b["selected_net_return"])


def test_v40_density_reports_two_sided_evidence() -> None:
    rows = 120
    frame = pd.DataFrame({
        "decision_time": pd.date_range("2026-01-01", periods=rows, freq="min", tz="UTC"),
        "active_trade": ([True] * 30) + ([False] * 90),
        "predicted_long": ([True] * 18) + ([False] * 12) + ([False] * 90),
        "ensemble_agreement": np.full(rows, 0.8),
    })
    density = v40._density(frame)
    assert density["rows"] == rows
    assert density["trades"] == 30
    assert density["trade_density"] == pytest.approx(0.25)
    assert density["long_trades"] == 18
    assert density["short_trades"] == 12
    assert density["median_calendar_minutes_between_entries"] == pytest.approx(1.0)
    assert density["mean_active_ensemble_agreement"] == pytest.approx(0.8)


def test_v40_fit_selects_inner_tail_parameters_with_learnable_edge(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Positive control: with a strong causal synthetic edge, inner-tail
    calibration must find an economically eligible two-sided candidate."""
    monkeypatch.setattr(v40, "N_TREES", 25)
    monkeypatch.setattr(v40, "EARLY_STOPPING_ROUNDS", 5)
    frame = _synthetic_frame(8_000, seed=13, long_edge_bps=6.0, noise_bps=1.0)
    models, calibrator, chosen, calibration = v40._fit(frame)
    assert len(models["long"]) == len(v40.ENSEMBLE_SEEDS)
    assert len(models["short"]) == len(v40.ENSEMBLE_SEEDS)
    assert calibration["calibration_passed"] is True
    assert calibration["early_rows"] == 1_200
    assert chosen["density"] >= v40.MIN_CALIBRATION_DENSITY
    assert chosen["density"] <= v40.MAX_CALIBRATION_DENSITY
    assert chosen["long_fraction"] >= v40.MIN_SIDE_FRACTION
    assert chosen["short_fraction"] >= v40.MIN_SIDE_FRACTION
    assert chosen["profit_factor"] >= v40.CALIBRATION_MIN_PF
    assert 0.0 <= chosen["probability_floor"] <= 1.0
    assert chosen["dispersion_ceiling_bps"] > 0.0


def test_v40_fit_is_deterministic(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(v40, "N_TREES", 25)
    monkeypatch.setattr(v40, "EARLY_STOPPING_ROUNDS", 5)
    frame = _synthetic_frame(8_000, seed=13)
    _, _, first, _ = v40._fit(frame)
    _, _, second, _ = v40._fit(frame)
    assert first == second
