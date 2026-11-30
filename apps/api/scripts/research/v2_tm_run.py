#!/usr/bin/env python3
"""
V2 TM runner — executes the pre-registered trade-management campaign
(docs/research/AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md).

Frozen models (dev-trained, Stage-B-exact recipe) produce per-decision
magnitude / MFE / MAE / duration predictions; six pre-registered
policies are simulated on identical entries (hourly grid, continuation
direction, next-M1-open entry) over the test (2026-01..03) and beyond
(2026-04..10, untouched) windows with Pepperstone Razor costs.

Usage: python3 v2_tm_run.py [--policies P0,P1,...] [--out FILE]
Research-only. Never order authority.
"""

from __future__ import annotations

import argparse
import json
import sys
import time

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm

from sklearn.ensemble import HistGradientBoostingRegressor

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
TRAIN_DS = f"{RUNS}/dataset"
EVAL_DS = f"{RUNS}/dataset-beyond-20261130"
EVAL_M1 = "/home/z/my-project/data/m1-beyondwin"
OUT = f"{RUNS}/sig-tm-campaign-20261130.json"
PAIRS = core.SIG_PAIRS
SEED = core.SIG_SEED
HORIZON = 240

POLICIES = ("P0", "P1", "P2", "P3", "P4", "P5")
# Derived UTC boundaries (review finding 1: the hand-typed constants
# 1775107200/1793577600 equal 2026-04-02T05:20Z/2026-11-02T00:00Z,
# NOT the documented 2026-04-01/2026-11-01). Derived via
# core.utc_epoch so code and pre-registration can never drift.
WINDOWS = core.tm_windows()
# Corrected re-run artifact (review: re-run with derived windows as a
# SEPARATELY VERSIONED artifact; the original is preserved untouched).
OUT = f"{RUNS}/sig-tm-campaign-20261130-v2-corrected.json"


def load_npz(ds: str, pair: str):
    d = np.load(f"{ds}/{pair}/{pair}.npz", allow_pickle=True)
    names = [n for n in d["features"] if n != "decTime"]
    return d, names


# Fail-closed dataset-vs-corpus alignment guard (2026-11-30 corpus-loss
# incident): stored dec_idx values are only valid against the corpus the
# dataset was built from; see core.verify_corpus_alignment.
verify_corpus_alignment = core.verify_corpus_alignment


def frozen_models():
    """Train the four frozen models on the ORIGINAL campaign dev rows."""
    Xs, ys = [], {"mag": [], "mfe": [], "mae": []}
    dur_rows = []
    for pair in PAIRS:
        d, names = load_npz(TRAIN_DS, pair)
        X = np.column_stack([d[n] for n in names])
        keep_dev = d[f"L{HORIZON}_partition"].astype(str) == "dev"
        Xs.append(X[keep_dev])
        ret = d[f"L{HORIZON}_ret"]
        ys["mag"].append(np.abs(ret[keep_dev]))
        ys["mfe"].append(d[f"L{HORIZON}_mfeATR"][keep_dev])
        ys["mae"].append(d[f"L{HORIZON}_maeATR"][keep_dev])
        hit = d[f"L{HORIZON}_hit_1.0_1.0"]
        dur = d[f"L{HORIZON}_dur_1.0_1.0"]
        dec = (hit != 0) & np.isfinite(dur) & (dur > 0) & keep_dev
        dur_rows.append((X[dec], np.log(dur[dec])))
    X = np.vstack(Xs)
    models = {}
    for k in ("mag", "mfe", "mae"):
        y = np.concatenate(ys[k])
        ok = np.isfinite(y)
        models[k] = HistGradientBoostingRegressor(
            max_iter=300, max_depth=4, learning_rate=0.05,
            random_state=SEED).fit(X[ok], y[ok])
        print(f"[model {k}] trained on {int(ok.sum())} dev rows",
              flush=True)
    Xd = np.vstack([a for a, _ in dur_rows])
    yd = np.concatenate([b for _, b in dur_rows])
    models["dur"] = HistGradientBoostingRegressor(
        max_iter=300, max_depth=4, learning_rate=0.05,
        random_state=SEED).fit(Xd, yd)
    print(f"[model dur] trained on {len(yd)} dev rows", flush=True)
    return models


