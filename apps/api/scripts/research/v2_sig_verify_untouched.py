#!/usr/bin/env python3
"""
V2 SIG untouched-data verification + simple volatility baselines.

Review findings 4 and 5 (2026-11-30):
  (4) verify the four confirmed non-directional signals on genuinely new,
      untouched market data — the 2026-04..10 window that exists in no
      partition used for any fitting, screening or threshold choice
      (dev <= 2025-03, val 2025-11..12, test 2026-01..03, fresh2 2026-11);
  (5) compare the volatility predictions against simple baselines:
      ATR-now (current 24h ATR), trailing 24h realised volatility, and
      magnitude persistence (|return over the past horizon|).

Model: the frozen Stage-B-exact recipe (HGB regressor, 111 features
excluding decTime, trained on the original dev partition, no imputation).
The models are NOT retrained on any new data — the point is to test the
frozen artifacts.

Baselines are deliberately naive: if the model does not beat them, the
"signal" is ordinary volatility persistence and a plain ATR rule would do.

Windows:
  test   2026-01..03  (campaign Stage-C window; comparability with the
                      committed artifact)
  beyond 2026-04..10  (untouched; USDCAD/USDCHF rows live in the main
                      dataset 'fresh' partition; the other four pairs are
                      evaluated from dataset-beyond-20261130 once the
                      SIG-B1 backfill restores their months)

Usage:
  python3 v2_sig_verify_untouched.py [--ds DIR] [--beyond-ds DIR]
      [--pairs USDCAD,USDCHF] [--out FILE]

Research-only. Never order authority.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core

from sklearn.ensemble import HistGradientBoostingRegressor

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
M1_DIR = os.environ.get("SIG_M1_DIR", "/home/z/my-project/data/m1")
PAIRS = core.SIG_PAIRS
SEED = core.SIG_SEED
HORIZON = 240

TARGETS = {"H6": "mag", "H8_mfe": "mfe", "H8_mae": "mae", "H9": "dur"}

W_TEST = (int(pd.Timestamp("2026-01-01T00:00:00Z").timestamp()),
          int(pd.Timestamp("2026-04-01T00:00:00Z").timestamp()))
W_BEYOND = (int(pd.Timestamp("2026-04-01T00:00:00Z").timestamp()),
            int(pd.Timestamp("2026-11-01T00:00:00Z").timestamp()))


def load_pooled(ds: str, pairs: list[str]) -> dict:
    per = {c: [] for c in ("X", "ret", "mfe", "mae", "dur", "hit",
                           "dec_time", "atr", "pair")}
    parts = []
    for pi, pair in enumerate(pairs):
        d = np.load(f"{ds}/{pair}/{pair}.npz", allow_pickle=True)
        names = [n for n in d["features"] if n != "decTime"]
        key = f"L{HORIZON}_"
        keep = np.ones(len(d[f"{key}ret"]), dtype=bool)
        per["X"].append(np.column_stack([d[n][keep] for n in names]))
        for c, src in (("ret", "ret"), ("mfe", "mfeATR"), ("mae", "maeATR"),
                       ("dur", "dur_1.0_1.0"), ("hit", "hit_1.0_1.0"),
                       ("dec_time", "dec_time")):
            per[c].append(d[f"{key}{src}"][keep])
        per["atr"].append(d["atr24h"][keep])
        per["pair"].append(np.full(int(keep.sum()), pi))
        parts.append(d[f"{key}partition"].astype(str)[keep])
    P = {c: np.concatenate(v) for c, v in per.items()}
    P["partition"] = np.concatenate(parts)
    return P


def target_and_ok(P: dict, kind: str):
    decided = P["hit"] != 0
    if kind == "dur":
        ok = decided & np.isfinite(P["dur"]) & (P["dur"] > 0)
        return np.log(P["dur"]), ok
    y = np.abs(P["ret"]) if kind == "mag" else P[kind]
    return y, np.isfinite(y)


def trailing_baselines(pairs: list[str], dec_times: np.ndarray,
                       pair_ids: np.ndarray) -> dict:
    """RV24 (sqrt of summed squared 1-min log returns over the trailing
    24h) and magnitude persistence (|log return over the past H|), both
    computed from the raw M1 corpus with closed-candle discipline."""
    out = {"rv24": np.full(len(dec_times), np.nan),
           "persistence": np.full(len(dec_times), np.nan)}
    for pi, pair in enumerate(pairs):
        m = pair_ids == pi
        if not m.any():
            continue
        m1 = core.load_pair_m1(M1_DIR, pair)
        ct = m1["ct"].to_numpy()
        c = m1["c"].to_numpy(dtype="float64")
        r = np.diff(np.log(c), prepend=np.log(c[0]))
        r2 = np.concatenate([[0.0], np.cumsum(r * r)])
        t = dec_times[m]
        i_now = np.searchsorted(ct, t, side="right") - 1
        i_24 = np.searchsorted(ct, t - 86400, side="right")
        i_ph = np.searchsorted(ct, t - HORIZON * 60, side="right")
        ok = (i_now > 0) & (i_24 >= 0) & (i_ph >= 0) & (i_24 < i_now) \
            & (i_ph < i_now)
        rv = np.full(len(t), np.nan)
        pers = np.full(len(t), np.nan)
        ii = np.flatnonzero(ok)
        rv[ii] = np.sqrt(np.maximum(
            r2[i_now[ii]] - r2[i_24[ii]], 0.0))
        pers[ii] = np.abs(np.log(c[i_now[ii]]) - np.log(c[i_ph[ii]]))
        out["rv24"][m] = rv
        out["persistence"][m] = pers
        del m1
    return out


def fast_spearman(y: np.ndarray, x: np.ndarray) -> float:
    """Fast Spearman with ordinal ranks (no tie averaging) for bootstrap
    internals only, where resamples are continuous-valued (ties are
    measure-zero for model predictions; point estimates use the exact
    core.spearman_score)."""
    rx = np.argsort(np.argsort(x), kind="stable").astype("float64")
    ry = np.argsort(np.argsort(y), kind="stable").astype("float64")
    rx -= rx.mean()
    ry -= ry.mean()
    den = float(np.sqrt((rx @ rx) * (ry @ ry)))
    return float(rx @ ry) / den if den > 0 else 0.0


def paired_mbb_diff(y, a, b, n_boot=1999, seed=SEED) -> dict:
    """Moving-block bootstrap of Spearman(y, a) - Spearman(y, b) on the
    same resampled rows (paired difference). 1,999 replicates with fast
    ordinal ranks (see fast_spearman); p floored at 2/(B+1)."""
    ok = np.isfinite(y) & np.isfinite(a) & np.isfinite(b)
    y, a, b = y[ok], a[ok], b[ok]
    n = len(y)
    blk = core.choose_block_length(n, core.lag1_autocorr(a))
    rng = np.random.default_rng(seed)
    nblocks = int(np.ceil(n / blk))
    stats = np.empty(n_boot)
    for i in range(n_boot):
        starts = rng.integers(0, n - blk + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(blk)[None, :]).ravel()[:n]
        stats[i] = (fast_spearman(y[idx], a[idx])
                    - fast_spearman(y[idx], b[idx]))
    lo, hi = np.quantile(stats, [0.025, 0.975])
    tail_low = (float(np.count_nonzero(stats <= 0)) + 1) / (n_boot + 1)
    tail_high = (float(np.count_nonzero(stats >= 0)) + 1) / (n_boot + 1)
    return {"diff": float(core.spearman_score(y, a)
                         - core.spearman_score(y, b)),
            "low": float(lo), "high": float(hi),
            "p": float(min(1.0, 2 * min(tail_low, tail_high))),
            "blockLength": blk, "nBoot": n_boot, "n": n}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--ds", default=f"{RUNS}/dataset",
                    help="evaluation dataset")
    ap.add_argument("--train-ds", default=f"{RUNS}/dataset",
                    help="dataset whose dev partition trains the frozen "
                         "models (never the evaluation windows)")
    ap.add_argument("--pairs", default=",".join(PAIRS))
    ap.add_argument("--targets", default=",".join(TARGETS),
                    help="comma subset of " + ",".join(TARGETS))
    ap.add_argument("--out", default=None)
    args = ap.parse_args()
    pairs = [p for p in args.pairs.split(",") if p]
    only = [t for t in args.targets.split(",") if t in TARGETS]

    Ptr = load_pooled(args.train_ds, pairs)
    dev = Ptr["partition"] == "dev"
    P = load_pooled(args.ds, pairs)
    t0 = time.time()
    basel = trailing_baselines(pairs, P["dec_time"], P["pair"])
    print(f"baselines computed in {time.time()-t0:.0f}s", flush=True)

    out = args.out or f"{RUNS}/sig-verify-untouched-{'-'.join(pairs)}.json"
    res = {"scenario": "SIG_VERIFY_UNTOUCHED", "horizon": HORIZON,
           "seed": SEED, "dataset": args.ds, "pairs": pairs,
           "windows": {"test": "2026-01..03 (Stage-C comparability)",
                       "beyond": "2026-04..10 (untouched by any SIG fit)"},
           "targets": {}}
    try:
        prev = json.load(open(out))
        res["targets"].update(prev.get("targets", {}))
    except (FileNotFoundError, json.JSONDecodeError):
        pass

    for key, kind in TARGETS.items():
        if key not in only:
            continue
        # frozen model: trained on the TRAIN dataset's dev partition
        ytr, ok_tr = target_and_ok(Ptr, kind)
        tr = ok_tr & dev
        m = HistGradientBoostingRegressor(
            max_iter=300, max_depth=4, learning_rate=0.05,
            random_state=SEED).fit(Ptr["X"][tr], ytr[tr])
        y, ok = target_and_ok(P, kind)
        entry = {}
        for wname, (lo_t, hi_t) in (("test", W_TEST), ("beyond", W_BEYOND)):
            ev = ok & (P["dec_time"] >= lo_t) & (P["dec_time"] < hi_t) \
                & np.isin(P["partition"], ("test", "fresh", "beyond"))
            if ev.sum() < 200:
                continue
            pred = m.predict(P["X"][ev])
            ye = y[ev]
            row = {"n": int(ev.sum()),
                   "model_spearman": float(core.spearman_score(ye, pred))}
            for bname, bvec in (("atrNow", P["atr"]), ("rv24", basel["rv24"]),
                                ("persistence", basel["persistence"])):
                bb = bvec[ev]
                good = np.isfinite(bb)
                row[f"{bname}_spearman"] = float(
                    core.spearman_score(ye[good], bb[good]))
                row[f"modelMinus_{bname}"] = paired_mbb_diff(
                    ye, pred, bb.astype("float64"))
            mbb = core.bootstrap_index_stat(ye, pred, "spearman",
                                            n_boot=1999, seed=SEED)
            row["model_mbb"] = {k: mbb[k] for k in
                                ("low", "high", "p", "blockLength")}
            row["model_mbb"]["note"] = ("1,999 replicates, exact ranks "
                                       "(core.bootstrap_index_stat)")
            per_pair = {}
            for pi, pair in enumerate(pairs):
                msk = ev & (P["pair"] == pi)
                if msk.sum() > 100:
                    per_pair[pair] = {
                        "model": float(core.spearman_score(y[msk],
                                                           m.predict(P["X"][msk]))),
                        "atrNow": float(core.spearman_score(
                            y[msk], P["atr"][msk])),
                    }
            row["perPair"] = per_pair
            entry[wname] = row
            print(f"{key} [{wname}] n={row['n']} "
                  f"model={row['model_spearman']:+.4f} "
                  f"atr={row['atrNow_spearman']:+.4f} "
                  f"rv24={row['rv24_spearman']:+.4f} "
                  f"pers={row['persistence_spearman']:+.4f} "
                  f"modelMinusATR CI=[{row['modelMinus_atrNow']['low']:+.4f},"
                  f"{row['modelMinus_atrNow']['high']:+.4f}] "
                  f"p={row['modelMinus_atrNow']['p']:.4f}", flush=True)
        res["targets"][key] = entry
        with open(out, "w") as f:  # checkpoint after each target
            json.dump(res, f, indent=1)

    with open(out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", out, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
