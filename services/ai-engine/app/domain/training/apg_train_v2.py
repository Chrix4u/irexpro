#!/usr/bin/env python3
"""IREX-APG-002 — Challenger model training pipeline v2 (remediation §3–§5).

Trains the APG challenger family on decision-time feature rows dumped by the
TypeScript replay engine (apg-replay-v2.ts --dump-features), which guarantees
feature parity between training and runtime by construction:

  E2  LightGBM recovery models   — one binary model per target
      (PEAK / TP / STOP / BREAKEVEN) with `logHorizon` as a monotone-
      increasing feature and `distanceR` monotone-decreasing: cumulative hit
      probabilities are non-decreasing in the horizon BY CONSTRAINT (the
      model-level monotonicity fix required by §5 — runtime rejection alone
      is insufficient; a PAV pass is applied on top as a final guarantee).
  E3  CatBoost adverse-evidence classifier — P(the trade hits its stop before
      recovering to peak/breakeven within 30 min); feeds
      adverseEvidenceProbability in the arbitration.
  E4  discrete-time hazard (survival) models — per-horizon-bin logistic
      hazards whose cumulative product is monotone BY CONSTRUCTION.
  E5  calibrated hybrid ensemble — validation-optimized blend of E2+E4 with
      isotonic stacking calibration.

PROTOCOL (§5): chronological, position-grouped (lifecycle) train/validation
split with a 240-minute embargo (no lifecycle's observation window may cross
the boundary). The FINAL TEST WINDOW is never loaded here — it is consumed
exactly once by the qualification replay (apg-replay-v2.ts) after all
calibration is frozen. Calibration (isotonic) uses the validation window only.

Inputs
  --features  features.jsonl   (apg-replay-v2 --dump-features)
  --lifecycles lifecycles.jsonl (the same lifecycles the features came from)
  --train-end ISO              e.g. 2026-10-30T21:00:00Z
  --val-end ISO                e.g. 2026-11-08T21:00:00Z  (validation ends here)
  --out DIR                    artifacts/apg/models (one subdir per challenger)

Outputs per challenger: {PEAK,TP,STOP,BREAKEVEN}.json (+taxonomy.json for E3),
manifest.json, training-report.json (metrics on validation only).
"""
from __future__ import annotations

import argparse
import json
import math
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

try:
    import lightgbm as lgb
except ImportError:  # pragma: no cover
    lgb = None
try:
    import catboost
except ImportError:  # pragma: no cover
    catboost = None
from sklearn.isotonic import IsotonicRegression
from sklearn.linear_model import LogisticRegression
from sklearn.metrics import brier_score_loss, roc_auc_score

TARGETS = ["PEAK", "TP", "STOP", "BREAKEVEN"]
DECISION_HORIZONS = [1, 3, 5, 10, 15, 30, 60, 120]
EMBARGO_MINUTES = 240
SEED = 20261222


# ─── Data loading & labels ──────────────────────────────────────────────────

def load_jsonl(path: Path):
    rows = []
    with path.open() as handle:
        for line in handle:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def lifecycle_paths(lifecycles: list[dict]) -> dict:
    """Per lifecycle: minute-indexed peak R marks and barrier hit minutes."""
    out = {}
    for lc in lifecycles:
        entry, sl, tp = lc["entryPrice"], lc["stopLoss"], lc["takeProfit"]
        risk = abs(entry - sl)
        sign = 1 if lc["direction"] == "BUY" else -1
        marks = [sign * (c["c"] - entry) / risk for c in lc["candles"]]
        highs = [sign * (c["h"] - entry) / risk for c in lc["candles"]]
        lows = [sign * (c["l"] - entry) / risk for c in lc["candles"]]
        tp_r = sign * (tp - entry) / risk
        tp_at = None
        sl_at = None
        for i, c in enumerate(lc["candles"]):
            tp_touch = c["h"] >= tp if sign == 1 else c["l"] <= tp
            sl_touch = c["l"] <= sl if sign == 1 else c["h"] >= sl
            if tp_touch and sl_touch:
                if sl_at is None:
                    sl_at = i
            elif tp_touch and tp_at is None:
                tp_at = i
            elif sl_touch and sl_at is None:
                sl_at = i
        out[lc["lifecycleId"]] = {
            "marks": marks,
            "highs": highs,
            "lows": lows,
            "tpR": tp_r,
            "tpAt": tp_at,
            "slAt": sl_at,
            "n": len(marks),
        }
    return out