def eval_rows(models):
    """Per-pair evaluation rows: predictions + m1-path references."""
    rows = []
    for pair in PAIRS:
        d, names = load_npz(EVAL_DS, pair)
        X = np.column_stack([d[n] for n in names])
        pred = {k: models[k].predict(X) for k in models}
        m1 = core.load_pair_m1(EVAL_M1, pair)
        verify_corpus_alignment(m1, d, pair)
        ct = m1["ct"].to_numpy()
        o = m1["o"].to_numpy()
        dec_idx = d[f"L{HORIZON}_dec_idx"]
        dec_time = d[f"L{HORIZON}_dec_time"]
        dir_long = d[f"L{HORIZON}_dirLong"]
        atr = d["atr24h"]
        ret = d[f"L{HORIZON}_ret"]
        pip = core.SIG_PIP_SIZE[pair]
        n_pair = 0
        for j in range(len(dec_idx)):
            di = int(dec_idx[j])
            if di + 1 >= len(ct) or not np.isfinite(ret[j]):
                continue
            i1 = int(np.searchsorted(
                ct, int(dec_time[j]) + HORIZON * 60, side="right")) - 1
            if i1 <= di + 1 or not np.isfinite(atr[j]) or atr[j] <= 0:
                continue
            entry_price = float(o[di + 1])
            entry_t = int(ct[di + 1])

            def cost_fn(e, et, xt, _pair=pair):
                r = core.pepperstone_cost_pips(_pair, float(e),
                                               entry_time=int(et),
                                               exit_time=int(xt))
                r["pip"] = core.SIG_PIP_SIZE[_pair]
                return r

            rows.append({
                "pair": pair, "dec_time": int(dec_time[j]),
                "i0": di + 1, "i1": i1, "dir_long": bool(dir_long[j]),
                "atr": float(atr[j]), "entry_price": entry_price,
                "entry_t": entry_t,
                "mag": float(pred["mag"][j]), "mfe": float(pred["mfe"][j]),
                "mae": float(pred["mae"][j]),
                "dur_s": float(np.clip(np.exp(pred["dur"][j]),
                                       1800.0, HORIZON * 60.0)),
                "cost_fn": cost_fn,
            })
            n_pair += 1
        del m1
        print(f"[rows {pair}] {n_pair} evaluable decisions", flush=True)
    return rows


def simulate(rows, m1_by_pair, policy):
    trades = []
    for r in rows:
        rt = r["cost_fn"](r["entry_price"], r["entry_t"], r["entry_t"])[
            "roundTripPips"]
        params = tm.policy_params(policy, r["mag"], r["mfe"], r["mae"],
                                  r["dur_s"], rt, r["entry_price"],
                                  r["pip"] if "pip" in r else
                                  core.SIG_PIP_SIZE[r["pair"]])
        if not params["take"]:
            continue
        tr = tm.simulate_trade(m1_by_pair[r["pair"]], r["i0"], r["i1"],
                               r["dir_long"], r["atr"], params,
                               r["cost_fn"], r["dec_time"])
        if tr is None:
            continue
        tr["pair"] = r["pair"]
        tr["dec_time"] = r["dec_time"]
        trades.append(tr)
    return trades


