#!/usr/bin/env python3
"""
V2 TM3 — exit-intelligence campaign runner (SIG-TM3 pre-registration:
docs/research/AI_ENGINE_V2_TM3_PREREGISTRATION_20261130.md).

Arms on IDENTICAL frozen campaign entries:
  Q0 naive · Q1 = P4 (baseline) · Q2 +APR · Q3 +ELD · Q4 +DET ·
  Q5 regime map · Q6 combined.
Windows: test (2026-01..03, reference), beyond (2026-04..10, PRIMARY),
fresh2 (2026-11-02..13, independent untouched OOS).

Chunked execution (sandbox-safe):
  --phase pair --pair EURUSD   rows + 7 arms + checkpoint (both
                               datasets: beyond-grid + fresh2)
  --phase aggregate            windows, paired MBB deltas, Holm,
                               H2 winner-preservation guard, OOS,
                               regime table, verdict JSON
Cache: /home/z/my-project/data/tm3-cache/ (never committed). The
chunking is engineering only — every scientific parameter is identical
to the single-shot pre-registration.

Research-only. Never order authority. The frozen engine is imported,
never modified; the frozen models are reused from the TMD1 cache.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time

import numpy as np

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm3_engine as tm3
import v2_tm_engine as tm

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
VIEW = "/home/z/my-project/data/m1-tm2-replay-20261130"
VINTAGE = f"{RUNS}/dataset-tm2-20261130/corpus-vintage.json"
MODELS = "/home/z/my-project/data/tmd1-cache/models.joblib"
CACHE = "/home/z/my-project/data/tm3-cache"
OUT = f"{RUNS}/sig-tm3-20261130.json"
PREREG = "docs/research/AI_ENGINE_V2_TM3_PREREGISTRATION_20261130.md"
COVERAGE_GAP_MAX_S = 100 * 3600
REASON_CODES = {"sl": 0, "lock": 1, "early_cut": 2, "trail": 3,
                "tp": 4, "time": 5}
REASON_NAMES = {v: k for k, v in REASON_CODES.items()}
TRADE_FIELDS = ("dec_time", "entry_time", "exit_time", "reason",
                "bars_held", "gross_atr", "net_atr", "net_pips",
                "cost_pips", "mfe_exit_atr", "stop_atr", "hold_s",
                "net_R", "atr_pips")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def windows() -> dict:
    import v2_tm_run as tmr
    return dict(tmr.WINDOWS)


def load_models():
    import joblib
    return joblib.load(MODELS)


def locate_bars(ct, t: int, horizon_s: int):
    """TMD1 Amendment #1 bar location + the TM3 §1 dec-close check is
    done by the caller (which owns the npz close). Returns
    (jd, i0, i1, None) or (None, None, None, reason)."""
    jd = int(np.searchsorted(ct, t, side="right")) - 1
    if jd < 0 or int(ct[jd]) != t:
        return None, None, None, "no_decision_bar"
    i1 = int(np.searchsorted(ct, t + horizon_s, side="right")) - 1
    if i1 <= jd + 1:
        return None, None, None, "no_path"
    gaps = np.diff(ct[jd:i1 + 1])
    if len(gaps) and float(gaps.max()) > COVERAGE_GAP_MAX_S:
        return None, None, None, "coverage_gap"
    return jd, jd + 1, i1, None


def build_rows(models, pair: str, ds_dir: str):
    """Rows for one pair from a dataset npz + the frozen M1 view.
    Fail-closed per row: the located decision bar's close must equal
    the dataset's L240_dec_close (pre-registration §1)."""
    import v2_tm_run as tmr
    d, names = tmr.load_npz(ds_dir, pair)
    X = np.column_stack([d[n] for n in names])
    pred = {k: models[k].predict(X) for k in models}
    m1 = core.load_pair_m1(VIEW, pair)
    ct = m1["ct"].to_numpy()
    o = m1["o"].to_numpy()
    cl = m1["c"].to_numpy()
    dec_time = d["L240_dec_time"]
    dir_long = d["L240_dirLong"]
    atr = d["atr24h"]
    ret = d["L240_ret"]
    dec_close = d["L240_dec_close"]
    pip = core.SIG_PIP_SIZE[pair]
    rows = []
    excluded = {"no_decision_bar": 0, "coverage_gap": 0, "no_path": 0,
                "no_atr": 0, "close_mismatch": 0}
    for j in range(len(dec_time)):
        t = int(dec_time[j])
        if not np.isfinite(ret[j]) or not np.isfinite(atr[j]) or atr[j] <= 0:
            excluded["no_atr"] += 1
            continue
        jd, i0, i1, reason = locate_bars(ct, t, tmr.HORIZON * 60)
        if i0 is None:
            excluded[reason] += 1
            continue
        if not np.isclose(float(cl[jd]), float(dec_close[j]),
                          rtol=1e-12, atol=0.0):
            excluded["close_mismatch"] += 1
            continue
        entry_price = float(o[i0])
        entry_t = int(ct[i0])

        def cost_fn(e, et, xt, _pair=pair):
            r = core.pepperstone_cost_pips(_pair, float(e),
                                           entry_time=int(et),
                                           exit_time=int(xt))
            r["pip"] = core.SIG_PIP_SIZE[_pair]
            return r

        rt = cost_fn(entry_price, entry_t, entry_t)["roundTripPips"]
        rows.append({
            "pair": pair, "dec_time": t, "i0": i0, "i1": i1,
            "dir_long": bool(dir_long[j]), "atr": float(atr[j]),
            "atr24h": float(atr[j]),
            "entry_price": entry_price, "entry_t": entry_t,
            "mag": float(pred["mag"][j]), "mfe": float(pred["mfe"][j]),
            "mae": float(pred["mae"][j]),
            "dur_s": float(np.clip(np.exp(pred["dur"][j]),
                                   1800.0, tmr.HORIZON * 60.0)),
            "rt_cost_pips": float(rt), "pip": float(pip),
            "cost_fn": cost_fn, "atr_pips": float(atr[j]) / pip,
            "session": tm3.session_of(t),
            "regime": tm3.vol_regime(float(atr[j])),
        })
    del m1
    print(f"[rows {pair} {os.path.basename(ds_dir)}] {len(rows)} "
          f"evaluable decisions (excluded: {excluded})", flush=True)
    return rows, excluded