def build_labels(row: dict, paths: dict) -> dict | None:
    """Labels for one decision-time row (all strictly AFTER the row minute)."""
    lc_id = row["lifecycleId"]
    m = row["minute"]
    path = paths.get(lc_id)
    if path is None:
        return None
    n = path["n"]
    later_high = path["highs"][m + 1:]
    later_low = path["lows"][m + 1:]
    later_mark = path["marks"][m + 1:]
    peak_r = row["peakR"]
    current_r = row["currentR"]

    def reached_within(series, level, horizon):
        window = series[:horizon]
        return int(any(v >= level for v in window))

    def dropped_below_within(series, level, horizon):
        window = series[:horizon]
        return int(any(v <= level for v in window))

    labels = {}
    # PEAK: price returns to the lifecycle peak (in R) within H minutes.
    for h in DECISION_HORIZONS:
        labels[f"PEAK_{h}"] = reached_within(later_high, peak_r, h) if peak_r > current_r else 1
    # TP / STOP barriers.
    for h in DECISION_HORIZONS:
        labels[f"TP_{h}"] = reached_within(later_high, path["tpR"], h)
        labels[f"STOP_{h}"] = dropped_below_within(later_low, -1.0, h)
    # BREAKEVEN.
    for h in DECISION_HORIZONS:
        labels[f"BREAKEVEN_{h}"] = reached_within(later_high, 0.0, h)
    # Adverse-evidence label (E3): stop hit before any recovery to BE within 30.
    stop_before_recover = 0
    for i in range(min(30, len(later_low))):
        if later_low[i] <= -1.0:
            stop_before_recover = 1
            break
        if later_high[i] >= 0.0:
            stop_before_recover = 0
            break
    labels["ADVERSE_EVIDENCE"] = stop_before_recover
    return labels


# ─── Chronological position-grouped split with embargo ─────────────────────

def split_rows(rows: list[dict], train_end: datetime, val_end: datetime):
    train, val, post = [], [], []
    for row in rows:
        opened = datetime.fromisoformat(row["openedAtISO"].replace("Z", "+00:00"))
        if opened <= train_end - timedelta(minutes=EMBARGO_MINUTES):
            train.append(row)
        elif opened <= val_end - timedelta(minutes=EMBARGO_MINUTES):
            val.append(row)
        else:
            post.append(row)
    return train, val, post


def horizon_rows(rows: list[dict], paths: dict, target: str, horizons: list[int]):
    """Expand decision rows into (flat features, label) samples, one per
    (row, horizon) with logHorizon set accordingly.

    distanceR is PER-TARGET (matches the runtime adapter, which feeds the
    target-specific distance at inference — the APG-002 train/serve skew
    fix): PEAK = peak - current, TP = tp - current, STOP = current - stop,
    BREAKEVEN = max(0, -current)."""
    X, y, groups = [], [], []
    for row in rows:
        labels = build_labels(row, paths)
        if labels is None:
            continue
        path = paths.get(row["lifecycleId"])
        if path is None:
            continue
        peak_r, current_r = row["peakR"], row["currentR"]
        tp_r = path["tpR"]
        if target == "PEAK":
            dist = max(0.01, peak_r - current_r)
        elif target == "TP":
            dist = max(0.01, tp_r - current_r)
        elif target == "STOP":
            dist = max(0.01, current_r + 1.0)
        else:
            dist = max(0.01, -current_r) if current_r < 0 else 0.01
        flat = dict(row["flat"])
        flat["distanceR"] = dist
        flat["logHorizon"] = 0.0
        base = {k: v for k, v in flat.items() if k != "logHorizon"}
        for h in horizons:
            x = dict(base)
            x["logHorizon"] = math.log(h)
            X.append(x)
            y.append(labels[f"{target}_{h}"])
            groups.append(row["lifecycleId"])
    return X, np.array(y, dtype=int), groups


def flat_matrix(X: list[dict], feature_names: list[str]) -> np.ndarray:
    return np.array([[row.get(name, 0.0) for name in feature_names] for row in X], dtype=float)


# ─── Artifact exporters ─────────────────────────────────────────────────────