def stats_block(trades, all_rows=None, policy=None):
    net = np.array([t["net_atr"] for t in trades], dtype="float64")
    blk = tm.block_boot_mean(net, n_boot=9999, seed=SEED)
    wins = net[net > 0]
    losses = net[net <= 0]
    mfe = np.array([t["mfe_exit_atr"] for t in trades])
    ret_mask = mfe > 0.1
    retention = float(np.mean(net[ret_mask] / mfe[ret_mask])) \
        if ret_mask.any() else None
    reasons = {}
    for t in trades:
        reasons[t["reason"]] = reasons.get(t["reason"], 0) + 1
    out = {
        "n": len(trades), "mean_net_atr": float(net.mean()),
        "median_net_atr": float(np.median(net)),
        "mbb": {k: blk[k] for k in ("low", "high", "p", "blockLength")},
        "ciExcludesZero": blk["ciExcludesZero"],
        "win_rate": float(len(wins) / max(1, len(net))),
        "avg_win": float(wins.mean()) if len(wins) else None,
        "avg_loss": float(losses.mean()) if len(losses) else None,
        "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
        if losses.sum() != 0 else None,
        "retention": retention,
        "mean_cost_pips": float(np.mean([t["cost_pips"] for t in trades])),
        "mean_hold_hours": float(np.mean(
            [t["hold_s"] for t in trades]) / 3600.0),
        "reasons": reasons,
        "portfolio": tm.portfolio(trades),
    }
    # All-decision accounting (review finding 6): the P5 veto's
    # conditional (taken-only) mean must be reported alongside the
    # unconditional all-decision expectation, with abstentions counted
    # — so selection is never mistaken for edge.
    if policy == "P5" and all_rows is not None:
        taken_keys = {(t["pair"], t["dec_time"]) for t in trades}
        n_abstained = 0
        for r in all_rows:
            if (r["pair"], r["dec_time"]) in taken_keys:
                continue
            n_abstained += 1              # decision made, trade not taken
        out["allDecision"] = {
            "decisions": len(all_rows), "taken": len(trades),
            "abstained": n_abstained,
            "mean_net_atr_taken": out["mean_net_atr"],
            "note": "vetoed decisions are abstentions (no P&L booked); "
                    "the taken-only mean is a CONDITIONAL statistic",
        }
        port_all = tm.portfolio(
            [dict(t, take=True) for t in trades]
            + [dict(pair=r["pair"], entry_time=r["dec_time"],
                    exit_time=r["dec_time"] + 1, net_atr=0.0,
                    stop_atr=1.0, take=False) for r in all_rows
               if (r["pair"], r["dec_time"]) not in taken_keys])
        out["allDecision"]["portfolio_taken_only"] = {
            k: port_all[k] for k in ("final_equity", "max_drawdown",
                                     "profit_factor", "taken", "wins",
                                     "losses", "abstentions")}
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--policies", default=",".join(POLICIES))
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()
    policies = [p for p in args.policies.split(",") if p in POLICIES]

    t0 = time.time()
    models = frozen_models()
    rows = eval_rows(models)
    print(f"{len(rows)} evaluable decisions ({time.time()-t0:.0f}s)",
          flush=True)
    m1_by_pair = {p: core.load_pair_m1(EVAL_M1, p) for p in PAIRS}

    try:
        res = json.load(open(args.out))
    except (FileNotFoundError, json.JSONDecodeError):
        res = {"scenario": "SIG_TM_CAMPAIGN_V2_CORRECTED", "horizon": HORIZON,
               "seed": SEED, "preregistration":
               "docs/research/AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md",
               "correction": "derived UTC windows (review finding 1), "
                             "event-time portfolio accounting (finding 2), "
                             "trailing/SL executable-price booking (finding "
                             "3), all-decision abstention accounting (finding "
                             "6); original artifact "
                             "sig-tm-campaign-20261130.json preserved",
               "windowsDerived": {k: {"start": v[0], "end": v[1]}
                                    for k, v in WINDOWS.items()},
               "policies": {}}

    # P0 simulated once for the paired comparisons; keyed by
    # (pair, dec_time) — hourly timestamps are shared across pairs
    p0_trades_all = simulate(rows, m1_by_pair, "P0")
    p0_by_key = {(t["pair"], t["dec_time"]): t for t in p0_trades_all}

    for policy in policies:
        if policy == "P0":
            trades = p0_trades_all
        else:
            trades = simulate(rows, m1_by_pair, policy)
        entry = {"tradesTotal": len(trades)}
        for wname, (lo, hi) in WINDOWS.items():
            wrows = [r for r in rows if lo <= r["dec_time"] < hi]
            wtrades = [t for t in trades if lo <= t["dec_time"] < hi]
            block = stats_block(wtrades, all_rows=wrows, policy=policy) \
                if wtrades else {"n": 0}
            block["decisionsInWindow"] = len(wrows)
            if policy != "P0" and wtrades:
                common = [t for t in wtrades
                          if (t["pair"], t["dec_time"]) in p0_by_key]
                xs = [t["net_atr"] for t in common]
                ys = [p0_by_key[(t["pair"], t["dec_time"])]["net_atr"]
                      for t in common]
                block["vsP0"] = tm.paired_boot_diff(xs, ys, n_boot=9999,
                                                    seed=SEED)
                taken_keys = {(t["pair"], t["dec_time"]) for t in wtrades}
                skipped = [p0 for (pr, dt), p0 in p0_by_key.items()
                           if lo <= dt < hi
                           and (pr, dt) not in taken_keys]
                block["vsP0_skippedP0MeanNet"] = float(np.mean(
                    [s["net_atr"] for s in skipped])) if skipped else None
                block["vsP0_nSkipped"] = len(skipped)
            entry[wname] = block
            if block.get("n"):
                print(f"{policy} [{wname}] n={block['n']} "
                      f"mean={block['mean_net_atr']:+.4f} "
                      f"CI=[{block['mbb']['low']:+.4f},"
                      f"{block['mbb']['high']:+.4f}] "
                      f"p={block['mbb']['p']:.4f}", flush=True)
            else:
                print(f"{policy} [{wname}] n=0", flush=True)
        res["policies"][policy] = entry
        with open(args.out, "w") as f:
            json.dump(res, f, indent=1)
        print(f"saved policy {policy} ({time.time()-t0:.0f}s)", flush=True)

    # Holm across the six primary tests per window
    for wname in WINDOWS:
        pvals = {}
        for p in res["policies"]:
            b = res["policies"][p].get(wname, {})
            if b.get("mbb"):
                pvals[p] = b["mbb"]["p"]
        if pvals:
            res[f"holm_{wname}"] = core.holm_adjust(pvals)
    with open(args.out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", args.out, flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
