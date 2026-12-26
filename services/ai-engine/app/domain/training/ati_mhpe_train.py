"""IREX-ATI-001 (APG-005) §4 — Multi-Horizon Prediction Engine trainer.

Trains the MHPE model bundle on the TS-dumped feature snapshots (zero feature
drift: apps/api/scripts/ati-mhpe-dump-features.ts computes the features with
the EXACT runtime builder; this module only joins future-window labels from
the raw corpus and fits).

Bundle layout (consumed by apps/api/src/modules/trading/ati/mhpe/mhpe-models.ts):
  baseline-stats.json   per-instrument empirical statistics (TRAIN window only)
                       — the mandatory simple benchmark (§4)
  gbt/{h}/{target}.json LightGBM dump_model trees + validation isotonic
                       calibration, h in 1,2,3,5,10,15,20,30,60,120 and
                       target in up/down/move/rev/cont/mfe/mae
  registry.json        versioning, windows, metrics, member sha256s,
                       qualification: SHADOW_ONLY (always, on delivery)

Label definitions (ATI-001 §4, direction-agnostic market view):
  moveAtr = (close[t+h] − close[t]) / atr15[t]
  up      = moveAtr >  +neutralBand ; down = moveAtr < −neutralBand  (band=0.15 ATR)
  mfeAtr  = (max high (t, t+h] − close[t]) / atr15   (favourable-up excursion)
  maeAtr  = (close[t] − min low (t, t+h]) / atr15    (adverse-up excursion)
  cont    = mfeAtr >= 1.0 (price travels >= 1 ATR UP within h)
  rev     = maeAtr >= 1.0 (price travels >= 1 ATR DOWN within h)
The forecast grid is a market view: SELL-side callers mirror the signs.

Leakage control (§4):
  - chronological train/validation windows with a 240-minute embargo;
  - one feature snapshot per (instrument, sampled minute) — features use
    closed buckets only (the TS builder enforces decision-time causality);
  - labels only ever look FORWARD from the sample minute;
  - overlapping-horizon correlation is handled by the embargo + every-5-minute
    sampling and disclosed in the registry metrics.

Usage:
  python -m app.domain.training.ati_mhpe_train \
    --corpus-dir /home/z/my-project/scripts/ati-corpus \
    --train-features train-features.jsonl --val-features val-features.jsonl \
    --out-dir artifacts/ati/models/mhpe \
    --train-from 2026-11-16 --train-to 2026-12-11 \
    --val-from 2026-12-14 --val-to 2026-12-18
"""
from __future__ import annotations

import argparse
import hashlib
import json
from datetime import UTC, datetime
from pathlib import Path

import numpy as np

try:  # LightGBM is a research-env dependency (pyproject optional extra)
    import lightgbm as lgb
except Exception:  # pragma: no cover - trainer requires the research env
    lgb = None

HORIZONS = [1, 2, 3, 5, 10, 15, 20, 30, 60, 120]
TARGETS = ["up", "down", "move", "rev", "cont", "mfe", "mae"]
# Label dictionary key per training target (the labels dict carries the
# descriptive names; targets use the compact export names).
TARGET_LABEL_KEY = {
    "up": "up", "down": "down", "move": "moveAtr",
    "rev": "rev", "cont": "cont", "mfe": "mfeAtr", "mae": "maeAtr",
}
NEUTRAL_BAND_ATR = 0.15
ENGINE_VERSION = "ati-mhpe-v1"
FEATURE_SCHEMA = "ati-mhpe-features-v1"


# ─── Isotonic (PAV) calibration ─────────────────────────────────────────────

def fit_isotonic(scores: np.ndarray, labels: np.ndarray, bins: int = 24) -> list[dict]:
    """Simple PAV-free binned calibration map (monotone by construction via
    cumulative means with pool-adjacent-violators merging)."""
    if len(scores) == 0:
        return []
    order = np.argsort(scores)
    s, y = scores[order], labels[order]
    edges = np.linspace(0, 1, bins + 1)
    xs: list[float] = []
    ys: list[float] = []
    for i in range(bins):
        lo, hi = edges[i], edges[i + 1]
        mask = (s >= lo) & (s < hi) if i < bins - 1 else (s >= lo) & (s <= hi)
        if mask.sum() >= 20:
            xs.append(float(s[mask].mean()))
            ys.append(float(y[mask].mean()))
    if not xs:
        return []
    # Pool-adjacent-violators: merge descending consecutive means.
    px, py = [xs[0]], [ys[0]]
    for x, yy in zip(xs[1:], ys[1:]):
        if yy < py[-1]:
            # merge backward
            while len(py) > 1 and yy < py[-1]:
                py.pop()
                px.pop()
            if not py:
                px, py = [x], [yy]
            else:
                px[-1] = x  # extend the pool
        else:
            px.append(x)
            py.append(yy)
    return [{"x": x, "y": yy} for x, yy in zip(px, py)]


