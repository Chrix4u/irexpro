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

Chunked execution (the research sandbox kills long-running processes):
  --phase models              train the frozen models once, cache them
  --phase pair --pair EURUSD  build rows + simulate P0/P4/P5/P6 for one
                              pair, checkpoint the trades
  --phase aggregate           windows, bootstraps, Holm, verdict JSON
Cache: /home/z/my-project/data/tmd1-cache/ (never committed). The
chunking is engineering only — every scientific parameter (policies,
constants, windows, statistics) is identical to the single-shot
pre-registration; per-pair trades are bit-identical to a full run.

Research-only. Never order authority. The frozen engine is imported,
never modified.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm

# v2_tm_run imports sklearn at module level; the CI test environment
# installs only numpy+pandas, so it is imported lazily at the (non-CI)
# use sites. windows() preserves the single source of the frozen
# window boundaries.

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
OUT = f"{RUNS}/sig-tmd1-20261130.json"
CACHE = "/home/z/my-project/data/tmd1-cache"
COST_FLOOR_MULT = 3.0        # frozen from the TM campaign's P5 filter
COVERAGE_GAP_MAX_S = 100 * 3600   # Amendment #1 safety invariant
PREREG = "docs/research/AI_ENGINE_V2_TMD1_PREREGISTRATION_20261130.md"
AMENDMENT = "docs/research/AI_ENGINE_V2_TMD1_AMENDMENT1_20261130.md"
REASON_CODES = {"sl": 0, "trail": 1, "tp": 2, "time": 3}
REASON_NAMES = {v: k for k, v in REASON_CODES.items()}
TRADE_FIELDS = ("dec_time", "entry_time", "exit_time", "reason", "bars_held",
                "gross_atr", "net_atr", "net_pips", "cost_pips",
                "mfe_exit_atr", "stop_atr", "hold_s", "net_R", "atr_pips",
                "floor_binds")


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


def windows():
    """The frozen TM-campaign window boundaries (single source)."""
    import v2_tm_run as tmr
    return dict(tmr.WINDOWS)


def locate_bars(ct, t: int, horizon_s: int,
                gap_max_s: int = COVERAGE_GAP_MAX_S):
    """Amendment #1 bar location for one decision at close time t.
    Returns (i0, i1, None) or (None, None, reason). Pure — unit-tested:
    the decision bar must close exactly at t; i0 = jd+1 (the original
    dec_idx+1 construction wherever the bar exists); the horizon must
    contain no inter-bar gap above gap_max_s (weekend-safe, month-loss
    excluding)."""
    jd = int(np.searchsorted(ct, t, side="right")) - 1
    if jd < 0 or int(ct[jd]) != t:
        return None, None, "no_decision_bar"
    i1 = int(np.searchsorted(ct, t + horizon_s, side="right")) - 1
    if i1 <= jd + 1:
        return None, None, "no_path"
    gaps = np.diff(ct[jd:i1 + 1])
    if len(gaps) and float(gaps.max()) > gap_max_s:
        return None, None, "coverage_gap"
    return jd + 1, i1, None


def build_rows_for_pair(models, pair: str):
    """Per-pair row construction under Amendment #1 (corpus-loss scoping):
    bars are located by the frozen row's dec_time (the dataset's dec_idx
    is misaligned after the lost months and is NOT used). Where the
    decision bar exists on the sha256-verified intact view, i0 = jd+1 is
    provably the original construction's dec_idx+1 (prefix alignment
    verified in the amendment). Rows without a decision bar or with a
    >100h coverage gap inside the horizon are excluded and counted."""
    import v2_tm_run as tmr
    d, names = tmr.load_npz(tmr.EVAL_DS, pair)
    X = np.column_stack([d[n] for n in names])
    pred = {k: models[k].predict(X) for k in models}
    m1 = core.load_pair_m1(tmr.EVAL_M1, pair)
    ct = m1["ct"].to_numpy()
    o = m1["o"].to_numpy()
    dec_time = d[f"L{tmr.HORIZON}_dec_time"]
    dir_long = d[f"L{tmr.HORIZON}_dirLong"]
    atr = d["atr24h"]
    ret = d[f"L{tmr.HORIZON}_ret"]
    pip = core.SIG_PIP_SIZE[pair]
    rows = []
    excluded = {"no_decision_bar": 0, "coverage_gap": 0, "no_path": 0,
                "no_atr": 0}
    for j in range(len(dec_time)):
        t = int(dec_time[j])
        if not np.isfinite(ret[j]) or not np.isfinite(atr[j]) or atr[j] <= 0:
            excluded["no_atr"] += 1
            continue
        i0, i1, reason = locate_bars(ct, t, tmr.HORIZON * 60)
        if i0 is None:
            excluded[reason] += 1
            continue
        entry_price = float(o[i0])
        entry_t = int(ct[i0])

        def cost_fn(e, et, xt, _pair=pair):
            r = core.pepperstone_cost_pips(_pair, float(e),
                                           entry_time=int(et),
                                           exit_time=int(xt))
            r["pip"] = core.SIG_PIP_SIZE[_pair]
            return r

        rows.append({
            "pair": pair, "dec_time": t,
            "i0": i0, "i1": i1, "dir_long": bool(dir_long[j]),
            "atr": float(atr[j]), "entry_price": entry_price,
            "entry_t": entry_t,
            "mag": float(pred["mag"][j]), "mfe": float(pred["mfe"][j]),
            "mae": float(pred["mae"][j]),
            "dur_s": float(np.clip(np.exp(pred["dur"][j]),
                                   1800.0, tmr.HORIZON * 60.0)),
            "cost_fn": cost_fn, "atr_pips": float(atr[j]) / pip,
        })
    del m1
    print(f"[rows {pair}] {len(rows)} evaluable decisions "
          f"(excluded: {excluded})", flush=True)
    return rows, excluded