def export_lgbm_artifact(model, feature_names: list[str], target: str, calibration_steps,
                         train_window, val_window, out_path: Path, metrics: dict):
    dump = model.dump_model()
    artifact = {
        "kind": "lgbm-recovery",
        "version": f"apg-e2-lgbm-{target.lower()}-20261222",
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "trainWindow": train_window,
        "validationWindow": val_window,
        "featureNames": feature_names,
        "objective": "binary",
        "numTrees": model.num_trees(),
        "learningRate": model.params.get("learning_rate", 0.05),
        "trees": [info["tree_structure"] for info in dump["tree_info"]],
        "monotoneConstraints": dump.get("monotone_constraints", ""),
        "calibration": {target: calibration_steps},
        "metrics": metrics,
    }
    out_path.write_text(json.dumps(artifact))
    return artifact


def export_hazard_artifact(spec: dict, feature_names: list[str], target: str,
                           train_window, val_window, out_path: Path, metrics: dict):
    artifact = {
        "kind": "hazard-survival",
        "version": f"apg-e4-hazard-{target.lower()}-20261222",
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "trainWindow": train_window,
        "validationWindow": val_window,
        "featureNames": feature_names,
        "hazard": spec,
        "metrics": metrics,
    }
    out_path.write_text(json.dumps(artifact))
    return artifact


def export_ensemble_artifact(members: list[dict], feature_names: list[str], target: str,
                             calibration_steps, train_window, val_window, out_path: Path, metrics: dict):
    artifact = {
        "kind": "ensemble-hybrid",
        "version": f"apg-e5-ensemble-{target.lower()}-20261222",
        "trainedAt": datetime.now(timezone.utc).isoformat(),
        "trainWindow": train_window,
        "validationWindow": val_window,
        "featureNames": feature_names,
        "members": members,
        "calibration": {target: calibration_steps},
        "metrics": metrics,
    }
    out_path.write_text(json.dumps(artifact))
    return artifact


def isotonic_steps(iso: IsotonicRegression) -> list[dict]:
    xs = np.asarray(iso.X_thresholds_, dtype=float).tolist()
    ys = np.asarray(iso.y_thresholds_, dtype=float).tolist()
    return [{"x": x, "y": y} for x, y in zip(xs, ys)]


def pav_monotone(probs_by_h: dict[int, float]) -> dict[int, float]:
    """PAV (increasing) across horizons — the final model-level guarantee."""
    hs = sorted(probs_by_h)
    vals = [probs_by_h[h] for h in hs]
    # block = [sum, remaining, size]: the average must divide by the block's
    # ORIGINAL size, not the remaining count (distribution bug, 2026-12-22).
    blocks = [[v, 1, 1] for v in vals]
    i = 0
    while i < len(blocks) - 1:
        if blocks[i][0] / blocks[i][2] > blocks[i + 1][0] / blocks[i + 1][2] + 1e-12:
            blocks[i][0] += blocks[i + 1][0]
            blocks[i][1] += blocks[i + 1][1]
            blocks[i][2] += blocks[i + 1][2]
            blocks.pop(i + 1)
            if i > 0:
                i -= 1
        else:
            i += 1
    out = {}
    bi = 0
    for h, _ in zip(hs, vals):
        out[h] = blocks[bi][0] / blocks[bi][2]
        blocks[bi][1] -= 1
        if blocks[bi][1] == 0:
            bi += 1
    return out


def count_monotone_violations(curves: list[dict[int, float]]) -> int:
    violations = 0
    for curve in curves:
        hs = sorted(curve)
        for a, b in zip(hs, hs[1:]):
            if curve[b] < curve[a] - 1e-9:
                violations += 1
    return violations


# ─── Hazard model (E4) ──────────────────────────────────────────────────────