def simulate_arms(rows, m1_by_pair):
    out = {}
    for arm in tm3.ARMS:
        trades = []
        for r in rows:
            params = tm3.arm_params(
                arm, r["mag"], r["mfe"], r["mae"], r["dur_s"],
                r["rt_cost_pips"], r["entry_price"], r["pip"],
                r["atr"], r["atr24h"])
            if not params["take"]:
                continue
            tr = tm3.simulate_trade_tm3(
                m1_by_pair[r["pair"]], r["i0"], r["i1"], r["dir_long"],
                r["atr"], params, r["cost_fn"], r["dec_time"])
            if tr is None:
                continue
            tr["pair"] = r["pair"]
            tr["dec_time"] = r["dec_time"]
            tr["atr_pips"] = r["atr_pips"]
            tr["net_R"] = tr["net_atr"] / tr["stop_atr"] \
                if tr["stop_atr"] > 0 else float("nan")
            tr["session"] = r["session"]
            tr["regime"] = r["regime"]
            trades.append(tr)
        out[arm] = trades
        print(f"[{arm}] {len(trades)} trades", flush=True)
    return out


def trades_to_npz(trades):
    cols = {f: np.array([t[f] for t in trades], dtype="float64")
            for f in TRADE_FIELDS if f not in ("reason", "session",
                                               "regime")}
    cols["reason"] = np.array([REASON_CODES[t["reason"]] for t in trades],
                              dtype="int8")
    cols["session"] = np.array([t["session"] for t in trades])
    cols["regime"] = np.array([t["regime"] for t in trades])
    return cols


