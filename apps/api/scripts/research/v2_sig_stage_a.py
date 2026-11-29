#!/usr/bin/env python3
"""
V2 SIG Stage A (dev-only discovery): baselines, feature-family uplift,
GBM candidates, continuous-target predictability — all under purged
chronological 6-fold CV on the dev partition. Val/test/fresh are NOT
touched here (single-shot stages run later under the frozen chain).

Pre-registration: docs/research/AI_ENGINE_V2_SIG_PREREGISTRATION_20261129.md
Promotion rule: dev uplift >= +0.02 AUC (direction) or Spearman >= 0.05
(continuous), evaluated once per pre-registered hypothesis.
"""

from __future__ import annotations

import json
import sys

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core

from sklearn.linear_model import LogisticRegression
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.impute import SimpleImputer
from sklearn.ensemble import HistGradientBoostingClassifier

DS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129/dataset"
OUT = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
PAIRS = core.SIG_PAIRS
SEED = core.SIG_SEED

PI12 = ["m1Mom", "m1Vol", "m5Mom", "m5Vol", "m5RangePos", "m5Body",
        "m15Mom", "m15Vol", "h1Mom", "h1Vol", "h4Mom", "h4Vol"]

FAMILY = {
    "FF1_structure": ["h1_lastPH", "h1_lastPL", "h1_phAge", "h1_plAge",
                      "h1_distPH", "h1_distPL", "h1_swingPos", "h1_phNear",
                      "h1_plNear", "h4_lastPH", "h4_lastPL", "h4_phAge",
                      "h4_plAge", "h4_distPH", "h4_distPL", "h4_swingPos"],
    "FF2_liquidity": ["h1_donPos", "h1_donPos55", "h4_donPos",
                      "h4_donPos55"],
    "FF3_trend": ["h1_emaSpreadZ", "h1_effRatio", "h1_adx", "h1_runLen",
                  "h4_emaSpreadZ", "h4_effRatio", "h4_runLen"],
    "FF4_volatility": ["h1_atrRatio", "h1_rvRatio", "h1_bwZ", "h1_volOfVol",
                       "h4_atrRatio", "h4_rvRatio", "h4_bwZ"],
    "FF5_cross": ["corr72_1", "corr72_2", "corr72_3", "corr72_4",
                  "corr72_5", "usdStr24", "usdStr6", "curRank",
                  "curSpread", "eurLead1", "eurLead6"],
    "FF6_session": ["hourSin", "hourCos", "sess_asia", "sess_london",
                    "sess_ny", "sess_overlap", "sess_late", "dow_0", "dow_1",
                    "dow_2", "dow_3", "dow_4", "friProx"],
    "FF7_regime": ["h1_atrRatio", "h1_effRatio"],
    "FF8_exhaustion": ["h1_rsi14", "h1_rsiSlope", "h1_distSma20Z",
                       "h4_rsi14", "h4_distSma20Z", "h1_accel", "h4_accel"],
    "FF9_event": ["evMinSinceAnchor", "evMinSinceAny", "evBursts24h"],
}

GBM_PARAMS = {
    "xgboost": dict(n_estimators=300, max_depth=4, learning_rate=0.05,
                    subsample=0.8, colsample_bytree=0.8, reg_lambda=1.0,
                    random_state=SEED, n_jobs=2, tree_method="hist"),
    "lightgbm": dict(n_estimators=300, max_depth=6, num_leaves=31,
                     learning_rate=0.05, subsample=0.8,
                     colsample_bytree=0.8, random_state=SEED, n_jobs=2),
    "catboost": dict(iterations=300, depth=6, learning_rate=0.05,
                     random_seed=SEED, verbose=0, thread_count=2),
    "histgb": dict(max_iter=300, max_depth=4, learning_rate=0.05,
                   random_state=SEED),
}


def load_pool(horizon: int):
    """Pool the six pairs' rows for one horizon, dev partition only."""
    feats, X, y, mag, part, times, pair_ids = [], [], [], [], [], [], []
    for pi, pair in enumerate(PAIRS):
        d = np.load(f"{DS}/{pair}/{pair}.npz", allow_pickle=True)
        names = list(d["features"])
        if not feats:
            feats = names
        key = f"L{horizon}_"
        ret = d[f"{key}ret"]
        pt = d[f"{key}partition"].astype(str)
        keep = np.isfinite(ret) & (pt == "dev")
        X.append(np.column_stack([d[n][keep] for n in feats]))
        y.append((ret[keep] > 0).astype(int))
        mag.append(np.abs(ret[keep]))
        times.append(d[f"{key}dec_time"][keep])
        pair_ids.append(np.full(int(keep.sum()), pi))
    return feats, np.vstack(X), np.concatenate(y), np.concatenate(mag), \
        np.concatenate(times), np.concatenate(pair_ids)


def purged_folds(times: np.ndarray, n_folds: int = 6,
                 embargo_s: int = 86400):
    """Chronological folds with a 24h embargo: fold i's validation block is
    excluded (with embargo) from every training set.

    NOTE: masks must be applied to the time-sorted order array via
    mask[order] — masking order directly with a row-position mask
    misaligns and leaks val rows into train (caught by the shuffled-label
    control, which must return ~0.5)."""
    order = np.argsort(times, kind="mergesort")
    qs = np.quantile(order, np.linspace(0, 1, n_folds + 1))
    folds = []
    for i in range(n_folds):
        lo, hi = int(qs[i]), int(qs[i + 1])
        val = order[lo:hi]
        t_lo, t_hi = times[val].min() - embargo_s, times[val].max() + embargo_s
        mask = (times < t_lo) | (times > t_hi)
        tr = order[mask[order]]
        folds.append((tr, val))
    return folds


