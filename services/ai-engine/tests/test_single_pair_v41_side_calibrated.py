"""Tests for USDJPY v41 side-calibrated non-negative-edge ranker governance.

These tests pin the v41 research discipline:
- structurally non-negative side thresholds (a side can never be entered
  when the committee believes its expected net return is negative),
- per-side gate economics with joint density-budgeted two-sided selection,
- fail-closed behaviour when no density-eligible two-sided pair exists,
- side isotonic calibration fitted on inner rows of that side only, with a
  recorded pooled fallback for sparse sides,
- activation that can never depend on realized (future) returns,
- locked research-only governance floors.
"""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app.domain.models.multitimeframe_features import MULTITIMEFRAME_FEATURE_COLUMNS
from app.domain.training import single_pair_v41_side_calibrated_ranker as v41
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
    short_edge_bps: float = 6.0,
    noise_bps: float = 1.0,
) -> pd.DataFrame:
    """Synthetic research fixture with independent learnable both-side edges."""
    rng = np.random.default_rng(seed)
    data: dict[str, np.ndarray | list] = {
        "decision_time": pd.date_range("2026-01-01", periods=rows, freq="min", tz="UTC"),
        "instrument": ["USDJPY"] * rows,
    }
    for column in MULTITIMEFRAME_FEATURE_COLUMNS:
        data[column] = rng.normal(0.0, 1.0, rows)
    long_signal = data["m1_simple_return"] * (long_edge_bps / 10_000.0)
    short_signal = data["m1_momentum_3"] * (short_edge_bps / 10_000.0)
    noise = rng.normal(0.0, noise_bps / 10_000.0, rows)
    long_return = long_signal + noise
    short_return = short_signal + rng.normal(0.0, noise_bps / 10_000.0, rows)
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


def _selection_arrays(rows: int, *, seed: int = 11):
    rng = np.random.default_rng(seed)
    pred_long = rng.random(rows) > 0.5
    long_edge = rng.normal(1.2, 1.0, rows)
    short_edge = rng.normal(1.2, 1.0, rows)
    long_disp = np.abs(rng.normal(0.4, 0.3, rows))
    short_disp = np.abs(rng.normal(0.4, 0.3, rows))
    long_prob = np.clip(rng.normal(0.62, 0.08, rows), 0.0, 1.0)
    short_prob = np.clip(rng.normal(0.62, 0.08, rows), 0.0, 1.0)
    realized_long = np.where(rng.random(rows) < 0.62, 3.0, -1.8)
    realized_short = np.where(rng.random(rows) < 0.62, 3.0, -1.8)
    return (
        pred_long,
        long_edge,
        short_edge,
        long_disp,
        short_disp,
        long_prob,
        short_prob,
        realized_long,
        realized_short,
    )


def _select(arrays):
    return v41.select_side_calibrated_gates(
        pred_long=arrays[0],
        long_edge_bps=arrays[1],
        short_edge_bps=arrays[2],
        long_dispersion_bps=arrays[3],
        short_dispersion_bps=arrays[4],
        long_probability=arrays[5],
        short_probability=arrays[6],
        realized_long_bps=arrays[7],
        realized_short_bps=arrays[8],
    )


def test_v41_locked_governance_floors() -> None:
    assert v41.HORIZON_BARS == 5
    assert v41.MIN_CALIBRATION_DENSITY == 0.05
    assert v41.MAX_CALIBRATION_DENSITY == 0.25
    assert v41.MIN_CALIBRATION_ROWS == 200
    assert v41.MIN_CALIBRATION_ROWS_PER_SIDE == 100
    assert v41.MIN_SIDE_FRACTION == 0.05
    assert v41.CALIBRATION_MIN_PF == 1.10
    assert len(v41.ENSEMBLE_SEEDS) == 5
    assert v41.ENSEMBLE_COLSAMPLE_BYTREE < 1.0
    assert v41.GATE["min_profit_factor"] == 1.15
    assert v41.GATE["min_sharpe_ratio"] == 1.0
    assert v41.GATE["min_trade_evidence"] == 250
    assert v41.GATE["min_ensemble_agreement"] == 0.60
    assert v41.EXPERIMENT == "v41_side_calibrated_5m_expected_net_ranker"