def train_hazard(rows: list[dict], paths: dict, target: str, feature_names: list[str],
                 boundaries: list[int]):
    """Discrete-time hazard: for bin k = (boundaries[k], boundaries[k+1]],
    at-risk = target not reached at boundaries[k] minutes after the decision,
    event = reached within the bin. Per-bin logistic on the flat features
    (logHorizon EXCLUDED — time lives in the bin structure)."""
    bin_features = [f for f in feature_names if f != "logHorizon"]
    bins = []
    n_bins = len(boundaries) - 1
    bin_event_counts = []
    for k in range(n_bins):
        X_bin, y_bin = [], []
        for row in rows:
            labels = build_labels(row, paths)
            if labels is None:
                continue
            path = paths.get(row["lifecycleId"])
            if path is None:
                continue
            reached_before = 1 if k == 0 else labels.get(f"{target}_{boundaries[k]}", 0)
            if reached_before:
                continue  # not at risk
            event = labels.get(f"{target}_{boundaries[k + 1]}", 0)
            peak_r, current_r = row["peakR"], row["currentR"]
            tp_r = path["tpR"]
            if target == "PEAK":
                dist = max(0.01, peak_r - current_r)
            elif target == "TP":
                dist = max(0.01, tp_r - current_r)
            elif target == "STOP":
                dist = max(0.01, current_r + 1.0)
            else:
                dist = max(0.01, -current_r) if current_r < 0 else 0.01
            base = {name: row["flat"].get(name, 0.0) for name in bin_features}
            base["distanceR"] = dist
            X_bin.append(base)
            y_bin.append(event)
        if len(y_bin) < 30 or sum(y_bin) < 8:
            bins.append({"intercept": -3.0, "weights": {}})
            bin_event_counts.append({"bin": k, "n": len(y_bin), "events": int(sum(y_bin)), "fitted": False})
            continue
        X = flat_matrix(X_bin, bin_features)
        clf = LogisticRegression(max_iter=4000, C=0.5, solver="lbfgs")
        clf.fit(X, np.array(y_bin))
        bins.append({
            "intercept": float(clf.intercept_[0]),
            "weights": {name: float(w) for name, w in zip(bin_features, clf.coef_[0])},
        })
        bin_event_counts.append({"bin": k, "n": len(y_bin), "events": int(sum(y_bin)), "fitted": True})
    return {"boundaries": boundaries, "bins": bins}, bin_features, bin_event_counts


def hazard_predict(spec: dict, X: list[dict], horizons: list[int]) -> dict[int, list[float]]:
    """Predict cumulative hit probability per horizon for each row."""
    preds: dict[int, list[float]] = {h: [] for h in horizons}
    bins = spec["bins"]
    boundaries = spec["boundaries"]
    for row in X:
        survival = 1.0
        cumulative: dict[int, float] = {}
        for k, bin_spec in enumerate(bins):
            z = bin_spec["intercept"] + sum(
                w * row.get(name, 0.0) for name, w in bin_spec["weights"].items()
            )
            hazard = 1 / (1 + math.exp(-max(-30, min(30, z))))
            survival *= 1 - hazard
            cumulative[boundaries[k + 1]] = 1 - survival
        for h in horizons:
            # nearest boundary >= h (conservative: previous boundary if none)
            eligible = [b for b in boundaries if b >= h]
            preds[h].append(cumulative[eligible[0]] if eligible else cumulative[boundaries[-1]])
    return preds


# ─── Main ───────────────────────────────────────────────────────────────────

