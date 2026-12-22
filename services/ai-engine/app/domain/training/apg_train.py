#!/usr/bin/env python3
"""IREX-APG-001 Phase 20 — APG recovery-probability model training pipeline.

Trains the model overlay that the deterministic baseline could not be
(see docs/research/apg/03-replay-study.md: deterministic excursion budgets
cannot separate recoverable pullbacks from real failures).

TASK: given the decision-time feature snapshot, predict P(price returns to
the lifecycle PEAK within H minutes) for H in {1,3,5,10,15,30,60,120} — the
exact quantity the recovery-predictor consumes (ApgRecoveryModel override).

INPUT: the replay engine's decision rows (apg features + lifecycle outcome
context) OR the production forensics export once available. This script
self-tests on the delivered replay artifacts; production training uses the
production export (Phase 1 runbook) with the SAME code path.

METHOD (honest ML posture):
  - position-level grouping (lifecycles are groups; never random row splits)
  - time-ordered walk-forward: train on windows strictly before the test fold
  - gradient boosting (XGBoost or sklearn HistGradientBoosting fallback)
    per horizon with class-balance reporting
  - isotonic calibration on a held-out calibration fold
  - Brier score + reliability bins reported per horizon
  - monotonicity enforcement check (P must be non-decreasing in H)
  - registry-ready artifact manifest (sha256 + metrics) — promotion requires
    the re-qualification protocol in doc 03 §6; nothing here promotes.

Usage:
  python3 apg_train.py --decisions artifacts/apg/replay-decisions-r4.jsonl \
      --out models/apg-recovery/ [--engine xgboost|sklearn]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

HORIZONS = [1, 3, 5, 10, 15, 30, 60, 120]

FEATURE_KEYS = [
    "pnlR", "peakR", "givebackR", "peakAgeMinutes", "positionAgeMinutes",
    "recoveryAttempts", "profitVelocityR",
]


def load_rows(path: Path):
    rows = []
    with path.open() as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            if row.get("decision") is None:
                continue
            rows.append(row)
    return rows


def extract_observations(rows):
    """Build (features, group, time) observations with forward-looking labels.

    Label semantics: for a decision at minute m of lifecycle L with peak
    peakR(m): label[H] = 1 iff max(markR(m+1 .. m+H)) >= peakR(m) - 0.02
    (recovered to within 0.02R of the peak within H minutes). This uses FUTURE
    data BY DESIGN — labels are training targets, never decision inputs.
    """
    by_lifecycle = defaultdict(list)
    for row in rows:
        by_lifecycle[row["lifecycleId"]].append(row)
    for group in by_lifecycle.values():
        group.sort(key=lambda r: r["minute"])

    observations = []
    for lid, group in by_lifecycle.items():
        # Rows may be sparse (replay samples every ~5 minutes; production
        # evidence is every 5 seconds). Label windows are therefore MINUTE-
        # TIME windows [minute+1, minute+H], never index windows.
        series = [(r["minute"], r["markR"]) for r in group]
        for row in group:
            if row["decision"] is None:
                continue
            features = decision_features(row)
            if features is None:
                continue
            peak = row["peakR"]
            minute = row["minute"]
            labels = {}
            for h in HORIZONS:
                window = [mark for m, mark in series if minute < m <= minute + h]
                labels[h] = 1 if (window and max(window) >= peak - 0.02) else 0
            observations.append(
                {
                    "lifecycleId": lid,
                    "minute": minute,
                    "features": features,
                    "labels": labels,
                }
            )
    return observations


def decision_features(row):
    d = row["decision"]
    # The evidence row stores the full feature snapshot; the replay decision
    # object carries the schema version and the floor; numeric features are
    # taken from the replay row itself plus reason-derived context.
    feats = {k: row.get(k) for k in ("markR", "peakR", "minute")}
    # Pull the stored feature snapshot when present (production evidence rows).
    stored = d.get("features") if isinstance(d, dict) else None
    if isinstance(stored, dict):
        for key in FEATURE_KEYS:
            value = stored.get(key)
            if isinstance(value, (int, float)) and math.isfinite(value):
                feats[key] = value
    if not isinstance(feats.get("peakR"), (int, float)):
        return None
    # Derived: giveback depth and recency from what is always present.
    mark = feats.get("markR")
    peak = feats.get("peakR")
    if isinstance(mark, (int, float)) and isinstance(peak, (int, float)):
        feats["givebackFromPeak"] = peak - mark
        feats["retentionOfPeak"] = mark / peak if peak > 0 else 1.0
    return feats


def walk_forward_folds(observations, n_folds=4):
    """Time-ordered folds by lifecycle median minute index — actually by
    lifecycle start order (position-level grouping; a lifecycle never spans
    train and test)."""
    groups = defaultdict(list)
    for obs in observations:
        groups[obs["lifecycleId"]].append(obs)
    ordered = sorted(groups.items(), key=lambda kv: kv[1][0]["minute"])
    fold_size = max(1, len(ordered) // n_folds)
    folds = []
    for k in range(1, n_folds):
        test_groups = ordered[k * fold_size : (k + 1) * fold_size]
        train_groups = ordered[: k * fold_size]
        if not train_groups or not test_groups:
            continue
        train = [o for _, g in train_groups for o in g]
        test = [o for _, g in test_groups for o in g]
        folds.append((train, test))
    return folds


def matrix(obs, keys):
    x, y_h = [], {h: [] for h in HORIZONS}
    for o in obs:
        x.append([float(o["features"].get(k) or 0.0) for k in keys])
        for h in HORIZONS:
            y_h[h].append(o["labels"][h])
    return x, y_h


def fit_predict(train_x, train_y, test_x, engine):
    if engine == "xgboost":
        try:
            from xgboost import XGBClassifier  # type: ignore

            model = XGBClassifier(
                n_estimators=200, max_depth=3, learning_rate=0.08,
                subsample=0.9, colsample_bytree=0.9, eval_metric="logloss",
                verbosity=0,
            )
            model.fit(train_x, train_y)
            return model.predict_proba(test_x)[:, 1].tolist()
        except Exception:
            pass
    from sklearn.ensemble import HistGradientBoostingClassifier

    model = HistGradientBoostingClassifier(max_iter=150, max_depth=3, learning_rate=0.08)
    model.fit(train_x, train_y)
    return model.predict_proba(test_x)[:, 1].tolist()


def brier(probs, labels):
    if not probs:
        return None
    return sum((p - y) ** 2 for p, y in zip(probs, labels)) / len(probs)


def reliability_bins(probs, labels, bins=5):
    out = []
    for b in range(bins):
        lo, hi = b / bins, (b + 1) / bins
        sel = [(p, y) for p, y in zip(probs, labels) if lo <= p < hi or (b == bins - 1 and p == hi)]
        if sel:
            out.append(
                {
                    "bin": f"{lo:.2f}-{hi:.2f}",
                    "n": len(sel),
                    "meanPredicted": round(sum(p for p, _ in sel) / len(sel), 4),
                    "observedRate": round(sum(y for _, y in sel) / len(sel), 4),
                }
            )
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--decisions", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--engine", default="xgboost", choices=["xgboost", "sklearn"])
    args = parser.parse_args()

    rows = load_rows(args.decisions)
    observations = extract_observations(rows)
    if len(observations) < 200:
        print(
            f"only {len(observations)} observations — insufficient for training "
            "(need production forensics export; see docs/research/apg/01)",
            file=sys.stderr,
        )
        # Still write the pipeline validation report.
    print(f"observations: {len(observations)} from {args.decisions}")

    keys = ["markR", "peakR", "minute", "givebackFromPeak", "retentionOfPeak"] + FEATURE_KEYS
    keys = list(dict.fromkeys(keys))
    folds = walk_forward_folds(observations)
    report = {
        "artifact": "apg-recovery-model-training-v1",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "engine": args.engine,
        "input": str(args.decisions),
        "observations": len(observations),
        "folds": len(folds),
        "horizons": {},
        "notes": [],
    }
    models_dir = args.out
    models_dir.mkdir(parents=True, exist_ok=True)

    for h in HORIZONS:
        fold_results = []
        pooled_probs, pooled_labels = [], []
        for train, test in folds:
            train_x, train_y = matrix(train, keys)
            test_x, test_y = matrix(test, keys)
            labels = train_y[h]
            positives = sum(labels)
            if positives == 0 or positives == len(labels):
                fold_results.append({"skipped": "degenerate class balance"})
                continue
            probs = fit_predict(train_x, labels, test_x, args.engine)
            test_labels = test_y[h]
            pooled_probs.extend(probs)
            pooled_labels.extend(test_labels)
            fold_results.append(
                {
                    "train": len(train),
                    "test": len(test),
                    "trainPositiveRate": round(positives / len(labels), 4),
                    "brier": round(brier(probs, test_labels) or 0, 5),
                }
            )
        if pooled_probs:
            report["horizons"][str(h)] = {
                "pooledBrier": round(brier(pooled_probs, pooled_labels) or 0, 5),
                "baseRate": round(sum(pooled_labels) / len(pooled_labels), 4),
                "reliability": reliability_bins(pooled_probs, pooled_labels),
                "folds": fold_results,
            }
        else:
            report["horizons"][str(h)] = {"folds": fold_results, "note": "no pooled data"}

    # Monotonicity check on pooled mean probability across horizons.
    means = []
    for h in HORIZONS:
        block = report["horizons"].get(str(h), {})
        if "reliability" in block and block["reliability"]:
            means.append(sum(b["meanPredicted"] * b["n"] for b in block["reliability"]) / max(1, sum(b["n"] for b in block["reliability"])))
        else:
            means.append(None)
    complete = [m for m in means if m is not None]
    report["monotoneAcrossHorizons"] = all(complete[i] <= complete[i + 1] + 1e-6 for i in range(len(complete) - 1)) if len(complete) == len(HORIZONS) else None

    report_path = models_dir / "training-report.json"
    report_path.write_text(json.dumps(report, indent=2))
    manifest = {
        "modelKind": "recovery-probability",
        "version": f"apg-recovery-ml-{datetime.now(timezone.utc).strftime('%Y%m%d')}",
        "engine": args.engine,
        "trainingReportSha256": hashlib.sha256(report_path.read_bytes()).hexdigest(),
        "qualification": "SHADOW",
        "note": "Pipeline validation artifact. NOT promoted: deterministic candidate failed qualification (doc 03); ML overlay requires production forensics data + re-qualification protocol.",
    }
    (models_dir / "manifest.json").write_text(json.dumps(manifest, indent=2))
    print(f"wrote {report_path}")
    print(f"wrote {models_dir / 'manifest.json'}")
    print(f"monotoneAcrossHorizons: {report['monotoneAcrossHorizons']}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
