"""IREX-APG-001 Phase 20 — training pipeline tests (pytest).

Validates the label semantics, position-level walk-forward isolation and
report shape on a small deterministic fixture. Run:
  pytest services/ai-engine/tests/test_apg_train.py -q
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app" / "domain" / "training"))

from apg_train import (  # noqa: E402
    HORIZONS,
    brier,
    extract_observations,
    reliability_bins,
    walk_forward_folds,
)


def _row(lid, minute, mark_r, peak_r):
    return {
        "lifecycleId": lid,
        "instrument": "EURUSD",
        "minute": minute,
        "markR": mark_r,
        "peakR": peak_r,
        "decision": {
            "decisionId": f"{lid}-{minute}",
            "selectedAction": "HOLD",
            "situationClass": "RECOVERABLE_PULLBACK",
        },
    }


def test_label_semantics_recovery_within_horizon():
    # Lifecycle: peak 1.0 at minute 0, dips to 0.4, returns to 1.0 at minute 10.
    rows = [
        _row("L1", 0, 1.0, 1.0),
        _row("L1", 1, 0.4, 1.0),
        _row("L1", 5, 0.6, 1.0),
        _row("L1", 10, 1.0, 1.0),
        _row("L1", 12, 0.9, 1.0),
    ]
    observations = extract_observations(rows)
    by_minute = {o["minute"]: o for o in observations}
    # At minute 1 (peak 1.0): recovery within 5 minutes? window minutes 2..6:
    # marks [0.6] (only minute 5 row) -> max 0.6 < 0.98 -> label 0.
    assert by_minute[1]["labels"][5] == 0
    # At minute 1: recovery within 15 minutes? window minutes 2..16 includes
    # minute 10 mark 1.0 >= 0.98 -> label 1.
    assert by_minute[1]["labels"][15] == 1
    # Labels are monotone in horizon for every observation.
    for obs in observations:
        values = [obs["labels"][h] for h in HORIZONS]
        assert values == sorted(values)


def test_walk_forward_never_splits_a_lifecycle():
    rows = []
    for lid in ("L1", "L2", "L3", "L4"):
        for m in range(6):
            rows.append(_row(lid, m, 0.5, 1.0))
    observations = extract_observations(rows)
    folds = walk_forward_folds(observations, n_folds=4)
    assert folds, "expected at least one fold"
    for train, test in folds:
        train_groups = {o["lifecycleId"] for o in train}
        test_groups = {o["lifecycleId"] for o in test}
        assert not (train_groups & test_groups), "lifecycle leaked across folds"


def test_brier_and_reliability_shape():
    probs = [0.1, 0.9, 0.9, 0.1]
    labels = [0, 1, 1, 0]
    assert abs(brier(probs, labels) - 0.01) < 1e-9  # 4 x 0.1^2
    bins = reliability_bins([0.05, 0.15, 0.85, 0.95], [0, 0, 1, 1], bins=2)
    assert len(bins) == 2
    assert bins[0]["n"] == 2 and bins[1]["n"] == 2
    assert bins[1]["observedRate"] == 1.0
