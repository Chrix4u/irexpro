#!/usr/bin/env python3
"""
V2 TM2 — replay the frozen TM management layer on the V1 paper
Champion's actual historical entry signals (SIG-TM2 pre-registration:
docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md).

Identical entries (the V1 export's instrument / direction / openedAt),
naive (P0) vs full AI management (P4), plus the P5 cost-dominance veto
as a per-entry overlay flag. Single-shot: runs once on the frozen
export; any re-run requires a new pre-registration.

Usage:
  python3 v2_tm2_run.py --export-csv CSV --export-manifest JSON [--out FILE]

Exit codes: 0 ok (or INSUFFICIENT_N recorded) · 3 EXPORT_NOT_FOUND.
Research-only. Never order authority. No production imports.
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import sys
import time

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm

# v2_tm_run imports sklearn at module level; the CI test environment
# installs only numpy+pandas, so it is imported lazily at the (non-CI)
# use sites instead of at module level.

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
OUT = f"{RUNS}/sig-tm2-replay.json"
HORIZON_S = 240 * 60
MAX_REFERENCE_AGE_S = 3600   # stale hourly reference => data gap => exclude
MIN_N = 300                  # pre-registered INSUFFICIENT_N guard
UNTOUCHED = (1775107200, 1793577600)   # 2026-04-01 .. 2026-11-01
PREREG = "docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md"

EXPORT_COLUMNS = [
    "tradeId", "instrument", "direction", "openedAt", "closedAt",
    "fillPrice", "exitPrice", "lotSize", "stopLoss", "takeProfit",
    "trailingStopPips", "realisedPnl", "maxFavorablePnl", "maxAdversePnl",
    "status", "timeframe", "modelVersion", "strategyRoute",
    "decisionPolicyVersion",
]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def load_export(csv_path: str, manifest_path: str):
    """Load + fail-closed validate the frozen V1 export. Returns
    (rows, meta). Raises SystemExit on any mismatch."""
    try:
        text = open(csv_path, encoding="utf-8").read()
    except FileNotFoundError:
        print(f"EXPORT_NOT_FOUND: {csv_path}")
        raise SystemExit(3)
    try:
        meta = json.load(open(manifest_path, encoding="utf-8"))
    except FileNotFoundError:
        print(f"EXPORT_NOT_FOUND: {manifest_path}")
        raise SystemExit(3)
    if sha256_text(text) != meta.get("csvSha256"):
        print("EXPORT_TAMPERED: csv sha256 does not match the manifest")
        raise SystemExit(3)
    reader = csv.DictReader(text.splitlines())
    if reader.fieldnames != EXPORT_COLUMNS:
        print(f"EXPORT_INVALID_COLUMNS: {reader.fieldnames}")
        raise SystemExit(3)
    rows = []
    skipped_non_sig = 0
    for r in reader:
        opened = r["openedAt"]
        # accept both epoch seconds and ISO-8601 UTC forms
        if opened.replace(".", "", 1).isdigit():
            t = float(opened)
        else:
            from datetime import datetime, timezone
            s = opened.replace("Z", "+00:00")
            t = datetime.fromisoformat(s).astimezone(timezone.utc).timestamp()
        if r["direction"] not in ("BUY", "SELL"):
            print(f"EXPORT_INVALID_DIRECTION: {r['direction']}")
            raise SystemExit(3)
        if r["instrument"] not in core.SIG_PAIRS:
            skipped_non_sig += 1   # counted, not replayed
            continue
        rows.append({
            "tradeId": r["tradeId"], "pair": r["instrument"],
            "dir_long": r["direction"] == "BUY", "opened_at": int(t),
        })
    meta["skippedNonSigPairs"] = skipped_non_sig
    return rows, meta


def build_pair_context(models):
    """Per-pair frozen context: M1 corpus, hourly decision times, model
    predictions and ATR risk units — identical sources to the TM
    campaign (frozen models, frozen eval dataset)."""
    import v2_tm_run as tmr
    ctx = {}
    for pair in core.SIG_PAIRS:
        d, names = tmr.load_npz(tmr.EVAL_DS, pair)
        X = np.column_stack([d[n] for n in names])
        pred = {k: models[k].predict(X) for k in models}
        m1 = core.load_pair_m1(tmr.EVAL_M1, pair)
        ctx[pair] = {
            "m1": m1,
            "dec_time": d[f"L{tmr.HORIZON}_dec_time"].astype("int64"),
            "atr": d["atr24h"].astype("float64"),
            "pred": pred,
            "pip": core.SIG_PIP_SIZE[pair],
        }
        print(f"[ctx {pair}] {len(ctx[pair]['dec_time'])} decisions",
              flush=True)
    return ctx


def make_cost_fn(pair: str):
    def cost_fn(entry, entry_t, exit_t):
        r = core.pepperstone_cost_pips(pair, float(entry),
                                       entry_time=int(entry_t),
                                       exit_time=int(exit_t))
        r["pip"] = core.SIG_PIP_SIZE[pair]
        return r
    return cost_fn


def map_entry(row: dict, ctx: dict):
    """Map one V1 entry onto the frozen context. Returns
    (replay_row | None, reason). Pure — fully unit-tested."""
    pair = row["pair"]
    c = ctx.get(pair)
    if c is None:
        return None, "pair_not_in_corpus"
    opened = int(row["opened_at"])
    dec_time = c["dec_time"]
    m1 = c["m1"]
    ct = m1["ct"].to_numpy()
    o = m1["o"].to_numpy()

    j = int(np.searchsorted(dec_time, opened, side="right")) - 1
    if j < 0:
        return None, "no_reference"
    if opened - int(dec_time[j]) > MAX_REFERENCE_AGE_S:
        return None, "stale_reference"
    i0 = int(np.searchsorted(ct, opened, side="right"))
    if i0 >= len(ct):
        return None, "no_path"
    i1 = int(np.searchsorted(ct, opened + HORIZON_S, side="right")) - 1
    if i1 <= i0:
        return None, "no_path"
    atr = float(c["atr"][j])
    if not np.isfinite(atr) or atr <= 0:
        return None, "no_atr"

    entry_price = float(o[i0])
    rt_cost = make_cost_fn(pair)(entry_price, int(ct[i0]), int(ct[i0]))[
        "roundTripPips"]
    pred = {k: float(c["pred"][k][j]) for k in ("mag", "mfe", "mae")}
    # the dur model predicts log-seconds-to-barrier; same clip as the TM run
    dur_s = float(np.clip(np.exp(float(c["pred"]["dur"][j])),
                          1800.0, HORIZON_S))
    veto = not tm.policy_params(
        "P5", pred["mag"], pred["mfe"], pred["mae"], dur_s, rt_cost,
        entry_price, c["pip"])["take"]

    return {
        "tradeId": row["tradeId"], "pair": pair, "dec_time": opened,
        "i0": i0, "i1": i1, "dir_long": bool(row["dir_long"]),
        "atr": atr, "entry_price": entry_price, "entry_t": int(ct[i0]),
        "mag": pred["mag"], "mfe": pred["mfe"], "mae": pred["mae"],
        "dur_s": dur_s, "veto": veto, "cost_fn": make_cost_fn(pair),
    }, None


def replay_all(export_rows, ctx_by_pair):
    """Map every V1 entry and simulate P0 and P4 on identical entries.
    Returns (replay_rows, exclusions)."""
    out, excluded = [], {}
    for row in export_rows:
        rr, reason = map_entry(row, ctx_by_pair)
        if rr is None:
            excluded[reason] = excluded.get(reason, 0) + 1
            continue
        m1 = ctx_by_pair[rr["pair"]]["m1"]
        p0p = tm.policy_params("P0", rr["mag"], rr["mfe"], rr["mae"],
                               rr["dur_s"], 0.0, rr["entry_price"],
                               core.SIG_PIP_SIZE[rr["pair"]])
        p4p = tm.policy_params("P4", rr["mag"], rr["mfe"], rr["mae"],
                               rr["dur_s"], 0.0, rr["entry_price"],
                               core.SIG_PIP_SIZE[rr["pair"]])
        t0 = tm.simulate_trade(m1, rr["i0"], rr["i1"], rr["dir_long"],
                               rr["atr"], p0p, rr["cost_fn"], rr["dec_time"])
        t4 = tm.simulate_trade(m1, rr["i0"], rr["i1"], rr["dir_long"],
                               rr["atr"], p4p, rr["cost_fn"], rr["dec_time"])
        if t0 is None or t4 is None:
            excluded["simulation_none"] = excluded.get("simulation_none",
                                                       0) + 1
            continue
        rr["P0"], rr["P4"] = t0, t4
        out.append(rr)
    return out, excluded


def summarize(rows, label):
    """Stats block for one policy set of rows (net-ATR per trade)."""
    def block(key):
        net = np.array([r[key]["net_atr"] for r in rows], dtype="float64")
        if not len(net):
            return {"n": 0}
        blk = tm.block_boot_mean(net, n_boot=9999, seed=core.SIG_SEED)
        wins, losses = net[net > 0], net[net <= 0]
        mfe = np.array([r[key]["mfe_exit_atr"] for r in rows])
        m = mfe > 0.1
        return {
            "n": len(net), "mean_net_atr": float(net.mean()),
            "mbb": {k: blk[k] for k in ("low", "high", "p")},
            "win_rate": float(len(wins) / len(net)),
            "avg_loss": float(losses.mean()) if len(losses) else None,
            "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
            if losses.sum() != 0 else None,
            "retention": float(np.mean(net[m] / mfe[m])) if m.any() else None,
            "mean_hold_hours": float(np.mean(
                [r[key]["hold_s"] for r in rows]) / 3600.0),
            "mean_cost_pips": float(np.mean(
                [r[key]["cost_pips"] for r in rows])),
        }
    res = {"label": label, "n": len(rows), "P0": block("P0"),
           "P4": block("P4")}
    if rows:
        xs = [r["P4"]["net_atr"] for r in rows]
        ys = [r["P0"]["net_atr"] for r in rows]
        res["delta_P4_minus_P0"] = tm.paired_boot_diff(xs, ys, n_boot=9999,
                                                       seed=core.SIG_SEED)
        for pol in ("P0", "P4"):
            trades = []
            for r in rows:
                t = dict(r[pol])
                t["pair"] = r["pair"]
                trades.append(t)   # stop_atr comes from simulate_trade
            res[f"portfolio_{pol}"] = tm.portfolio(trades)
        kept = [r for r in rows if not r["veto"]]
        vetoed = [r for r in rows if r["veto"]]
        res["P5_overlay"] = {
            "n_kept": len(kept), "n_vetoed": len(vetoed),
            "veto_rate": float(len(vetoed) / len(rows)),
            "P0_mean_kept": float(np.mean([r["P0"]["net_atr"]
                                           for r in kept])) if kept else None,
            "P0_mean_vetoed": float(np.mean([r["P0"]["net_atr"]
                                             for r in vetoed]))
            if vetoed else None,
        }
        if kept and vetoed:
            res["P5_overlay"]["selection_value_boot"] = subset_diff_boot(
                [r["P0"]["net_atr"] for r in kept],
                [r["P0"]["net_atr"] for r in vetoed])
    return res


def subset_diff_boot(kept, vetoed, n_boot=9999, seed=core.SIG_SEED):
    """H3: two-subset moving-block bootstrap of mean(kept) -
    mean(vetoed); one-sided p = P(diff <= 0). Returns None when either
    subset is too small for a block bootstrap (pre-registered guard)."""
    a = np.asarray(kept, dtype="float64")
    b = np.asarray(vetoed, dtype="float64")
    a, b = a[np.isfinite(a)], b[np.isfinite(b)]
    if len(a) < 16 or len(b) < 16:
        return None

    def mbb_sample(v, rng):
        n = len(v)
        blk = core.choose_block_length(n, core.lag1_autocorr(v))
        nblocks = int(np.ceil(n / blk))
        starts = rng.integers(0, n - blk + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(blk)[None, :]).ravel()[:n]
        return v[idx].mean()

    rng = np.random.default_rng(seed)
    diffs = np.empty(n_boot)
    for i in range(n_boot):
        diffs[i] = mbb_sample(a, rng) - mbb_sample(b, rng)
    lo, hi = np.quantile(diffs, [0.025, 0.975])
    return {
        "diff": float(a.mean() - b.mean()),
        "low": float(lo), "high": float(hi),
        "p_one_sided": float((np.count_nonzero(diffs <= 0) + 1)
                             / (n_boot + 1)),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--export-csv", required=True)
    ap.add_argument("--export-manifest", required=True)
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()

    t0 = time.time()
    import v2_tm_run as tmr
    export_rows, meta = load_export(args.export_csv, args.export_manifest)
    print(f"export: {len(export_rows)} six-pair rows "
          f"(manifest rows={meta.get('rows')})", flush=True)

    models = tmr.frozen_models()
    ctx = build_pair_context(models)
    rows, excluded = replay_all(export_rows, ctx)
    print(f"replay: {len(rows)} evaluable entries, excluded={excluded} "
          f"({time.time()-t0:.0f}s)", flush=True)

    untouched = [r for r in rows
                 if UNTOUCHED[0] <= r["dec_time"] < UNTOUCHED[1]]
    res = {
        "scenario": "SIG_TM2_V1_ENTRY_REPLAY",
        "preregistration": PREREG,
        "export": {"csv": args.export_csv,
                   "csvSha256": meta.get("csvSha256"),
                   "manifestSha256": sha256_text(
                       open(args.export_manifest, encoding="utf-8").read()),
                   "rows": meta.get("rows"), "first": meta.get("firstOpenedAt"),
                   "last": meta.get("lastOpenedAt")},
        "excluded": excluded,
        "sufficient_n": len(rows) >= MIN_N,
        "full_set": summarize(rows, "full"),
        "untouched": summarize(untouched, "untouched_2026_04_10"),
    }

    # Holm across the pre-registered family (only if sufficient n)
    if res["sufficient_n"]:
        pvals = {}
        for key, blk in (("H1_full", res["full_set"]),
                         ("H2_untouched", res["untouched"])):
            d = blk.get("delta_P4_minus_P0") or {}
            if d.get("p") is not None:
                pvals[key] = d["p"]
        sv = (res["full_set"].get("P5_overlay") or {}).get(
            "selection_value_boot")
        if sv is not None:
            pvals["H3_veto_selection"] = sv["p_one_sided"]
        res["holm"] = core.holm_adjust(pvals) if pvals else None
    else:
        res["status"] = "INSUFFICIENT_N"
        res["note"] = (f"fewer than {MIN_N} evaluable entries; no claims "
                       "are made (pre-registered guard)")

    with open(args.out, "w") as f:
        json.dump(res, f, indent=1)
    print("saved:", args.out, flush=True)
    print("status:", res.get("status", "EVALUATED"), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