# ─── Corpus + labels ────────────────────────────────────────────────────────

class Corpus:
    def __init__(self, corpus_dir: Path):
        self.by_inst: dict[str, dict[str, int]] = {}
        self.rows: dict[str, list[dict]] = {}
        for f in sorted(corpus_dir.glob("*-m1.jsonl")):
            inst = f.stem.split("-")[0].upper()
            rows = [json.loads(label_row) for label_row in f.read_text().splitlines() if label_row.strip()]
            rows.sort(key=lambda r: r["openTime"])
            self.rows[inst] = rows
            self.by_inst[inst] = {r["openTime"]: i for i, r in enumerate(rows)}

    def labels_for(self, instrument: str, decision_bar_iso: str, atr15: float, horizon: int):
        """Forward-window labels at the decision bar t (bar-indexed, ≈minutes
        in liquid FX — the runtime candle views are bar-indexed identically).
        The forward window is the h bars AFTER the decision bar."""
        rows = self.rows.get(instrument.upper())
        idx = self.by_inst.get(instrument.upper(), {}).get(decision_bar_iso)
        if rows is None or idx is None or atr15 <= 0:
            return None
        base = rows[idx]
        if idx + horizon >= len(rows):
            return None
        fwd = rows[idx + 1: idx + horizon + 1]
        close_t = base["close"]
        close_h = fwd[-1]["close"]
        move_atr = (close_h - close_t) / atr15
        mfe = (max(b["high"] for b in fwd) - close_t) / atr15
        mae = (close_t - min(b["low"] for b in fwd)) / atr15
        return {
            "moveAtr": move_atr,
            "up": 1.0 if move_atr > NEUTRAL_BAND_ATR else 0.0,
            "down": 1.0 if move_atr < -NEUTRAL_BAND_ATR else 0.0,
            "mfeAtr": mfe,
            "maeAtr": mae,
            "cont": 1.0 if mfe >= 1.0 else 0.0,
            "rev": 1.0 if mae >= 1.0 else 0.0,
        }


def load_feature_dump(path: Path) -> list[dict]:
    out = []
    for line in path.read_text().splitlines():
        if line.strip():
            out.append(json.loads(line))
    return out


# ─── Baseline empirical statistics ──────────────────────────────────────────

def build_baseline(train_rows: list[dict], corpus: Corpus) -> dict:
    stats: dict[str, dict[str, dict]] = {}
    all_rows: dict[str, list[dict]] = {}
    for row in train_rows:
        labels = {}
        for h in HORIZONS:
            lab = corpus.labels_for(row["instrument"], row["decisionBarISO"], row["atr15"], h)
            if lab is None:
                continue
            labels[h] = lab
        if not labels:
            continue
        for h, lab in labels.items():
            stats.setdefault(row["instrument"], {}).setdefault(str(h), []).append(lab)
            all_rows.setdefault(str(h), []).append(lab)
    baseline: dict[str, dict[str, dict]] = {}
    for inst, per_h in stats.items():
        baseline[inst] = {}
        for h, labs in per_h.items():
            moves = np.array([label_row["moveAtr"] for label_row in labs])
            baseline[inst][h] = {
                "pUp": float(np.mean([label_row["up"] for label_row in labs])),
                "pDown": float(np.mean([label_row["down"] for label_row in labs])),
                "meanMoveAtr": float(moves.mean()),
                "sigmaAtr": float(moves.std()),
                "meanMfeAtr": float(np.mean([label_row["mfeAtr"] for label_row in labs])),
                "meanMaeAtr": float(np.mean([label_row["maeAtr"] for label_row in labs])),
                "reversalRate": float(np.mean([label_row["rev"] for label_row in labs])),
                "continuationRate": float(np.mean([label_row["cont"] for label_row in labs])),
                "n": len(labs),
            }
    # Pooled fallback across instruments.
    pooled = {}
    for h, labs in all_rows.items():
        moves = np.array([label_row["moveAtr"] for label_row in labs])
        pooled[h] = {
            "pUp": float(np.mean([label_row["up"] for label_row in labs])),
            "pDown": float(np.mean([label_row["down"] for label_row in labs])),
            "meanMoveAtr": float(moves.mean()),
            "sigmaAtr": float(moves.std()),
            "meanMfeAtr": float(np.mean([label_row["mfeAtr"] for label_row in labs])),
            "meanMaeAtr": float(np.mean([label_row["maeAtr"] for label_row in labs])),
            "reversalRate": float(np.mean([label_row["rev"] for label_row in labs])),
            "continuationRate": float(np.mean([label_row["cont"] for label_row in labs])),
            "n": len(labs),
        }
    baseline["ALL"] = pooled
    return baseline