def simulate_all(rows, m1_by_pair):
    """Simulate P0/P4/P5/P6 on identical rows; P5 skips by design."""
    out = {}
    for policy in ("P0", "P4", "P5", "P6"):
        trades, floor_bind = [], 0
        for r in rows:
            pip = core.SIG_PIP_SIZE[r["pair"]]
            rt = r["cost_fn"](r["entry_price"], r["entry_t"],
                              r["entry_t"])["roundTripPips"]
            if policy == "P6":
                params, floor = floored_params(
                    r["mag"], r["mfe"], r["mae"], r["dur_s"], rt,
                    r["entry_price"], pip, r["atr"])
                floor_binds = floor > tm.clip01atr(r["mae"], 0.5, 2.0)
                if floor_binds:
                    floor_bind += 1
            else:
                params = tm.policy_params(policy, r["mag"], r["mfe"],
                                          r["mae"], r["dur_s"], rt,
                                          r["entry_price"], pip)
                floor_binds = False
            if not params["take"]:
                continue
            tr = tm.simulate_trade(m1_by_pair[r["pair"]], r["i0"], r["i1"],
                                   r["dir_long"], r["atr"], params,
                                   r["cost_fn"], r["dec_time"])
            if tr is None:
                continue
            tr["pair"] = r["pair"]
            tr["dec_time"] = r["dec_time"]
            tr["atr_pips"] = r.get("atr_pips", r["atr"] / pip)
            tr["floor_binds"] = bool(floor_binds)
            tr["net_R"] = tr["net_atr"] / tr["stop_atr"] \
                if tr["stop_atr"] > 0 else float("nan")
            trades.append(tr)
        out[policy] = {"trades": trades, "n_rows": len(rows),
                       "floor_bind": floor_bind}
        print(f"[{policy}] {len(trades)} trades"
              + (f", floor binds on {floor_bind}/{len(rows)} rows"
                 if policy == "P6" else ""), flush=True)
    return out


def trades_to_npz(trades):
    cols = {f: np.array([t[f] for t in trades], dtype="float64")
            for f in TRADE_FIELDS if f != "reason"}
    cols["reason"] = np.array([REASON_CODES[t["reason"]] for t in trades],
                              dtype="int8")
    return cols


def npz_to_trades(npz, pair):
    trades = []
    n = len(npz["dec_time"])
    for i in range(n):
        trades.append({
            "pair": pair, "dec_time": int(npz["dec_time"][i]),
            "entry_time": int(npz["entry_time"][i]),
            "exit_time": int(npz["exit_time"][i]),
            "reason": REASON_NAMES[int(npz["reason"][i])],
            "net_atr": float(npz["net_atr"][i]),
            "net_R": float(npz["net_R"][i]),
            "cost_pips": float(npz["cost_pips"][i]),
            "mfe_exit_atr": float(npz["mfe_exit_atr"][i]),
            "stop_atr": float(npz["stop_atr"][i]),
            "hold_s": int(npz["hold_s"][i]),
            "atr_pips": float(npz["atr_pips"][i]),
            "floor_binds": bool(npz["floor_binds"][i]),
        })
    return trades


