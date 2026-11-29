#!/usr/bin/env python3
"""
V2 TM-D1 — cost-dominance floor study (SIG-TM-D1 pre-registration:
docs/research/AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md).

P6 = the TM campaign's P4 full AI management with a cost-dominance
floor: SL and TP never closer than 3x the pair's round-trip cost
(expressed in ATR units), so cost <= 1/3 of the risk unit. No entry
filter — the floor is the rival answer to P5's cost-aware skipping.

Runs P0/P4/P5/P6 on the identical frozen TM-campaign entry rows,
untouched window primary (net-R, Holm m=2), test window reference.

Usage: python3 v2_tmd1_run.py [--out FILE]
Research-only. Never order authority. The frozen engine is imported,
never modified.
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
import v2_tm_run as tmr

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
OUT = f"{RUNS}/sig-tmd1-20261130.json"
COST_FLOOR_MULT = 3.0        # frozen from the TM campaign's P5 filter
WINDOWS = dict(tmr.WINDOWS)  # test 2026-01..03 (reference), beyond (primary)
PREREG = "docs/research/AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md"


def floored_params(mag, mfe, mae, dur_s, rt_pips, entry_price, pip, atr):
    """P6: P4's adaptive bracket with the pre-registered cost-dominance
    floor on BOTH sides. Frozen formula — no search."""
    rt_atr = rt_pips * pip / atr          # round-trip cost in ATR units
    floor = COST_FLOOR_MULT * rt_atr
    sl = max(tm.clip01atr(mae, 0.5, 2.0), floor)
    tp = max(tm.clip01atr(tm.TP_CAPTURE_FRAC * mfe, 0.5, 3.0), floor)
    return {
        "sl_atr": float(sl), "tp_atr": float(tp),
        "max_hold_s": float(min(240 * 60, tm.DURATION_MULT * dur_s)),
        "trailing": True, "take": True,
    }, float(floor)


def simulate_all(rows, m1_by_pair):
    """Simulate P0/P4/P5/P6 on identical rows; P5 skips by design."""
    out = {}
    for policy in ("P0", "P4", "P5", "P6"):
        trades, floor_bind, floors = [], 0, []
        for r in rows:
            pip = core.SIG_PIP_SIZE[r["pair"]]
            rt = r["cost_fn"](r["entry_price"], r["entry_t"],
                              r["entry_t"])["roundTripPips"]
            if policy == "P6":
                params, floor = floored_params(
                    r["mag"], r["mfe"], r["mae"], r["dur_s"], rt,
                    r["entry_price"], pip, r["atr"])
                floors.append(floor)
                unfloored_sl = tm.clip01atr(r["mae"], 0.5, 2.0)
                floor_binds = floor > unfloored_sl
                if floor_binds:
                    floor_bind += 1
            else:
                params = tm.policy_params(policy, r["mag"], r["mfe"],
                                          r["mae"], r["dur_s"], rt,
                                          r["entry_price"], pip)
                floor_binds = None
            if not params["take"]:
                continue
            tr = tm.simulate_trade(m1_by_pair[r["pair"]], r["i0"], r["i1"],
                                   r["dir_long"], r["atr"], params,
                                   r["cost_fn"], r["dec_time"])
            if tr is None:
                continue
            tr["pair"] = r["pair"]
            tr["dec_time"] = r["dec_time"]
            tr["atr_pips"] = r["atr"] / pip
            tr["floor_binds"] = floor_binds
            tr["net_R"] = tr["net_atr"] / tr["stop_atr"] \
                if tr["stop_atr"] > 0 else float("nan")
            trades.append(tr)
        out[policy] = {"trades": trades, "n_rows": len(rows),
                       "floor_bind": floor_bind,
                       "floor_bind_frac": floor_bind / len(rows)
                       if rows and policy == "P6" else None}
        print(f"[{policy}] {len(trades)} trades"
              + (f", floor binds on {floor_bind}/{len(rows)} rows"
                 if policy == "P6" else ""), flush=True)
    return out


def stats_block(trades):
    if not trades:
        return {"n": 0}
    net_r = np.array([t["net_R"] for t in trades], dtype="float64")
    net_atr = np.array([t["net_atr"] for t in trades], dtype="float64")
    blk = tm.block_boot_mean(net_r, n_boot=9999, seed=core.SIG_SEED)
    wins, losses = net_r[net_r > 0], net_r[net_r <= 0]
    mfe = np.array([t["mfe_exit_atr"] for t in trades])
    m = mfe > 0.1
    ret = net_atr[m] / mfe[m] if m.any() else None
    reasons = {}
    for t in trades:
        reasons[t["reason"]] = reasons.get(t["reason"], 0) + 1
    # cost/risk ratio: RT cost pips over stop distance in pips
    cr = np.array([t["cost_pips"] / (t["stop_atr"] * t["atr_pips"])
                   if t.get("atr_pips") else np.nan for t in trades])
    return {
        "n": len(trades),
        "mean_net_R": float(net_r.mean()),
        "mean_net_atr": float(net_atr.mean()),
        "mbb_net_R": {k: blk[k] for k in ("low", "high", "p")},
        "win_rate": float(len(wins) / len(net_r)),
        "avg_loss_R": float(losses.mean()) if len(losses) else None,
        "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
        if losses.sum() != 0 else None,
        "retention": float(np.mean(ret)) if ret is not None else None,
        "mean_cost_pips": float(np.mean([t["cost_pips"] for t in trades])),
        "mean_hold_hours": float(np.mean(
            [t["hold_s"] for t in trades]) / 3600.0),
        "reasons": reasons,
        "floor_bind_frac": float(np.mean(
            [t["floor_binds"] for t in trades
             if t.get("floor_binds") is not None]))
        if any(t.get("floor_binds") is not None for t in trades) else None,
        "portfolio": tm.portfolio(trades),
        "median_cost_over_risk": float(np.nanmedian(cr))
        if np.isfinite(cr).any() else None,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    t0 = time.time()
    models = tmr.frozen_models()
    rows = tmr.eval_rows(models)
    print(f"{len(rows)} evaluable decisions ({time.time()-t0:.0f}s)",
          flush=True)
    m1_by_pair = {p: core.load_pair_m1(tmr.EVAL_M1, p) for p in tmr.PAIRS}

    # atr_pips is needed for the cost/risk ratio; attach once
    for r in rows:
        r["atr_pips"] = r["atr"] / core.SIG_PIP_SIZE[r["pair"]]

    sim = simulate_all(rows, m1_by_pair)
    del m1_by_pair

    res = {
        "scenario": "SIG_TM_D1_COST_DOMINANCE_FLOOR",
        "preregistration": PREREG,
        "cost_floor_mult": COST_FLOOR_MULT,
        "seed": core.SIG_SEED,
        "windows": {},
    }

    for wname, (lo, hi) in WINDOWS.items():
        win = {"label": wname}
        key_sets = {}
        for policy in ("P0", "P4", "P5", "P6"):
            wtrades = [t for t in sim[policy]["trades"]
                       if lo <= t["dec_time"] < hi]
            key_sets[policy] = {(t["pair"], t["dec_time"]): t
                                for t in wtrades}
            win[policy] = stats_block(wtrades)
        # paired deltas on common keys (P6/P4/P0 take every row)
        for a, b, name in (("P6", "P4", "P6_minus_P4"),
                           ("P6", "P0", "P6_minus_P0")):
            common = sorted(set(key_sets[a]) & set(key_sets[b]))
            if len(common) >= 8:
                xs = [key_sets[a][k]["net_R"] for k in common]
                ys = [key_sets[b][k]["net_R"] for k in common]
                win[f"delta_{name}_net_R"] = tm.paired_boot_diff(
                    xs, ys, n_boot=9999, seed=core.SIG_SEED)
                win[f"delta_{name}_n"] = len(common)
        # P5 descriptive contrast (selection vs floor, same rows)
        p5_keys = set(key_sets["P5"])
        if p5_keys:
            p6_on_p5 = [key_sets["P6"][k]["net_R"] for k in p5_keys
                        if k in key_sets["P6"]]
            p6_on_skip = [key_sets["P6"][k]["net_R"] for k in key_sets["P6"]
                          if k not in p5_keys]
            win["P5_contrast"] = {
                "P6_mean_net_R_on_P5_taken":
                    float(np.mean(p6_on_p5)) if p6_on_p5 else None,
                "P6_mean_net_R_on_P5_skipped":
                    float(np.mean(p6_on_skip)) if p6_on_skip else None,
                "n_taken": len(p6_on_p5), "n_skipped": len(p6_on_skip),
            }
        res["windows"][wname] = win
        print(f"[{wname}] P6 mean net-R "
              f"{win['P6'].get('mean_net_R', float('nan')):+.4f} "
              f"(P4 {win['P4'].get('mean_net_R', float('nan')):+.4f}, "
              f"P0 {win['P0'].get('mean_net_R', float('nan')):+.4f})",
              flush=True)

    # Holm across the pre-registered family on the untouched window
    beyond = res["windows"]["beyond"]
    pvals = {}
    for key, hyp in (("delta_P6_minus_P4_net_R", "H1_floor_vs_P4"),
                     ("delta_P6_minus_P0_net_R", "H2_floor_vs_P0")):
        d = beyond.get(key) or {}
        if d.get("p") is not None:
            pvals[hyp] = d["p"]
    res["holm_beyond"] = core.holm_adjust(pvals) if pvals else None
    h1 = (res["holm_beyond"] or {}).get("H1_floor_vs_P4", 1.0)
    h2 = (res["holm_beyond"] or {}).get("H2_floor_vs_P0", 1.0)
    d1 = beyond.get("delta_P6_minus_P4_net_R", {}).get("diff", 0.0)
    d2 = beyond.get("delta_P6_minus_P0_net_R", {}).get("diff", 0.0)
    if h1 < 0.05 and h2 < 0.05 and d1 > 0 and d2 > 0:
        res["verdict"] = "FLOOR_DELIVERS_VALUE"
    elif h1 >= 0.05 and h2 >= 0.05:
        res["verdict"] = "FLOOR_INDIFFERENT"
    elif (h1 < 0.05 and d1 < 0) or (h2 < 0.05 and d2 < 0):
        res["verdict"] = "FLOOR_HARMFUL"
    else:
        res["verdict"] = "MIXED"
    res["expectancy_check_P6_beyond"] = {
        "mean_net_R": beyond["P6"].get("mean_net_R"),
        "ci_excludes_zero": beyond["P6"].get("mbb_net_R", {}).get("p", 1)
        < 0.05 and (beyond["P6"].get("mean_net_R", 0) or 0) > 0,
        "note": "descriptive only — not the TM-D1 PASS bar",
    }

    with open(args.out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", args.out, flush=True)
    print("verdict:", res["verdict"], flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