# ─── GBT training ───────────────────────────────────────────────────────────

LGBM_PARAMS = {
    "objective": None,  # set per target
    "learning_rate": 0.05,
    "num_leaves": 15,
    "max_depth": 5,
    "min_data_in_leaf": 80,
    "feature_fraction": 0.85,
    "bagging_fraction": 0.85,
    "bagging_freq": 1,
    "lambda_l2": 1.0,
    "verbosity": -1,
    "seed": 20261225,
    "num_threads": 2,  # VPS-tier budget (2 vCPU)
}


def train_target(features, y, target: str):
    if lgb is None:
        raise RuntimeError("lightgbm not installed in this environment")
    params = dict(LGBM_PARAMS)
    if target in ("up", "down", "rev", "cont"):
        params["objective"] = "binary"
        params["metric"] = "binary_logloss"
    else:
        params["objective"] = "regression"
        params["metric"] = "l1"
    dtrain = lgb.Dataset(features, label=y)
    model = lgb.train(params, dtrain, num_boost_round=120)
    return model


def export_gbt(model, feature_names: list[str], horizon: int, target: str,
               calibration: list[dict], train_window: dict, val_window: dict,
               out_path: Path, metrics: dict) -> None:
    dump = model.dump_model()
    artifact = {
        "kind": "ati-mhpe-gbt",
        "version": f"ati-mhpe-gbt-h{horizon}-{target}-20261225",
        "trainedAt": datetime.now(UTC).isoformat(),
        "trainWindow": train_window,
        "validationWindow": val_window,
        "horizonMinutes": horizon,
        "target": target,
        "objective": "binary" if target in ("up", "down", "rev", "cont") else "regression",
        "featureNames": feature_names,
        "numTrees": model.num_trees(),
        "trees": [info["tree_structure"] for info in dump["tree_info"]],
        "metrics": metrics,
    }
    if calibration:
        artifact["calibration"] = calibration
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(artifact))


# ─── Metrics ────────────────────────────────────────────────────────────────

def brier(scores: np.ndarray, labels: np.ndarray) -> float:
    return float(np.mean((scores - labels) ** 2))