def npz_to_trades(npz, pair):
    trades = []
    n = len(npz["dec_time"])
    for i in range(n):
        trades.append({
            "pair": pair, "dec_time": int(npz["dec_time"][i]),
            "net_atr": float(npz["net_atr"][i]),
            "net_R": float(npz["net_R"][i]),
            "reason": REASON_NAMES[int(npz["reason"][i])],
            "cost_pips": float(npz["cost_pips"][i]),
            "mfe_exit_atr": float(npz["mfe_exit_atr"][i]),
            "stop_atr": float(npz["stop_atr"][i]),
            "hold_s": int(npz["hold_s"][i]),
            "atr_pips": float(npz["atr_pips"][i]),
            "session": str(npz["session"][i]),
            "regime": str(npz["regime"][i]),
            "entry_time": int(npz["entry_time"][i]),
            "exit_time": int(npz["exit_time"][i]),
        })
    return trades


def phase_pair(pair: str):
    import v2_tm_run as tmr
    os.makedirs(CACHE, exist_ok=True)
    out_path = f"{CACHE}/pair_{pair}.npz"
    if os.path.exists(out_path):
        print(f"{pair} already checkpointed", flush=True)
        return
    models = load_models()
    payload = {}
    for tag, ds in (("beyond", tmr.EVAL_DS),
                    ("fresh2", f"{RUNS}/dataset-fresh2")):
        rows, excluded = build_rows(models, pair, ds)
        m1 = core.load_pair_m1(VIEW, pair)
        sim = simulate_arms(rows, {"EURUSD": m1, "GBPUSD": m1,
                                   "USDJPY": m1, "AUDUSD": m1,
                                   "USDCAD": m1, "USDCHF": m1,
                                   pair: m1})
        del m1
        for arm, trades in sim.items():
            cols = trades_to_npz(trades)
            payload.update({f"{tag}.{arm}.{k}": v
                            for k, v in cols.items()})
        payload[f"{tag}.excluded"] = np.array(json.dumps(excluded))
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
        "avg_win_R": float(wins.mean()) if len(wins) else None,
        "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
        if losses.sum() != 0 else None,
        "retention": float(np.mean(ret)) if ret is not None else None,
        "mean_cost_pips": float(np.mean([t["cost_pips"] for t in trades])),
        "mean_hold_hours": float(np.mean(
            [t["hold_s"] for t in trades]) / 3600.0),
        "reasons": reasons,
        "median_cost_over_risk": float(np.nanmedian(cr)),
        "portfolio": tm.portfolio(trades),
    }


def paired_delta(trades_a, trades_b):
    """Paired mean(net_R_a - net_R_b) on identical (pair, dec_time)."""
    ka = {(t["pair"], t["dec_time"]): t["net_R"] for t in trades_a}
    kb = {(t["pair"], t["dec_time"]): t["net_R"] for t in trades_b}
    common = sorted(set(ka) & set(kb))
    if len(common) < 8:
        return {"n": len(common), "diff": None}
    xs = [ka[k] for k in common]
    ys = [kb[k] for k in common]
    out = tm.paired_boot_diff(xs, ys, n_boot=9999, seed=core.SIG_SEED)
    out["mean_a_on_common"] = float(np.mean(xs))
    out["mean_b_on_common"] = float(np.mean(ys))
    return out


def winner_guard(trades_qk, trades_q1, tol_r=0.015, flip_frac_max=0.10):
    """H2: winner preservation on S = {Q1 winners} (pre-registered)."""
    k1 = {(t["pair"], t["dec_time"]): t["net_R"] for t in trades_q1}
    kk = {(t["pair"], t["dec_time"]): t["net_R"] for t in trades_qk}
    s = [k for k in k1 if k1[k] > 0 and k in kk]
    if not s:
        return {"n_S": 0, "pass": None}
    q1v = np.array([k1[k] for k in s])
    qkv = np.array([kk[k] for k in s])
    mean_drop = float(q1v.mean() - qkv.mean())
    flip_frac = float(np.mean(qkv <= 0))
    return {
        "n_S": len(s),
        "mean_Q1_on_S": float(q1v.mean()),
        "mean_Qk_on_S": float(qkv.mean()),
        "mean_drop_R": mean_drop,
        "winners_to_nonpositive_frac": flip_frac,
        "tolerance_R": tol_r,
        "max_flip_frac": flip_frac_max,
        "pass": bool(mean_drop <= tol_r and flip_frac <= flip_frac_max),
    }