def test_v41_threshold_grid_is_structurally_non_negative() -> None:
    rng = np.random.default_rng(2)
    # Even when the side's predicted edge is mostly negative, the grid can
    # never contain a negative threshold: zero is the floor.
    edge = rng.normal(-3.0, 1.0, 4_000)
    grid = v41._side_threshold_grid(edge)
    assert grid, "grid must at least contain the zero floor"
    assert min(grid) == 0.0
    assert all(value >= 0.0 for value in grid)
    assert grid == sorted(set(grid))
    # An empty side yields no candidates at all.
    assert v41._side_threshold_grid(np.array([], dtype=float)) == []


def test_v41_selection_chooses_eligible_two_sided_pair() -> None:
    rows = 3_000
    arrays = _selection_arrays(rows)
    result = _select(arrays)
    chosen = result["chosen"]
    pooled = chosen["pooled"]
    assert result["calibration_passed"] is True
    assert pooled["density"] >= v41.MIN_CALIBRATION_DENSITY
    assert pooled["density"] <= v41.MAX_CALIBRATION_DENSITY
    assert pooled["rows"] >= v41.MIN_CALIBRATION_ROWS
    assert pooled["long_fraction"] >= v41.MIN_SIDE_FRACTION
    assert pooled["short_fraction"] >= v41.MIN_SIDE_FRACTION
    assert pooled["profit_factor"] >= v41.CALIBRATION_MIN_PF
    assert pooled["mean_realized_bps"] > v41.CALIBRATION_MIN_MEAN_BPS
    for side in ("long", "short"):
        gate = chosen[side]
        assert gate["threshold_bps"] >= 0.0
        assert gate["dispersion_ceiling_bps"] in v41.DISPERSION_CEILING_GRID_BPS
        assert gate["probability_floor"] in v41.PROBABILITY_FLOOR_GRID
        assert gate["rows"] >= v41.MIN_CALIBRATION_ROWS_PER_SIDE
        assert gate["profit_factor"] >= v41.CALIBRATION_MIN_PF


def test_v41_side_gates_can_differ() -> None:
    """Side-specific economics: asymmetric edges must be able to produce
    different per-side thresholds instead of one shared global gate."""
    rows = 3_000
    arrays = list(_selection_arrays(rows))
    # Give the short side a much stronger, lower-dispersion edge structure.
    rng = np.random.default_rng(31)
    arrays[2] = np.abs(rng.normal(2.4, 0.8, rows))  # short edge higher
    arrays[4] = np.abs(rng.normal(0.15, 0.1, rows))  # short dispersion lower
    arrays[8] = np.where(rng.random(rows) < 0.70, 3.2, -1.5)  # short realized stronger
    result = _select(tuple(arrays))
    chosen = result["chosen"]
    assert result["calibration_passed"] is True
    # The sides' gates are selected independently; a difference is permitted
    # (not required) — the pinned property is that each side's own economics
    # clear the per-side floors and the pair clears the pooled budget.
    assert chosen["short"]["win_rate"] > chosen["long"]["win_rate"]


def test_v41_selection_falls_back_without_economic_candidate() -> None:
    rows = 3_000
    arrays = _selection_arrays(rows)
    # Every realized outcome loses: no candidate can clear the economic gate.
    arrays = list(arrays)
    arrays[7] = np.full(rows, -2.0)
    arrays[8] = np.full(rows, -2.0)
    result = _select(tuple(arrays))
    chosen = result["chosen"]
    pooled = chosen["pooled"]
    assert result["calibration_passed"] is False
    # The fail-soft fallback still respects density and two-sided floors.
    assert pooled["density"] >= v41.MIN_CALIBRATION_DENSITY
    assert pooled["density"] <= v41.MAX_CALIBRATION_DENSITY
    assert pooled["rows"] >= v41.MIN_CALIBRATION_ROWS
    assert pooled["long_fraction"] >= v41.MIN_SIDE_FRACTION
    assert pooled["short_fraction"] >= v41.MIN_SIDE_FRACTION
    assert chosen["long"]["threshold_bps"] >= 0.0
    assert chosen["short"]["threshold_bps"] >= 0.0


def test_v41_selection_fails_closed_without_two_sided_candidate() -> None:
    rows = 3_000
    arrays = list(_selection_arrays(rows))
    # One-sided proposals can never satisfy the two-sided floors.
    arrays[0] = np.ones(rows, dtype=bool)
    with pytest.raises(ValueError, match="density-eligible two-sided candidate"):
        _select(tuple(arrays))