def auc(scores: np.ndarray, labels: np.ndarray) -> float:
    """Rank-based AUC (no sklearn dependency in the hot path)."""
    order = np.argsort(scores)
    ranks = np.empty_like(order, dtype=float)
    ranks[order] = np.arange(1, len(scores) + 1)
    pos = labels == 1
    n1, n0 = int(pos.sum()), int((~pos).sum())
    if n1 == 0 or n0 == 0:
        return float("nan")
    return float((ranks[pos].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


# ─── Main ───────────────────────────────────────────────────────────────────

def main() -> None:
    ap = argparse.ArgumentParser(description="IREX-ATI-001 MHPE trainer")
    ap.add_argument("--corpus-dir", required=True)
    ap.add_argument("--train-features", required=True)
    ap.add_argument("--val-features", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--train-from", required=True)
    ap.add_argument("--train-to", required=True)
    ap.add_argument("--val-from", required=True)
    ap.add_argument("--val-to", required=True)
    ap.add_argument("--embargo-minutes", type=int, default=240)
    args = ap.parse_args()

    corpus = Corpus(Path(args.corpus_dir))
    train_rows = load_feature_dump(Path(args.train_features))
    val_rows = load_feature_dump(Path(args.val_features))
    # Embargo: drop validation samples within `embargo` minutes of the train
    # window end (overlapping-horizon leakage guard, apg_train_v2 parity).
    train_end = datetime.fromisoformat(args.train_to + "T23:59:59+00:00")
    embargo_cut = train_end.timestamp() + args.embargo_minutes * 60
    val_rows = [
        r for r in val_rows
        if datetime.fromisoformat(r["observedAtISO"].replace("Z", "+00:00")).timestamp() > embargo_cut
    ]

    feature_names = sorted(train_rows[0]["features"].keys())
    print(f"train={len(train_rows)} val={len(val_rows)} (post-embargo) features={len(feature_names)}")

    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    train_window = {"from": args.train_from, "to": args.train_to}
    val_window = {"from": args.val_from, "to": args.val_to}

    # 1) Baseline empirical statistics (train window only).
    baseline = build_baseline(train_rows, corpus)
    baseline_artifact = {
        "kind": "ati-mhpe-baseline",
        "version": "ati-mhpe-baseline-20261225",
        "trainedAt": datetime.now(UTC).isoformat(),
        "trainWindow": train_window,
        "stats": baseline,
        "neutralBandAtr": NEUTRAL_BAND_ATR,
    }
    (out_dir / "baseline-stats.json").write_text(json.dumps(baseline_artifact))

    # 2) GBT heads per horizon × target + validation metrics + calibration.
    registry_metrics: dict[str, dict] = {}
    members: dict[str, str] = {}
    for h in HORIZONS:
        # Build train/val matrices for this horizon.
        xtr, rows_tr = [], []
        for r in train_rows:
            lab = corpus.labels_for(r["instrument"], r["decisionBarISO"], r["atr15"], h)
            if lab is not None:
                xtr.append([r["features"].get(n, 0.0) for n in feature_names])
                rows_tr.append((r, lab))
        xval, rows_val = [], []
        for r in val_rows:
            lab = corpus.labels_for(r["instrument"], r["decisionBarISO"], r["atr15"], h)
            if lab is not None:
                xval.append([r["features"].get(n, 0.0) for n in feature_names])
                rows_val.append((r, lab))
        if len(xtr) < 500 or len(xval) < 100:
            print(f"h={h}: insufficient data (train {len(xtr)}, val {len(xval)}) — skipped")
            registry_metrics[f"h{h}"] = {"skipped": True, "trainN": len(xtr), "valN": len(xval)}
            continue
        xtr, xval = np.array(xtr), np.array(xval)
        h_metrics: dict[str, dict] = {}
        for target in TARGETS:
            label_key = TARGET_LABEL_KEY[target]
            ytr = np.array([lab[label_key] for _, lab in rows_tr])
            yval = np.array([lab[label_key] for _, lab in rows_val])
            model = train_target(xtr, ytr, target)
            raw = model.predict(xval)
            if target in ("up", "down", "rev", "cont"):
                cal = fit_isotonic(raw, yval)
                from math import isnan
                cal_scores = np.array([
                    _apply_steps(cal, s) for s in raw
                ]) if cal else raw
                base_rate = float(yval.mean())
                h_metrics[target] = {
                    "valAuc": None if isnan(auc(raw, yval)) else round(auc(raw, yval), 4),
                    "valBrierRaw": round(brier(raw, yval), 4),
                    "valBrierCalibrated": round(brier(cal_scores, yval), 4),
                    "baseRate": round(base_rate, 4),
                    "nVal": int(len(yval)),
                }
            else:
                mae = float(np.mean(np.abs(raw - yval)))
                const_mae = float(np.mean(np.abs(yval.mean() - yval)))
                h_metrics[target] = {
                    "valMae": round(mae, 4),
                    "valMeanBaselineMae": round(const_mae, 4),
                    "corr": round(float(np.corrcoef(raw, yval)[0, 1]), 4) if len(yval) > 2 else None,
                    "nVal": int(len(yval)),
                }
            export_gbt(
                model, feature_names, h, target,
                cal if target in ("up", "down", "rev", "cont") else [],
                train_window, val_window,
                out_dir / "gbt" / str(h) / f"{target}.json",
                h_metrics[target],
            )
        registry_metrics[f"h{h}"] = h_metrics
        print(f"h={h}: " + ", ".join(
            f"{t}={h_metrics[t].get('valAuc', h_metrics[t].get('valMae'))}" for t in TARGETS))

    # 3) Member integrity map.
    for p in sorted(out_dir.rglob("*.json")):
        rel = str(p.relative_to(out_dir))
        if rel == "registry.json":
            continue
        members[rel] = hashlib.sha256(p.read_bytes()).hexdigest()

    registry = {
        "kind": "ati-mhpe-registry",
        "version": "ati-mhpe-20261225",
        "engineVersion": ENGINE_VERSION,
        "featureSchema": FEATURE_SCHEMA,
        "trainedAt": datetime.now(UTC).isoformat(),
        "windows": {"train": train_window, "validation": val_window},
        "horizons": HORIZONS,
        "neutralBandAtr": NEUTRAL_BAND_ATR,
        "embargoMinutes": args.embargo_minutes,
        "members": members,
        "metrics": registry_metrics,
        "qualification": "SHADOW_ONLY",
    }
    (out_dir / "registry.json").write_text(json.dumps(registry, indent=2))
    print(f"bundle written to {out_dir} ({len(members)} members)")


def _apply_steps(steps: list[dict], x: float) -> float:
    if not steps:
        return x
    if x <= steps[0]["x"]:
        return steps[0]["y"]
    for s in steps[1:]:
        if x <= s["x"]:
            return s["y"]
    return steps[-1]["y"]


if __name__ == "__main__":
    main()