def regime_table(trades_by_arm):
    """Descriptive per (vol-regime x session) evidence (item 4)."""
    cells = {}
    q1 = {(t["pair"], t["dec_time"]): t for t in trades_by_arm["Q1"]}
    for arm in tm3.ARMS:
        for t in trades_by_arm[arm]:
            key = (t["regime"], t["session"])
            if key not in cells:
                cells[key] = {a: [] for a in tm3.ARMS}
            cells[key][arm].append(t["net_R"])
            cells[key].setdefault("_q1win", [])
    out = {}
    for (regime, session), arms in sorted(cells.items()):
        row = {}
        for arm in tm3.ARMS:
            v = np.array(arms[arm], dtype="float64")
            if len(v):
                row[arm] = {"n": int(len(v)),
                            "mean_net_R": float(v.mean()),
                            "avg_loss_R": float(v[v <= 0].mean())
                            if (v <= 0).any() else None}
        # harmed winners vs Q1 in this cell
        harmed = 0
        q1_win = 0
        for k, t in q1.items():
            if t["regime"] == regime and t["session"] == session \
                    and t["net_R"] > 0:
                q1_win += 1
        for arm in ("Q2", "Q3", "Q4", "Q5", "Q6"):
            kk = {(t["pair"], t["dec_time"]): t["net_R"]
                  for t in trades_by_arm[arm]}
            hw = sum(1 for k, t in q1.items()
                     if t["regime"] == regime and t["session"] == session
                     and t["net_R"] > 0 and k in kk and kk[k] <= 0)
            row[f"harmed_winners_{arm}"] = hw
        row["q1_winners"] = q1_win
        out[f"{regime}/{session}"] = row
    return out


