#!/usr/bin/env python3
"""V2 SIG-CS — cross-sectional currency-strength study (Phase 4,
pre-registered: docs/research/AI_ENGINE_V2_PHASE4_DIRECTIONAL_
PREREGISTRATION_20261130.md §2).

A genuinely different construction from the failed pooled families:
cross-SECTIONAL ranks, not pooled features.

Pinned before any outcome contact (this file is the pre-execution
freeze; no parameter may change after a run):

  - strength input: the frozen `h1_mom24` feature per pair (24-hour
    trailing H1 log return, closed bars only). ONE window — no grid.
  - currency strength: equal-weight mean of signed pair returns
    (base +r / quote −r convention);
  - CS1 cross-sectional momentum: strongest vs weakest currency; trade
    a tradable six-pair connection on the STRONG currency's side;
    abstain otherwise (abstentions reported, all-decision accounting);
  - CS2 extreme-divergence reversion: per pair, strength gap in the
    top/bottom decile of its trailing 90-calendar-day distribution
    (strictly past window, >=500 observations) -> trade the REVERSION
    side; abstain otherwise;
  - exit construction: the pre-registered (1.0, 1.0) ATR barrier grid
    at H=240 from the frozen dataset labels (TP-first +1R / SL-first
    -1R / timeout ret/ATR), sign-flipped when the CS direction opposes
    the label's continuation direction (symmetric barriers make the
    flip exact);
  - costs: full Pepperstone Razor RT (spread + commission + slippage)
    plus 22:00-UTC financing from the realized hold (hit duration or
    availability time), in ATR units per row;
  - chain: dev bar (mean net R >= +0.05) -> val once -> test
    single-shot (9,999-replicate MBB, Holm m=2 across CS1/CS2) ->
    beyond (untouched 2026-04..10) confirmation read once, survivors
    only. Fail anywhere -> honest negative, no re-tuning.

Runs entirely on the frozen dataset artifacts (labels precomputed);
no M1 corpus dependency (immune to the 2026-11-30 corpus loss; the
dataset-vs-corpus alignment guard is not applicable because no M1
path is read).

Usage: python3 v2_sig_cs_run.py [--out FILE]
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

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
MAIN_DS = f"{RUNS}/dataset"
BEYOND_DS = f"{RUNS}/dataset-beyond-20261130"
OUT = f"{RUNS}/sig-cs-campaign-20261130.json"
SEED = core.SIG_SEED
HORIZON = 240
DEV_BAR = 0.05           # pre-registered Stage-D bar (after-cost mean R)
PAIR_BASE_QUOTE = {
    "EURUSD": ("EUR", "USD"), "GBPUSD": ("GBP", "USD"),
    "AUDUSD": ("AUD", "USD"), "USDJPY": ("USD", "JPY"),
    "USDCAD": ("USD", "CAD"), "USDCHF": ("USD", "CHF"),
}
CURRENCIES = ("EUR", "USD", "JPY", "GBP", "AUD", "CAD", "CHF")
TRADABLE = {frozenset(v) for v in PAIR_BASE_QUOTE.values()}
CS2_WINDOW_S = 90 * 86400
CS2_MIN_OBS = 500
DAY_S = 86400


def load_pair(ds: str, pair: str):
    d = np.load(f"{ds}/{pair}/{pair}.npz", allow_pickle=True)
    return d


def rt_cost_atr(pair: str, dec_close, entry_t, exit_t, atr):
    """Round-trip RT cost + financing in ATR units, per row. Rows with
    an unrealizable exit time fall back to the nominal horizon (their
    outcome is NaN-masked later anyway)."""
    pip = core.SIG_PIP_SIZE[pair]
    exit_t = np.where(np.isfinite(exit_t), exit_t,
                      entry_t + HORIZON * 60)
    out = np.empty(len(dec_close), dtype="float64")
    for i in range(len(dec_close)):
        if not (np.isfinite(dec_close[i]) and np.isfinite(atr[i])
                and atr[i] > 0):
            out[i] = np.nan
            continue
        c = core.pepperstone_cost_pips(
            pair, float(dec_close[i]), entry_time=int(entry_t[i]),
            exit_time=int(exit_t[i]))
        out[i] = (c["roundTripPips"] + c["financingPips"]) * pip \
            / float(atr[i])
    return out


def barrier_r(d, mask):
    """(1.0,1.0) barrier outcome in R (label direction), rows masked."""
    hit = d[f"L{HORIZON}_hit_1.0_1.0"][mask]
    ret = d[f"L{HORIZON}_ret"][mask]
    atr = d["atr24h"][mask]
    r = np.where(hit == 1, 1.0, np.where(hit == -1, -1.0,
                                         ret / np.where(atr > 0, atr,
                                                        np.nan)))
    return r.astype("float64")


def build_study(ds: str):
    """Synchronized cross-sectional study rows across the six pairs."""
    data = {p: load_pair(ds, p) for p in PAIR_BASE_QUOTE}
    # synchronized decision grid: rows present for all six pairs
    grids = {p: data[p][f"L{HORIZON}_dec_time"].astype("int64")
             for p in data}
    common = grids["EURUSD"]
    for p in grids:
        common = np.intersect1d(common, grids[p])
    idx = {p: np.searchsorted(grids[p], common) for p in data}
    n = len(common)
    strength = {c: [] for c in CURRENCIES}   # lists of (row, value)
    mom = {p: data[p]["h1_mom24"][idx[p]] for p in data}
    for p, (b, q) in PAIR_BASE_QUOTE.items():
        strength[b].append(mom[p])
        strength[q].append(-mom[p])
    strength = {c: np.mean(np.vstack(v), axis=0) for c, v in
                strength.items()}
    strong = np.full(n, "", dtype=object)
    weak = np.full(n, "", dtype=object)
    smat = np.vstack([strength[c] for c in CURRENCIES])
    si = np.argmax(smat, axis=0)
    wi = np.argmin(smat, axis=0)
    for k, c in enumerate(CURRENCIES):
        strong[si == k] = c
        weak[wi == k] = c

    # CS2 per-pair gap series on the synchronized grid
    gap = {p: strength[PAIR_BASE_QUOTE[p][0]]
           - strength[PAIR_BASE_QUOTE[p][1]] for p in PAIR_BASE_QUOTE}

    trades = {"CS1": [], "CS2": []}
    abstain = {"CS1": 0, "CS2": 0}
    for p, (b, q) in PAIR_BASE_QUOTE.items():
        d = data[p]
        m = idx[p]
        dir_lab = d[f"L{HORIZON}_dirLong"][m]
        dec_close = d["L240_dec_close"][m]
        atr = d["atr24h"][m]
        hit = d[f"L{HORIZON}_hit_1.0_1.0"][m]
        dur = d[f"L{HORIZON}_dur_1.0_1.0"][m]
        avail = d[f"L{HORIZON}_avail_time"][m]
        dec_t = d[f"L{HORIZON}_dec_time"][m].astype("int64")
        part = d[f"L{HORIZON}_partition"][m].astype(str)
        ret = d[f"L{HORIZON}_ret"][m]

        # CS1: strongest/weakest connect through this pair?
        tradable = ((strong == b) & (weak == q)) | ((strong == q)
                                                    & (weak == b))
        long_cs1 = (strong == b) & tradable

        # CS2: rolling strictly-past 90-day deciles of this pair's gap
        g = gap[p]
        lo_q = np.full(n, np.nan)
        hi_q = np.full(n, np.nan)
        order = np.argsort(dec_t, kind="stable")
        ts = dec_t[order]
        gs = g[order]
        j0 = 0
        for i in range(n):
            while ts[i] - ts[j0] > CS2_WINDOW_S:
                j0 += 1
            w = j0 + 1 if j0 + 1 <= i else 0
            past = gs[j0:i]
            if i - j0 >= CS2_MIN_OBS:
                lo_q[order[i]], hi_q[order[i]] = np.quantile(
                    past, [0.10, 0.90])
        long_cs2 = g <= lo_q          # base extremely weak -> long base
        short_cs2 = g >= hi_q         # base extremely strong -> short

        # outcomes + costs (realized hold: hit duration or availability)
        exit_t = np.where(np.isfinite(dur) & (hit != 0),
                          dec_t + np.nan_to_num(dur), avail)
        rt = rt_cost_atr(p, dec_close, dec_t, exit_t, atr)
        base_r = np.where(hit == 1, 1.0,
                          np.where(hit == -1, -1.0,
                                   ret / np.where(atr > 0, atr, np.nan)))
        ok = np.isfinite(base_r) & np.isfinite(rt) & (atr > 0)

        for i in range(n):
            if not ok[i]:
                abstain["CS1"] += 1
                abstain["CS2"] += 1
                continue
            match = 1.0 if long_cs1[i] == bool(dir_lab[i]) else -1.0
            if tradable[i]:
                trades["CS1"].append((part[i], match * base_r[i] - rt[i]))
            else:
                abstain["CS1"] += 1
            if long_cs2[i]:
                s = 1.0 if bool(dir_lab[i]) else -1.0
                trades["CS2"].append((part[i], s * base_r[i] - rt[i]))
            elif short_cs2[i]:
                s = -1.0 if bool(dir_lab[i]) else 1.0
                trades["CS2"].append((part[i], s * base_r[i] - rt[i]))
            else:
                abstain["CS2"] += 1
    return trades, abstain, n


def block(part_rows, part):
    vals = np.array([r for p, r in part_rows if p == part],
                    dtype="float64")
    if not len(vals):
        return {"n": 0}
    b = core.moving_block_bootstrap(vals, n_boot=9999, seed=SEED)
    wins, losses = vals[vals > 0], vals[vals <= 0]
    return {
        "n": int(len(vals)),
        "mean_net_r": float(vals.mean()),
        "mbb": {k: b[k] for k in ("low", "high", "p")},
        "ciExcludesZero": b["ciExcludesZero"],
        "win_rate": float(len(wins) / len(vals)),
        "profit_factor": float(wins.sum() / abs(losses.sum()))
        if len(losses) and losses.sum() != 0 else None,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()
    t0 = time.time()

    trades, abstain, n_sync = build_study(MAIN_DS)
    print(f"synchronized decisions: {n_sync} "
          f"({time.time()-t0:.0f}s)", flush=True)

    res = {
        "scenario": "SIG_CS_CROSS_SECTIONAL",
        "preregistration": "docs/research/"
                           "AI_ENGINE_V2_PHASE4_DIRECTIONAL_"
                           "PREREGISTRATION_20261130.md",
        "pinned": {
            "strengthFeature": "h1_mom24 (frozen, single window)",
            "exitConstruction": "(1.0,1.0) ATR barrier grid, H=240, "
                                "label-direction sign flip",
            "costs": "Pepperstone Razor RT + financing (realized hold)",
            "devBar": DEV_BAR,
            "cs2WindowDays": 90, "cs2MinObs": CS2_MIN_OBS,
        },
        "seed": SEED,
        "synchronizedDecisions": n_sync,
        "abstentions": abstain,
        "stages": {},
    }

    passed_dev = {}
    for name in ("CS1", "CS2"):
        dev = block(trades[name], "dev")
        res["stages"][name] = {"dev": dev}
        passed_dev[name] = dev.get("n", 0) > 0 and \
            dev.get("mean_net_r", -9) >= DEV_BAR
        res["stages"][name]["devBarPassed"] = bool(passed_dev[name])
        print(f"{name} dev: n={dev.get('n')} "
              f"mean={dev.get('mean_net_r', float('nan')):+.4f} "
              f"bar>={DEV_BAR:+.2f} -> "
              f"{'PASS' if passed_dev[name] else 'FAIL'}", flush=True)

    # val once, then test single-shot, only for dev survivors
    pvals = {}
    for name in ("CS1", "CS2"):
        if not passed_dev[name]:
            continue
        val = block(trades[name], "val")
        res["stages"][name]["val"] = val
        print(f"{name} val: n={val.get('n')} "
              f"mean={val.get('mean_net_r', float('nan')):+.4f}",
              flush=True)
        test = block(trades[name], "test")
        res["stages"][name]["test"] = test
        if test.get("mbb"):
            pvals[name] = test["mbb"]["p"]
        print(f"{name} test: n={test.get('n')} "
              f"mean={test.get('mean_net_r', float('nan')):+.4f} "
              f"CI=[{test.get('mbb', {}).get('low', float('nan')):+.4f},"
              f"{test.get('mbb', {}).get('high', float('nan')):+.4f}]",
              flush=True)

    res["holm_test"] = core.holm_adjust(pvals) if pvals else None
    survivors = [n for n in pvals
                 if (res["holm_test"] or {}).get(n, {}).get("reject")]
    res["testSurvivors"] = survivors

    # untouched beyond window: read once, survivors only
    if survivors:
        bt, ba, bn = build_study(BEYOND_DS)
        for name in survivors:
            rows = bt[name]
            vals = np.array([r for _, r in rows], dtype="float64")
            if len(vals):
                b = core.moving_block_bootstrap(vals, n_boot=9999,
                                                seed=SEED)
                res["stages"][name]["beyond_untouched"] = {
                    "n": int(len(vals)), "mean_net_r": float(vals.mean()),
                    "mbb": {k: b[k] for k in ("low", "high", "p")},
                    "ciExcludesZero": b["ciExcludesZero"],
                    "abstentions": ba[name],
                }
                print(f"{name} beyond(untouched): n={len(vals)} "
                      f"mean={vals.mean():+.4f}", flush=True)

    # all-decision accounting (abstentions are zero-P&L decisions)
    for name in ("CS1", "CS2"):
        rows = trades[name]
        vals = np.array([r for _, r in rows], dtype="float64")
        res["stages"][name]["allDecision"] = {
            "decisions": n_sync,
            "taken": int(len(vals)),
            "abstained": abstain[name],
            "mean_net_r_taken": float(vals.mean()) if len(vals) else None,
            "mean_net_r_all_incl_abstentions":
                float(vals.sum() / n_sync) if len(vals) else 0.0,
            "note": "per-decision expectancy including abstentions "
                    "(abstentions book zero)",
        }

    with open(args.out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", args.out, flush=True)
    print("survivors:", survivors or "none", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
