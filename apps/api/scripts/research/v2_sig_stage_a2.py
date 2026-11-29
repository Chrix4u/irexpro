#!/usr/bin/env python3
"""
V2 SIG Stage A-2 (dev-only): the beyond-binary hypothesis family on dev
with the same fixed purged folds:
  H7  P(TP before SL) predictability   (AUC among decided rows)
  H8  MFE / MAE predictability         (Spearman)
  H9  holding-duration predictability  (Spearman on log duration)
  H10 after-cost return predictability (Spearman + sign-rule trades)
Targets use the barrier grid (1.0, 1.0) unless stated. All models fixed
(logistic / ridge / HGB), seeds 20261129, no threshold search.
"""

from __future__ import annotations

import json
import sys

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_sig_stage_a as A

from sklearn.impute import SimpleImputer
from sklearn.linear_model import LogisticRegression, Ridge
from sklearn.pipeline import Pipeline
from sklearn.preprocessing import StandardScaler
from sklearn.ensemble import HistGradientBoostingRegressor, \
    HistGradientBoostingClassifier

OUT = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"


def load_full(horizon: int):
    """Like A.load_pool but returns extra label columns for H7-H10."""
    feats, X, ydir, mag, times, pid = A.load_pool(horizon)
    cols = {"hit": [], "mfe": [], "mae": [], "dur": [], "dec_close": [],
            "out_close": [], "avail": [], "dirLong": [], "atr": [],
            "pair": []}
    for pi, pair in enumerate(A.PAIRS):
        d = np.load(f"{A.DS}/{pair}/{pair}.npz", allow_pickle=True)
        key = f"L{horizon}_"
        ret = d[f"{key}ret"]
        pt = d[f"{key}partition"].astype(str)
        keep = np.isfinite(ret) & (pt == "dev")
        for name, arr in [("hit", d[f"{key}hit_1.0_1.0"]),
                          ("mfe", d[f"{key}mfeATR"]),
                          ("mae", d[f"{key}maeATR"]),
                          ("dur", d[f"{key}dur_1.0_1.0"]),
                          ("dec_close", d[f"{key}dec_close"]),
                          ("out_close", d[f"{key}out_close"]),
                          ("avail", d[f"{key}avail_time"]),
                          ("dirLong", d[f"{key}dirLong"]),
                          ("atr", d["atr24h"])]:
            cols[name].append(arr[keep])
        cols["pair"].append(np.full(int(keep.sum()), pi))
    return feats, X, mag, times, pid, {k: np.concatenate(v)
                                       for k, v in cols.items()}


def oof_model(model_fn, X, target, folds, classifier: bool):
    oof = np.zeros(len(target))
    for tr, va in folds:
        imp = SimpleImputer(strategy="median").fit(X[tr])
        if classifier:
            m = Pipeline([("sc", StandardScaler()),
                          ("m", model_fn())])
            m.fit(imp.transform(X[tr]), target[tr])
            oof[va] = m.predict_proba(imp.transform(X[va]))[:, 1]
        else:
            m = model_fn()
            m.fit(imp.transform(X[tr]), target[tr])
            oof[va] = m.predict(imp.transform(X[va]))
    return oof