def phase_aggregate(out_path: str):
    import v2_tm_run as tmr
    arms = tm3.ARMS
    trades = {w: {a: [] for a in arms}
              for w in ("test", "beyond", "fresh2")}
    coverage = {}
    for pair in tmr.PAIRS:
        npz = np.load(f"{CACHE}/pair_{pair}.npz")
        for tag, wname in (("beyond", "test"), ("beyond", "beyond"),
                           ("fresh2", "fresh2")):
            cov_key = f"{tag}.{wname}.{pair}"
            if cov_key not in coverage:
                coverage[cov_key] = None
        cov_b = json.loads(str(npz["beyond.excluded"]))
        cov_f = json.loads(str(npz["fresh2.excluded"]))
        coverage[f"beyond.{pair}"] = cov_b
        coverage[f"fresh2.{pair}"] = cov_f
        lo_test, hi_test = windows()["test"]
        lo_b, hi_b = windows()["beyond"]
        for arm in arms:
            sub = {k[len("beyond.") + len(arm) + 1:]: npz[k]
                   for k in npz.files
                   if k.startswith(f"beyond.{arm}.")}
            for t in npz_to_trades(sub, pair):
                if lo_test <= t["dec_time"] < hi_test:
                    trades["test"][arm].append(t)
                elif lo_b <= t["dec_time"] < hi_b:
                    trades["beyond"][arm].append(t)
            subf = {k[len("fresh2.") + len(arm) + 1:]: npz[k]
                    for k in npz.files
                    if k.startswith(f"fresh2.{arm}.")}
            trades["fresh2"][arm].extend(npz_to_trades(subf, pair))

    res = {
        "scenario": "SIG_TM3_EXIT_INTELLIGENCE",
        "preregistration": PREREG,
        "seed": core.SIG_SEED,
        "arms": list(arms),
        "coverage_exclusions": coverage,
        "corpus_view": VIEW,
        "corpus_vintage_sha256": sha256_file(VINTAGE),
        "models_sha256": sha256_file(MODELS),
        "windows": {},
    }
    for wname, tset in trades.items():
        win = {}
        key_sets = {}
        for arm in arms:
            key_sets[arm] = {(t["pair"], t["dec_time"]): t
                             for t in tset[arm]}
            win[arm] = stats_block(tset[arm])
        for arm in ("Q2", "Q3", "Q4", "Q5", "Q6"):
            win[f"delta_{arm}_minus_Q1_net_R"] = paired_delta(
                tset[arm], tset["Q1"])
        win["delta_Q1_minus_Q0_net_R"] = paired_delta(
            tset["Q1"], tset["Q0"])
        for arm in ("Q2", "Q3", "Q4", "Q5", "Q6"):
            win[f"winner_guard_{arm}"] = winner_guard(
                tset[arm], tset["Q1"])
        res["windows"][wname] = win
        print(f"[{wname}] " + " ".join(
            f"{a}:{win[a]['mean_net_R']:+.4f}" for a in arms),
            flush=True)

    beyond = res["windows"]["beyond"]
    pvals = {}
    for arm in ("Q2", "Q3", "Q4", "Q5", "Q6"):
        d = beyond.get(f"delta_{arm}_minus_Q1_net_R", {})
        if d.get("p") is not None:
            pvals[f"H1_{arm}_loss_reduction"] = d["p"]
    res["holm_beyond_H1"] = core.holm_adjust(pvals) if pvals else None

    res["verdicts"] = {}
    for arm in ("Q2", "Q3", "Q4", "Q5", "Q6"):
        h1 = (res["holm_beyond_H1"] or {}).get(
            f"H1_{arm}_loss_reduction", 1.0)
        d = beyond.get(f"delta_{arm}_minus_Q1_net_R", {})
        h1_pass = bool(h1 < 0.05 and (d.get("diff") or 0) > 0)
        g = beyond.get(f"winner_guard_{arm}", {})
        h2_pass = g.get("pass")
        oos = res["windows"]["fresh2"].get(
            f"delta_{arm}_minus_Q1_net_R", {})
        oos_diff, oos_low = oos.get("diff"), oos.get("low")
        oos_high = oos.get("high")
        if oos_diff is None:
            oos_status = "OOS_INSUFFICIENT_N"
        elif oos_diff > 0 and oos_low is not None and oos_low > 0:
            oos_status = "OOS_CONFIRMED"
        elif oos_diff < 0 and oos_high is not None and oos_high < 0:
            oos_status = "OOS_FAILED"
        else:
            oos_status = "OOS_INCONCLUSIVE"
        verdict = "FAIL_H1"
        if h1_pass and h2_pass:
            verdict = "PASS"
        elif h1_pass and h2_pass is False:
            verdict = "PASS_H1_FAIL_H2"
        elif h1_pass and h2_pass is None:
            verdict = "PASS_H1_NO_WINNERS"
        res["verdicts"][arm] = {
            "holm_p_H1": h1, "delta_beyond": d.get("diff"),
            "H1_pass": h1_pass, "H2_pass": h2_pass,
            "oos_status": oos_status, "oos_delta": oos_diff,
            "verdict": verdict,
        }

    res["regime_table_beyond"] = regime_table(trades["beyond"])
    res["sanity_Q1_minus_Q0_beyond"] = beyond[
        "delta_Q1_minus_Q0_net_R"]

    commit = subprocess.run(
        ["git", "-C", "/home/z/my-project/repo", "rev-parse", "HEAD"],
        capture_output=True, text=True).stdout.strip()
    res["code_commit"] = commit

    with open(out_path, "w") as f:
        json.dump(res, f, indent=1, default=str)
    print("saved:", out_path, flush=True)
    for arm, v in res["verdicts"].items():
        print(f"  {arm}: {v['verdict']} "
              f"(Δ={v['delta_beyond']}, {v['oos_status']})", flush=True)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", required=True,
                    choices=("pair", "aggregate"))
    ap.add_argument("--pair", default=None)
    ap.add_argument("--out", default=OUT)
    args = ap.parse_args()
    t0 = time.time()
    if args.phase == "pair":
        if not args.pair:
            ap.error("--pair required for --phase pair")
        phase_pair(args.pair)
    else:
        phase_aggregate(args.out)
    print(f"[tm3] phase {args.phase} done in {time.time()-t0:.0f}s",
          flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