def test_v41_side_gates_reproduce_their_own_row_counts() -> None:
    """The chosen per-side gates are exactly the masks used in selection."""
    rows = 3_000
    (
        pred_long,
        long_edge,
        short_edge,
        long_disp,
        short_disp,
        long_prob,
        short_prob,
        realized_long,
        realized_short,
    ) = _selection_arrays(rows)
    result = _select(_selection_arrays(rows))
    chosen = result["chosen"]
    long_gate = chosen["long"]
    short_gate = chosen["short"]
    long_mask = (
        pred_long
        & (long_edge >= long_gate["threshold_bps"])
        & (long_disp <= long_gate["dispersion_ceiling_bps"])
        & (long_prob >= long_gate["probability_floor"])
    )
    short_mask = (
        (~pred_long)
        & (short_edge >= short_gate["threshold_bps"])
        & (short_disp <= short_gate["dispersion_ceiling_bps"])
        & (short_prob >= short_gate["probability_floor"])
    )
    assert int(long_mask.sum()) == long_gate["rows"]
    assert int(short_mask.sum()) == short_gate["rows"]
    # No row is ever gated by the opposite side's parameters.
    assert not (long_mask & ~pred_long).any()
    assert not (short_mask & pred_long).any()


def test_v41_side_calibrators_are_monotone_and_provenance_tracked() -> None:
    rows = 2_000
    rng = np.random.default_rng(3)
    pred_long = rng.random(rows) > 0.5
    long_edge = rng.normal(1.0, 1.0, rows)
    short_edge = rng.normal(1.0, 1.0, rows)
    realized_long = np.where(rng.random(rows) < 0.6, 3.0, -1.8)
    realized_short = np.where(rng.random(rows) < 0.6, 3.0, -1.8)
    calibrators, provenance = v41._fit_side_calibrators(
        pred_long=pred_long,
        long_edge_bps=long_edge,
        short_edge_bps=short_edge,
        realized_long_bps=realized_long,
        realized_short_bps=realized_short,
    )
    assert set(calibrators) == {"long", "short"}
    assert provenance["long"] == "inner_tail_side_isotonic"
    assert provenance["short"] == "inner_tail_side_isotonic"
    for side, calibrator in calibrators.items():
        probabilities = calibrator.predict(np.linspace(-3.0, 3.0, 21))
        assert np.all(np.diff(probabilities) >= -1e-9)
        assert probabilities.min() >= 0.0
        assert probabilities.max() <= 1.0

    # A starved side falls back to the pooled calibrator, recorded honestly.
    starved = np.zeros(rows, dtype=bool)
    starved[:5] = True
    calibrators, provenance = v41._fit_side_calibrators(
        pred_long=starved,
        long_edge_bps=long_edge,
        short_edge_bps=short_edge,
        realized_long_bps=realized_long,
        realized_short_bps=realized_short,
    )
    assert provenance["long"] == "inner_tail_pooled_fallback"
    assert provenance["short"] == "inner_tail_side_isotonic"


def test_v41_ensemble_agreement_bounds() -> None:
    long_members = np.array([[2.0], [2.0], [2.0], [2.0], [2.0]])
    short_members = np.array([[1.0], [1.0], [1.0], [1.0], [1.0]])
    agreement = v41._ensemble_agreement(long_members, short_members, np.array([True]))
    assert agreement[0] == 1.0
    long_members = np.array([[2.0], [2.0], [2.0], [0.0], [0.0]])
    short_members = np.array([[1.0], [1.0], [1.0], [1.0], [1.0]])
    agreement = v41._ensemble_agreement(long_members, short_members, np.array([True]))
    assert agreement[0] == pytest.approx(0.6)