def make_logistic(C=1.0):
    return Pipeline([
        ("imp", SimpleImputer(strategy="median")),
        ("sc", StandardScaler()),
        ("lr", LogisticRegression(C=C, max_iter=1000, random_state=SEED)),
    ])


def cv_auc(model_fn, X, y, folds, cols):
    """Mean OOF AUC across purged folds (features restricted to cols)."""
    idx = [cols.index(c) if isinstance(c, str) else c for c in cols] \
        if cols else list(range(X.shape[1]))
    Xs = X[:, idx]
    oof = np.zeros(len(y))
    for tr, va in folds:
        m = model_fn()
        m.fit(Xs[tr], y[tr])
        oof[va] = m.predict_proba(Xs[va])[:, 1]
    return core.auc_score(y, oof), oof


def main() -> int:
    horizon = int(sys.argv[1]) if len(sys.argv) > 1 else 240
    feats, X, y, mag, times, pair_ids = load_pool(horizon)
    folds = purged_folds(times)
    res = {"scenario": "SIG_STAGE_A", "horizon": horizon,
           "devRows": int(len(y)), "seed": SEED,
           "balance": float(y.mean()), "folds": 6, "embargoHours": 24}
    print(f"H={horizon} dev rows={len(y)} balance={y.mean():.3f}", flush=True)

    # B0 / B1 / B2
    b1_auc, _ = cv_auc(make_logistic, X, y, folds, PI12)
    all_sig = [c for c in feats if c not in PI12]
    b2_auc, _ = cv_auc(make_logistic, X, y, folds, PI12 + all_sig)
    res["B1_auc"] = b1_auc
    res["B2_auc"] = b2_auc
    print(f"B1 (PI-12) AUC={b1_auc:.4f}  B2 (SIG all) AUC={b2_auc:.4f}",
          flush=True)

    # feature-family ablation (H1..H5): PI12 + family vs B1
    fam = {}
    for name, cols in FAMILY.items():
        cols_ok = [c for c in cols if c in feats]
        auc, _ = cv_auc(make_logistic, X, y, folds, PI12 + cols_ok)
        fam[name] = {"auc": auc, "upliftVsB1": auc - b1_auc,
                     "nFeatures": len(cols_ok)}
        print(f"  {name}: AUC={auc:.4f} uplift={auc-b1_auc:+.4f}",
              flush=True)
    res["family"] = fam

    # GBM candidates on full SIG set (H12)
    gbm = {}
    for name, params in GBM_PARAMS.items():
        def fn(params=params):
            if name == "xgboost":
                import xgboost as xgb
                return xgb.XGBClassifier(**params)
            if name == "lightgbm":
                import lightgbm as lgb
                return lgb.LGBMClassifier(**params, verbosity=-1)
            if name == "catboost":
                from catboost import CatBoostClassifier
                return CatBoostClassifier(**params, allow_writing_files=False)
            return HistGradientBoostingClassifier(**params)
        auc, _ = cv_auc(lambda fn=fn: Pipeline([
            ("imp", SimpleImputer(strategy="median")), ("m", fn())]),
            X, y, folds, PI12 + all_sig)
        gbm[name] = {"auc": auc, "upliftVsB2": auc - b2_auc,
                     "upliftVsB1": auc - b1_auc}
        print(f"  GBM {name}: AUC={auc:.4f} vsB1={auc-b1_auc:+.4f}",
              flush=True)
    res["gbm"] = gbm

    # H6 magnitude predictability: ridge + HGB regressor on |ret|
    from sklearn.linear_model import Ridge
    from sklearn.ensemble import HistGradientBoostingRegressor
    oof_ridge = np.zeros(len(y)); oof_hgb = np.zeros(len(y))
    for tr, va in folds:
        imp = SimpleImputer(strategy="median").fit(X[tr])
        sc = StandardScaler().fit(imp.transform(X[tr]))
        r = Ridge(alpha=10.0, random_state=SEED).fit(
            sc.transform(imp.transform(X[tr])), mag[tr])
        oof_ridge[va] = r.predict(sc.transform(imp.transform(X[va])))
        g = HistGradientBoostingRegressor(max_iter=300, max_depth=4,
                                          learning_rate=0.05,
                                          random_state=SEED).fit(
            imp.transform(X[tr]), mag[tr])
        oof_hgb[va] = g.predict(imp.transform(X[va]))
    res["H6"] = {"ridge_spearman": core.spearman_score(mag, oof_ridge),
                 "hgb_spearman": core.spearman_score(mag, oof_hgb)}
    print(f"  H6 |ret| Spearman ridge={res['H6']['ridge_spearman']:+.4f} "
          f"hgb={res['H6']['hgb_spearman']:+.4f}", flush=True)

    # B2 per-pair stability (OOF AUC restricted to each pair's rows)
    oof_b2 = np.zeros(len(y))
    for tr, va in folds:
        m = make_logistic(); m.fit(X[tr], y[tr]); oof_b2[va] = \
            m.predict_proba(X[va])[:, 1]
    per_pair = {}
    for pi, pair in enumerate(PAIRS):
        msk = pair_ids == pi
        per_pair[pair] = {"rows": int(msk.sum()),
                          "auc": core.auc_score(y[msk], oof_b2[msk])}
    res["B2_perPair"] = per_pair
    print("  B2 per-pair:", {p: round(v["auc"], 3)
                              for p, v in per_pair.items()}, flush=True)

    with open(f"{OUT}/sig-stage-a-h{horizon}.json", "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", f"{OUT}/sig-stage-a-h{horizon}.json", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
