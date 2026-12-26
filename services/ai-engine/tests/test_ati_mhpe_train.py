"""IREX-ATI-001 §4 — MHPE trainer tests (pytest).

Validates label semantics (bar-indexed forward windows, neutral band,
excursion/barrier flags), isotonic calibration monotonicity, baseline
statistics and the artifact bundle shape on a small deterministic fixture.
Run: pytest services/ai-engine/tests/test_ati_mhpe_train.py -q
"""
import json
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "app" / "domain" / "training"))

from ati_mhpe_train import (  # noqa: E402
    HORIZONS,
    NEUTRAL_BAND_ATR,
    TARGET_LABEL_KEY,
    Corpus,
    _apply_steps,
    build_baseline,
    fit_isotonic,
)


def _corpus(tmp_path: Path) -> Path:
    """Deterministic minute-stepping corpus: +1 pip per bar."""
    rows = []
    price = 1.1000
    for i in range(400):
        t = f"2026-11-16T00:{i % 60:02d}:00Z" if i < 60 else f"2026-11-16T{i // 60:02d}:{i % 60:02d}:00Z"
        o = price
        price += 0.0001
        rows.append({
            "openTime": t, "open": o,
            "high": max(o, price) + 0.00005,
            "low": min(o, price) - 0.00005,
            "close": price,
        })
    d = tmp_path / "EURUSD-m1.jsonl"
    d.write_text("\n".join(json.dumps(r) for r in rows))
    return tmp_path


def test_label_semantics_bar_indexed(tmp_path):
    c = Corpus(_corpus(tmp_path))
    atr = 0.0001  # 1 pip = the per-bar move
    labels = c.labels_for("EURUSD", "2026-11-16T00:10:00Z", atr, 5)
    assert labels is not None
    # Five bars after the decision bar, each +1 pip = +1 ATR here: move = +5 ATR.
    assert abs(labels["moveAtr"] - 5.0) < 1e-9
    assert labels["up"] == 1.0 and labels["down"] == 0.0
    # mfe = (max high − close_t)/atr; highs are +0.5 pip over opens.
    assert labels["mfeAtr"] > labels["moveAtr"]
    assert labels["maeAtr"] > 0
    # Price only rises ⇒ no 1-ATR DOWN excursion ⇒ rev=0; cont: mfe >= 1?
    assert labels["rev"] == 0.0


def test_label_window_is_exactly_h_bars(tmp_path):
    c = Corpus(_corpus(tmp_path))
    labels1 = c.labels_for("EURUSD", "2026-11-16T00:10:00Z", 0.0001, 1)
    # One bar after: move = +1 pip = +1 ATR — above the neutral band.
    assert abs(labels1["moveAtr"] - 1.0) < 1e-9
    assert labels1["up"] == 1.0 and labels1["down"] == 0.0
    # With a WIDER ATR the same move is sub-band neutral:
    labels_w = c.labels_for("EURUSD", "2026-11-16T00:10:00Z", 0.0010, 1)
    assert abs(labels_w["moveAtr"] - 0.1) < 1e-9
    assert labels_w["up"] == 0.0 and labels_w["down"] == 0.0


def test_insufficient_future_bars_fails_closed(tmp_path):
    c = Corpus(_corpus(tmp_path))
    # Last corpus bar: no forward window available.
    assert c.labels_for("EURUSD", "2026-11-16T06:39:00Z", 0.0001, 5) is None
    # Unknown instrument: None, never invented.
    assert c.labels_for("GBPUSD", "2026-11-16T00:10:00Z", 0.0001, 5) is None


def test_target_label_key_covers_all_targets():
    for t in ["up", "down", "move", "rev", "cont", "mfe", "mae"]:
        assert t in TARGET_LABEL_KEY


def test_isotonic_calibration_is_monotone():
    rng = np.random.default_rng(7)
    scores = rng.uniform(0, 1, 4000)
    # True probability follows a sigmoid of the score (monotone).
    labels = (rng.uniform(0, 1, 4000) < 1 / (1 + np.exp(-6 * (scores - 0.5)))).astype(float)
    steps = fit_isotonic(scores, labels)
    assert len(steps) >= 2
    ys = [s["y"] for s in steps]
    assert all(a <= b + 1e-9 for a, b in zip(ys, ys[1:])), "calibration map must be monotone"
    # Step application matches piecewise lookup.
    assert _apply_steps(steps, steps[0]["x"] - 1) == steps[0]["y"]
    assert _apply_steps(steps, steps[-1]["x"] + 1) == steps[-1]["y"]


def test_baseline_stats_shapes_and_pooled_fallback(tmp_path):
    c = Corpus(_corpus(tmp_path))
    rows = []
    for i in range(20, 60, 5):
        t = f"2026-11-16T00:{i:02d}:00Z"
        rows.append({
            "instrument": "EURUSD",
            "observedAtISO": t,
            "decisionBarISO": t,
            "features": {"ret1Atr": 0.1},
            "atr15": 0.0001,
            "price": 1.1,
        })
    baseline = build_baseline(rows, c)
    assert "EURUSD" in baseline and "ALL" in baseline
    for h in HORIZONS:
        st = baseline["EURUSD"][str(h)]
        assert st["n"] == len(rows)
        assert 0 <= st["pUp"] <= 1 and 0 <= st["pDown"] <= 1
        assert st["pUp"] + st["pDown"] <= 1 + 1e-9
        assert st["sigmaAtr"] >= 0
    # The rising fixture: continuation rates must dominate reversal rates.
    st5 = baseline["EURUSD"]["5"]
    assert st5["continuationRate"] > st5["reversalRate"]


def test_horizons_and_band_match_the_frozen_contract():
    assert HORIZONS == [1, 2, 3, 5, 10, 15, 20, 30, 60, 120]
    assert NEUTRAL_BAND_ATR == 0.15