def phase_models():
    os.makedirs(CACHE, exist_ok=True)
    path = f"{CACHE}/models.joblib"
    if os.path.exists(path):
        print("models already cached", flush=True)
        return
    import joblib
    import v2_tm_run as tmr
    t0 = time.time()
    models = tmr.frozen_models()
    joblib.dump(models, path)
    print(f"models cached ({time.time()-t0:.0f}s): {path}", flush=True)


def phase_pair(pair: str):
    import joblib
    import v2_tm_run as tmr
    os.makedirs(CACHE, exist_ok=True)
    out_path = f"{CACHE}/pair_{pair}.npz"
    if os.path.exists(out_path):
        print(f"{pair} already checkpointed", flush=True)
        return
    models = joblib.load(f"{CACHE}/models.joblib")
    rows, excluded = build_rows_for_pair(models, pair)
    m1_by_pair = {pair: core.load_pair_m1(tmr.EVAL_M1, pair)}
    sim = simulate_all(rows, m1_by_pair)
    payload = {}
    for policy, s in sim.items():
        cols = trades_to_npz(s["trades"])
        payload.update({f"{policy}_{k}": v for k, v in cols.items()})
        payload[f"{policy}_n_rows"] = np.array(s["n_rows"])
        payload[f"{policy}_floor_bind"] = np.array(s["floor_bind"])
    payload["excluded"] = np.array(json.dumps(excluded))
    np.savez_compressed(out_path, **payload)
    print(f"checkpointed {pair}: {out_path} "
          f"({os.path.getsize(out_path)//1024} KB)", flush=True)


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
    cr = np.array([t["cost_pips"] / (t["stop_atr"] * t["atr_pips"])
                   for t in trades])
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
            [t["floor_binds"] for t in trades])),
        "portfolio": tm.portfolio(trades),
        "median_cost_over_risk": float(np.nanmedian(cr)),
    }


def phase_aggregate(out_path: str):
    import v2_tm_run as tmr
    trades_by_policy = {p: [] for p in ("P0", "P4", "P5", "P6")}
    coverage = {}
    for pair in tmr.PAIRS:
        npz = np.load(f"{CACHE}/pair_{pair}.npz")
        coverage[pair] = json.loads(str(npz["excluded"]))
        for policy in trades_by_policy:
            sub = {k[len(policy) + 1:]: npz[k]
                   for k in npz.files if k.startswith(f"{policy}_")
                   and not k.endswith(("_n_rows", "_floor_bind"))}
            trades_by_policy[policy].extend(npz_to_trades(sub, pair))

    res = {
        "scenario": "SIG_TM_D1_COST_DOMINANCE_FLOOR",
        "preregistration": PREREG,
        "amendment": AMENDMENT,
        "cost_floor_mult": COST_FLOOR_MULT,
        "seed": core.SIG_SEED,
        "coverage_exclusions": coverage,
        "windows": {},
    }
    for wname, (lo, hi) in windows().items():
        win = {"label": wname}
        key_sets = {}
        for policy in ("P0", "P4", "P5", "P6"):
            wtrades = [t for t in trades_by_policy[policy]
                       if lo <= t["dec_time"] < hi]
            key_sets[policy] = {(t["pair"], t["dec_time"]): t
                                for t in wtrades}
            win[policy] = stats_block(wtrades)
        for a, b, name in (("P6", "P4", "P6_minus_P4"),
                           ("P6", "P0", "P6_minus_P0")):
            common = sorted(set(key_sets[a]) & set(key_sets[b]))
            if len(common) >= 8:
                xs = [key_sets[a][k]["net_R"] for k in common]
                ys = [key_sets[b][k]["net_R"] for k in common]
                win[f"delta_{name}_net_R"] = tm.paired_boot_diff(
                    xs, ys, n_boot=9999, seed=core.SIG_SEED)
                win[f"delta_{name}_n"] = len(common)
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

    with open(out_path, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", out_path, flush=True)
    print("verdict:", res["verdict"], flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", required=True,
                    choices=("models", "pair", "aggregate"))
    ap.add_argument("--pair", default=None)
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()
    t0 = time.time()
    if args.phase == "models":
        phase_models()
    elif args.phase == "pair":
        import v2_tm_run as tmr
        if args.pair not in tmr.PAIRS:
            sys.exit(f"--pair must be one of {tmr.PAIRS}")
        phase_pair(args.pair)
    else:
        rc = phase_aggregate(args.out)
        print(f"aggregate done ({time.time()-t0:.0f}s)", flush=True)
        return rc
    print(f"phase {args.phase}"
          + (f" {args.pair}" if args.pair else "")
          + f" done ({time.time()-t0:.0f}s)", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