def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--features", required=True)
    parser.add_argument("--lifecycles", required=True)
    parser.add_argument("--train-end", default="2026-10-30T21:00:00Z")
    parser.add_argument("--val-end", default="2026-11-08T21:00:00Z")
    parser.add_argument("--out", default="artifacts/apg/models")
    parser.add_argument("--quick", action="store_true", help="smaller models for smoke runs")
    args = parser.parse_args()

    if lgb is None:
        print("lightgbm not installed", file=sys.stderr)
        return 2
    if catboost is None:
        print("catboost not installed", file=sys.stderr)
        return 2

    feature_rows = load_jsonl(Path(args.features))
    lifecycles = load_jsonl(Path(args.lifecycles))
    paths = lifecycle_paths(lifecycles)

    train_end = datetime.fromisoformat(args.train_end.replace("Z", "+00:00"))
    val_end = datetime.fromisoformat(args.val_end.replace("Z", "+00:00"))
    train_rows, val_rows, post_rows = split_rows(feature_rows, train_end, val_end)
    print(f"rows: train={len(train_rows)} val={len(val_rows)} post(frozen)={len(post_rows)}")
    if len(post_rows) > 0:
        print("NOTE: post-validation rows are NOT used for training or calibration.")

    # Canonical feature order (must match apgModelFeatureRow in model-adapters.ts).
    feature_names = [k for k in feature_rows[0]["flat"].keys()]
    if "logHorizon" in feature_names:
        feature_names.remove("logHorizon")
    feature_names = feature_names + ["logHorizon"]

    out_root = Path(args.out)
    out_root.mkdir(parents=True, exist_ok=True)
    report: dict = {
        "protocol": {
            "trainEnd": args.train_end,
            "valEnd": args.val_end,
            "embargoMinutes": EMBARGO_MINUTES,
            "positionGrouped": True,
            "calibration": "isotonic on validation only",
            "finalTestPolicy": "frozen OOS consumed once by apg-replay-v2 after this run",
        },
        "targets": {},
    }

    lgbm_params = {
        "objective": "binary",
        "learning_rate": 0.05,
        "num_leaves": 15,
        "min_data_in_leaf": 40,
        "feature_fraction": 0.8,
        "bagging_fraction": 0.8,
        "bagging_freq": 1,
        "lambda_l2": 5.0,
        "seed": SEED,
        "verbose": -1,
    }
    if args.quick:
        lgbm_params["num_leaves"] = 7
        lgbm_params["min_data_in_leaf"] = 20

    # Monotone constraints: logHorizon increasing, distanceR decreasing.
    mono = [0] * len(feature_names)
    mono[feature_names.index("logHorizon")] = 1
    mono[feature_names.index("distanceR")] = -1
    lgbm_params["monotone_constraints"] = mono

    e2_dir = out_root / "apg-e2"
    e4_dir = out_root / "apg-e4"
    e5_dir = out_root / "apg-e5"
    e3_dir = out_root / "apg-e3"
    for d in (e2_dir, e3_dir, e4_dir, e5_dir):
        d.mkdir(parents=True, exist_ok=True)

    train_window = {"from": min(r["openedAtISO"] for r in train_rows), "to": args.train_end}
    val_window = {"from": args.train_end, "to": args.val_end}

    # ── E2 + E4 + E5 per target ────────────────────────────────────────────
    val_curves_by_target: dict[str, list[dict[int, float]]] = {}
    for target in TARGETS:
        print(f"\n=== target {target} ===")
        Xtr, ytr, _ = horizon_rows(train_rows, paths, target, DECISION_HORIZONS)
        Xva, yva, _ = horizon_rows(val_rows, paths, target, DECISION_HORIZONS)
        print(f"train samples={len(ytr)} pos={ytr.sum()} ({ytr.mean():.1%}) | "
              f"val samples={len(yva)} pos={yva.sum()} ({yva.mean():.1%})")
        if len(ytr) < 200 or yva.sum() < 5:
            print("insufficient data — skipped")
            report["targets"][target] = {"status": "SKIPPED_INSUFFICIENT_DATA"}
            continue

        Atr = flat_matrix(Xtr, feature_names)
        Ava = flat_matrix(Xva, feature_names)

        # E2: LightGBM with monotone constraints.
        model = lgb.train(
            lgbm_params,
            lgb.Dataset(Atr, label=ytr),
            num_boost_round=400 if not args.quick else 100,
            valid_sets=[lgb.Dataset(Ava, label=yva)],
            callbacks=[lgb.early_stopping(40, verbose=False), lgb.log_evaluation(0)],
        )
        pva_raw = model.predict(Ava, num_iteration=model.best_iteration or None)
        auc = roc_auc_score(yva, pva_raw)
        brier_raw = brier_score_loss(yva, pva_raw)
        # Isotonic calibration on validation.
        iso = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
        iso.fit(pva_raw, yva)
        pva_cal = iso.predict(pva_raw)
        brier_cal = brier_score_loss(yva, pva_cal)
        # Monotonicity violations across horizons (per validation row).
        curves_raw = [{} for _ in range(len(val_rows) * 0 + 1)]  # placeholder
        # Build per-(row) horizon curves for violation counting.
        curves: list[dict[int, float]] = []
        idx = 0
        for row in val_rows:
            curve: dict[int, float] = {}
            for h in DECISION_HORIZONS:
                curve[h] = float(pva_cal[idx])
                idx += 1
            curves.append(curve)
        violations_raw = count_monotone_violations(curves)
        curves_pav = [pav_monotone(c) for c in curves]
        violations_pav = count_monotone_violations(curves_pav)
        print(f"E2 lgbm: AUC={auc:.3f} brier raw={brier_raw:.4f} cal={brier_cal:.4f} "
              f"monoViolations raw={violations_raw} afterPAV={violations_pav}")

        export_lgbm_artifact(
            model, feature_names, target, isotonic_steps(iso), train_window, val_window,
            e2_dir / f"{target}.json",
            {"valAuc": round(auc, 4), "valBrierRaw": round(brier_raw, 4),
             "valBrierCalibrated": round(brier_cal, 4),
             "monoViolationsRaw": violations_raw, "monoViolationsAfterPav": violations_pav,
             "bestIteration": model.best_iteration},
        )
        val_curves_by_target[target] = curves

        # E4: discrete-time hazard (monotone by construction).
        spec, bin_features, bin_counts = train_hazard(
            train_rows, paths, target, feature_names, [0] + DECISION_HORIZONS
        )
        # Validation predictions per horizon.
        Xva_rows = []
        for row in val_rows:
            Xva_rows.append({name: row["flat"].get(name, 0.0) for name in bin_features})
        hz_preds = hazard_predict(spec, Xva_rows, DECISION_HORIZONS)
        # Align with labels: expand labels per horizon.
        yva_by_h: dict[int, np.ndarray] = {}
        for h in DECISION_HORIZONS:
            ys = []
            for row in val_rows:
                labels = build_labels(row, paths)
                ys.append(labels.get(f"{target}_{h}", 0))
            yva_by_h[h] = np.array(ys)
        h30 = 30 if 30 in DECISION_HORIZONS else DECISION_HORIZONS[-1]
        auc_h = roc_auc_score(yva_by_h[h30], np.array(hz_preds[h30]))
        brier_h = brier_score_loss(yva_by_h[h30], np.array(hz_preds[h30]))
        print(f"E4 hazard: AUC@30m={auc_h:.3f} brier@30m={brier_h:.4f}")
        export_hazard_artifact(
            spec, feature_names, target, train_window, val_window,
            e4_dir / f"{target}.json",
            {"valAuc30m": round(auc_h, 4), "valBrier30m": round(brier_h, 4),
             "binEventCounts": bin_counts},
        )

        # E5: blend E2+E4 on validation (weight grid), then stacking isotonic.
        best = None
        e2_curve_vals = []  # aligned per (row, horizon)
        for curve in curves:
            for h in DECISION_HORIZONS:
                e2_curve_vals.append(curve[h])
        h4_flat = []
        for row_i in range(len(val_rows)):
            for h in DECISION_HORIZONS:
                h4_flat.append(hz_preds[h][row_i])
        for w in [0.0, 0.25, 0.5, 0.75, 1.0]:
            blend = np.array([w * a + (1 - w) * b for a, b in zip(e2_curve_vals, h4_flat)])
            loss = brier_score_loss(yva, blend)
            if best is None or loss < best[1]:
                best = (w, loss, blend)
        w_best, blend_brier, blend_raw = best
        iso_stack = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
        iso_stack.fit(blend_raw, yva)
        blend_cal = iso_stack.predict(blend_raw)
        brier_stack = brier_score_loss(yva, blend_cal)
        auc_stack = roc_auc_score(yva, blend_cal)
        print(f"E5 ensemble: wE2={w_best:.2f} brier={blend_brier:.4f} stacked={brier_stack:.4f} "
              f"AUC={auc_stack:.3f}")
        export_ensemble_artifact(
            [
                {"kind": "lgbm-recovery", "weight": w_best, "path": f"../apg-e2/{target}.json"},
                {"kind": "hazard-survival", "weight": 1 - w_best, "path": f"../apg-e4/{target}.json"},
            ],
            feature_names, target, isotonic_steps(iso_stack), train_window, val_window,
            e5_dir / f"{target}.json",
            {"wE2": w_best, "valBrierBlend": round(blend_brier, 4),
             "valBrierStacked": round(brier_stack, 4), "valAucStacked": round(auc_stack, 4)},
        )

        report["targets"][target] = {
            "trainSamples": int(len(ytr)),
            "valSamples": int(len(yva)),
            "valPositiveRate": round(float(yva.mean()), 4),
            "e2": {"valAuc": round(float(auc), 4), "valBrierCalibrated": round(float(brier_cal), 4),
                   "monoViolationsRaw": violations_raw, "monoViolationsAfterPav": violations_pav},
            "e4": {"valAuc30m": round(float(auc_h), 4), "valBrier30m": round(float(brier_h), 4)},
            "e5": {"wE2": w_best, "valBrierStacked": round(float(brier_stack), 4),
                   "valAucStacked": round(float(auc_stack), 4)},
        }

    # ── E3: CatBoost adverse-evidence classifier ────────────────────────────
    print("\n=== E3 catboost adverse evidence ===")
    Xtr3, ytr3 = [], []
    Xva3, yva3 = [], []
    for rows, Xs, ys in ((train_rows, Xtr3, ytr3), (val_rows, Xva3, yva3)):
        for row in rows:
            labels = build_labels(row, paths)
            if labels is None:
                continue
            flat = {k: v for k, v in row["flat"].items() if k != "logHorizon"}
            Xs.append(flat)
            ys.append(labels["ADVERSE_EVIDENCE"])
    ytr3 = np.array(ytr3)
    yva3 = np.array(yva3)
    base_features = [f for f in feature_names if f != "logHorizon"]
    if len(ytr3) > 200 and ytr3.sum() >= 10 and yva3.sum() >= 5:
        Atr3 = flat_matrix(Xtr3, base_features)
        Ava3 = flat_matrix(Xva3, base_features)
        cb = catboost.CatBoostClassifier(
            iterations=300 if not args.quick else 80,
            depth=5,
            learning_rate=0.06,
            l2_leaf_reg=6.0,
            loss_function="Logloss",
            random_seed=SEED,
            verbose=False,
        )
        cb.fit(Atr3, ytr3, eval_set=(Ava3, yva3), early_stopping_rounds=40)
        p3 = cb.predict_proba(Ava3)[:, 1]
        auc3 = roc_auc_score(yva3, p3)
        iso3 = IsotonicRegression(out_of_bounds="clip", y_min=0.0, y_max=1.0)
        iso3.fit(p3, yva3)
        p3c = iso3.predict(p3)
        brier3 = brier_score_loss(yva3, p3c)
        print(f"E3: AUC={auc3:.3f} brier={brier3:.4f} posRate val={yva3.mean():.2%}")
        cb.save_model(str(e3_dir / "_cb_native.json"), format="json")
        native = json.loads((e3_dir / "_cb_native.json").read_text())
        artifact = {
            "kind": "catboost-taxonomy",
            "version": "apg-e3-catboost-adverse-20261222",
            "trainedAt": datetime.now(timezone.utc).isoformat(),
            "trainWindow": train_window,
            "validationWindow": val_window,
            "featureNames": base_features,
            "classNames": ["ADVERSE", "NOT_ADVERSE"],
            "catboost": {
                "features_info": native.get("features_info"),
                "oblivious_trees": native.get("oblivious_trees"),
                "scale_and_bias": native.get("scale_and_bias"),
            },
            "calibration": {"ADVERSE": isotonic_steps(iso3)},
            "metrics": {"valAuc": round(float(auc3), 4), "valBrierCalibrated": round(float(brier3), 4)},
        }
        (e3_dir / "taxonomy.json").write_text(json.dumps(artifact))
        (e3_dir / "_cb_native.json").unlink()
        # NOTE: runtime calibration for taxonomy: the TS adapter applies the
        # raw sigmoid; the isotonic map is recorded here for the qualification
        # study's calibration report (the ensemble E5 covers calibrated use).
        report["adverseEvidence"] = {
            "trainSamples": int(len(ytr3)),
            "valSamples": int(len(yva3)),
            "valPositiveRate": round(float(yva3.mean()), 4),
            "valAuc": round(float(auc3), 4),
            "valBrierCalibrated": round(float(brier3), 4),
        }
    else:
        print("E3 skipped: insufficient adverse-evidence labels")
        report["adverseEvidence"] = {"status": "SKIPPED_INSUFFICIENT_DATA"}

    # Manifests.
    for name, d in (("apg-e2", e2_dir), ("apg-e3", e3_dir), ("apg-e4", e4_dir), ("apg-e5", e5_dir)):
        manifest = {
            "challenger": name,
            "irex": "IREX-APG-002",
            "operatingMode": "SHADOW",
            "featureSchema": "apg-features-v2",
            "trainedAt": datetime.now(timezone.utc).isoformat(),
            "trainWindow": train_window,
            "validationWindow": val_window,
        }
        (d / "manifest.json").write_text(json.dumps(manifest, indent=2))
    (out_root / "training-report.json").write_text(json.dumps(report, indent=2))
    print(f"\nartifacts -> {out_root}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