def main() -> int:
    horizon = int(sys.argv[1]) if len(sys.argv) > 1 else 240
    feats, X, mag, times, pid, lab = load_full(horizon)
    folds = A.purged_folds(times)
    allcols = list(range(X.shape[1]))
    res = {"scenario": "SIG_STAGE_A2", "horizon": horizon,
           "devRows": int(len(mag)), "seed": core.SIG_SEED}

    decided = lab["hit"] != 0
    tp = (lab["hit"] == 1).astype(int)

    # H7 — barrier outcome predictability (logistic + HGB)
    oof_l = oof_model(A.make_logistic, X[decided], tp[decided], _fold_sub(
        folds, decided), True)
    oof_g = oof_model(lambda: HistGradientBoostingClassifier(
        max_iter=300, max_depth=4, learning_rate=0.05,
        random_state=core.SIG_SEED), X[decided], tp[decided],
        _fold_sub(folds, decided), True)
    res["H7"] = {
        "logistic_auc": core.auc_score(tp[decided], oof_l),
        "hgb_auc": core.auc_score(tp[decided], oof_g),
        "nDecided": int(decided.sum())}
    print(f"H7 P(TP-first) AUC logistic="
          f"{res['H7']['logistic_auc']:.4f} hgb={res['H7']['hgb_auc']:.4f}",
          flush=True)

    # H8 — MFE / MAE
    for tag, target in [("mfe", lab["mfe"]), ("mae", lab["mae"])]:
        ok = np.isfinite(target)
        oof_r = oof_model(lambda: Ridge(alpha=10.0,
                                        random_state=core.SIG_SEED),
                          X[ok], target[ok], _fold_sub(folds, ok), False)
        oof_g = oof_model(lambda: HistGradientBoostingRegressor(
            max_iter=300, max_depth=4, learning_rate=0.05,
            random_state=core.SIG_SEED), X[ok], target[ok],
            _fold_sub(folds, ok), False)
        res.setdefault("H8", {})[tag] = {
            "ridge_spearman": core.spearman_score(target[ok], oof_r),
            "hgb_spearman": core.spearman_score(target[ok], oof_g),
            "n": int(ok.sum())}
        print(f"H8 {tag}: ridge={res['H8'][tag]['ridge_spearman']:+.4f} "
              f"hgb={res['H8'][tag]['hgb_spearman']:+.4f}", flush=True)

    # H9 — log duration among decided rows
    dur = lab["dur"][decided]
    ok = np.isfinite(dur) & (dur > 0)
    ldur = np.log(dur[ok])
    folds_dur = _fold_sub(_fold_sub(folds, decided), ok)
    oof_r = oof_model(lambda: Ridge(alpha=10.0, random_state=core.SIG_SEED),
                      X[decided][ok], ldur, folds_dur, False)
    oof_g = oof_model(lambda: HistGradientBoostingRegressor(
        max_iter=300, max_depth=4, learning_rate=0.05,
        random_state=core.SIG_SEED), X[decided][ok], ldur, folds_dur,
        False)
    res["H9"] = {"ridge_spearman": core.spearman_score(ldur, oof_r),
                 "hgb_spearman": core.spearman_score(ldur, oof_g),
                 "n": int(ok.sum())}
    print(f"H9 log-duration: ridge={res['H9']['ridge_spearman']:+.4f} "
          f"hgb={res['H9']['hgb_spearman']:+.4f}", flush=True)

    # H10 — after-cost signed return (continuation rule, base RT cost)
    pair_of = pid
    rc = np.full(len(mag), np.nan)
    for pi, pair in enumerate(A.PAIRS):
        m = pair_of == pi
        pip = core.SIG_PIP_SIZE[pair]
        dec_t = times[m]
        gross_pips = (lab["out_close"][m] - lab["dec_close"][m]) / pip \
            * np.where(lab["dirLong"][m], 1.0, -1.0)
        cost = np.array([core.pepperstone_cost_pips(
            pair, float(lab["dec_close"][m][i]),
            float(lab["avail"][m][i] - dec_t[i]))["roundTripPips"]
            for i in range(len(dec_t))])
        atr = lab["atr"][m]
        rc[m] = (gross_pips - cost) / (atr / pip)
    ok = np.isfinite(rc)
    oof_r = oof_model(lambda: Ridge(alpha=10.0, random_state=core.SIG_SEED),
                      X[ok], rc[ok], _fold_sub(folds, ok), False)
    oof_g = oof_model(lambda: HistGradientBoostingRegressor(
        max_iter=300, max_depth=4, learning_rate=0.05,
        random_state=core.SIG_SEED), X[ok], rc[ok],
        _fold_sub(folds, ok), False)
    res["H10"] = {"ridge_spearman": core.spearman_score(rc[ok], oof_r),
                  "hgb_spearman": core.spearman_score(rc[ok], oof_g),
                  "signRule_trades": int(ok.sum()),
                  "signRule_meanR": float(np.mean(rc[ok])),
                  "signRule_predPos_meanR": float(
                      np.mean(rc[ok][oof_g > 0])),
                  "signRule_predPos_n": int((oof_g > 0).sum())}
    print(f"H10 after-cost R: ridge={res['H10']['ridge_spearman']:+.4f} "
          f"hgb={res['H10']['hgb_spearman']:+.4f} | "
          f"all-trade meanR={res['H10']['signRule_meanR']:+.3f} | "
          f"pred>0 meanR={res['H10']['signRule_predPos_meanR']:+.3f} "
          f"(n={res['H10']['signRule_predPos_n']})", flush=True)

    with open(f"{OUT}/sig-stage-a2-h{horizon}.json", "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", f"{OUT}/sig-stage-a2-h{horizon}.json", flush=True)
    return 0


def _fold_sub(folds, mask):
    """Restrict folds to a row subset, remapped to the subset's compact
    index space (np.flatnonzero(mask) order)."""
    pos = np.flatnonzero(mask)
    remap = np.full(len(mask), -1, dtype=np.int64)
    remap[pos] = np.arange(len(pos))
    return [(remap[tr[mask[tr]]], remap[va[mask[va]]])
            for tr, va in folds]


if __name__ == "__main__":
    sys.exit(main())