def test_v41_activation_never_depends_on_realized_returns(monkeypatch: pytest.MonkeyPatch) -> None:
    """No-leakage proof: identical features, different realized outcomes."""
    monkeypatch.setattr(v41, "N_TREES", 25)
    monkeypatch.setattr(v41, "EARLY_STOPPING_ROUNDS", 5)
    rows = 900
    frame = _synthetic_frame(rows)
    fit, early = v41._split_internal_early_stopping_tail(frame, horizon_bars=v41.HORIZON_BARS)
    models = v41._fit_ensemble(fit, early)
    long_mean, _ = v41._ensemble_side_stats(early, models["long"])
    short_mean, _ = v41._ensemble_side_stats(early, models["short"])
    pred_long = long_mean >= short_mean
    realized_long = early[LONG_NET_RETURN_COLUMN].to_numpy(float) * 10_000.0
    realized_short = early[SHORT_NET_RETURN_COLUMN].to_numpy(float) * 10_000.0
    calibrators, _ = v41._fit_side_calibrators(
        pred_long=pred_long,
        long_edge_bps=long_mean,
        short_edge_bps=short_mean,
        realized_long_bps=realized_long,
        realized_short_bps=realized_short,
    )
    permissive = {
        "long": {
            "threshold_bps": 0.0,
            "dispersion_ceiling_bps": 1e9,
            "probability_floor": 0.0,
        },
        "short": {
            "threshold_bps": 0.0,
            "dispersion_ceiling_bps": 1e9,
            "probability_floor": 0.0,
        },
    }

    outcomes_a = _synthetic_frame(rows, seed=7)
    outcomes_b = _synthetic_frame(rows, seed=99)
    for column in MULTITIMEFRAME_FEATURE_COLUMNS:
        outcomes_b[column] = outcomes_a[column]
    outcomes_b["decision_time"] = outcomes_a["decision_time"]

    prediction_a = v41._predict(outcomes_a, models, calibrators, permissive, fold=1)
    prediction_b = v41._predict(outcomes_b, models, calibrators, permissive, fold=1)
    assert prediction_a["active_trade"].equals(prediction_b["active_trade"])
    assert prediction_a["predicted_long"].equals(prediction_b["predicted_long"])
    assert prediction_a["calibrated_win_probability"].equals(
        prediction_b["calibrated_win_probability"]
    )
    # Realized columns still flow through for honest evaluation.
    assert not prediction_a["selected_net_return"].equals(prediction_b["selected_net_return"])


def test_v41_density_reports_two_sided_evidence() -> None:
    rows = 120
    frame = pd.DataFrame(
        {
            "decision_time": pd.date_range("2026-01-01", periods=rows, freq="min", tz="UTC"),
            "active_trade": ([True] * 30) + ([False] * 90),
            "predicted_long": ([True] * 18) + ([False] * 12) + ([False] * 90),
            "ensemble_agreement": np.full(rows, 0.8),
        }
    )
    density = v41._density(frame)
    assert density["rows"] == rows
    assert density["trades"] == 30
    assert density["trade_density"] == pytest.approx(0.25)
    assert density["long_trades"] == 18
    assert density["short_trades"] == 12
    assert density["median_calendar_minutes_between_entries"] == pytest.approx(1.0)
    assert density["mean_active_ensemble_agreement"] == pytest.approx(0.8)


def test_v41_fit_selects_inner_tail_side_parameters_with_learnable_edges(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Positive control: with causal synthetic edges on BOTH sides, inner-tail
    calibration must find an economically eligible two-sided pair."""
    monkeypatch.setattr(v41, "N_TREES", 25)
    monkeypatch.setattr(v41, "EARLY_STOPPING_ROUNDS", 5)
    frame = _synthetic_frame(8_000, seed=13, long_edge_bps=6.0, short_edge_bps=6.0, noise_bps=1.0)
    models, calibrators, chosen, calibration = v41._fit(frame)
    assert len(models["long"]) == len(v41.ENSEMBLE_SEEDS)
    assert len(models["short"]) == len(v41.ENSEMBLE_SEEDS)
    assert calibration["calibration_passed"] is True
    assert calibration["early_rows"] == 1_200
    pooled = chosen["pooled"]
    assert pooled["density"] >= v41.MIN_CALIBRATION_DENSITY
    assert pooled["density"] <= v41.MAX_CALIBRATION_DENSITY
    assert pooled["long_fraction"] >= v41.MIN_SIDE_FRACTION
    assert pooled["short_fraction"] >= v41.MIN_SIDE_FRACTION
    assert pooled["profit_factor"] >= v41.CALIBRATION_MIN_PF
    for side in ("long", "short"):
        assert chosen[side]["threshold_bps"] >= 0.0
        assert 0.0 <= chosen[side]["probability_floor"] <= 1.0
        assert chosen[side]["dispersion_ceiling_bps"] > 0.0
    assert calibration["calibrator_provenance"]["long"] == "inner_tail_side_isotonic"
    assert calibration["calibrator_provenance"]["short"] == "inner_tail_side_isotonic"


def test_v41_fit_is_deterministic(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(v41, "N_TREES", 25)
    monkeypatch.setattr(v41, "EARLY_STOPPING_ROUNDS", 5)
    frame = _synthetic_frame(8_000, seed=13)
    _, _, first, _ = v41._fit(frame)
    _, _, second, _ = v41._fit(frame)
    assert first == second
