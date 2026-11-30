#!/usr/bin/env python3
"""
V2 TM2 — replay the frozen TM management layer on the V1 Champion's
ACTUAL Pepperstone cTrader DEMO entries (SIG-TM2 pre-registration +
Amendment #2:
docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md,
docs/research/AI_ENGINE_V2_TM2_AMENDMENT2_20261130.md).

Arms compared on IDENTICAL actual entries:
  V1  — the actual broker outcomes recorded in the export (realized
        net, descriptive);
  P0  — identical-entry naive management baseline (SL/TP 1 ATR, 240 min);
  P1/P2/P3 — individually isolated exit-management enhancements
        (adaptive barriers / duration exits / trailing only);
  P4  — full AI management;
  P5  — cost-aware veto overlay (per-entry flag + all-decision
        accounting incl. abstentions).

Entries use the ACTUAL executed entry prices from the export (never
silently substituted bar opens — the basis offset is recorded and
reported). Single-shot: runs once on the frozen export; any re-run
requires a new pre-registration.

Usage:
  python3 v2_tm2_run.py --export-csv CSV --export-manifest JSON [--out FILE]

Exit codes: 0 ok (or INSUFFICIENT_N recorded) · 3 export/coverage
failure. Research-only. Never order authority. No production imports.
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
MIN_N = 100                  # Amendment #2: DEMO-scale INSUFFICIENT_N guard
COVERAGE_ABORT_FRAC = 0.10   # >10% exclusions => DATA_COVERAGE abort
ISOLATED_POLICIES = ("P0", "P1", "P2", "P3", "P4")
PREREG = "docs/research/AI_ENGINE_V2_TM2_PREREGISTRATION_20261130.md"
AMENDMENT2 = "docs/research/AI_ENGINE_V2_TM2_AMENDMENT2_20261130.md"

# Derived UTC boundary (review finding 1; was hand-typed 1793577600 =
# 2026-11-02T00:00Z, not the documented 2026-11-01). The DEMO evidence
# window (post 2026-11-14) is classified per Amendment #2: SIG-out-of-fit
# and beyond the HX sealed-test window, but within the HX corpus
# collection range — provenance disclosed, never labelled 'untouched'.
OUT_OF_FIT_START = core.utc_epoch("2026-04-01")
DEMO_PERIOD_START = core.utc_epoch("2026-11-14")

# Export schema v3 (v1_signal_history_export.cjs, schemaVersion 3 —
# review finding 2: verified gross/net semantics separation, account
# currency, per-row evidence status).
EXPORT_COLUMNS = [
    "tradeRef", "instrument", "direction", "openedAt", "closedAt",
    "accountCurrency", "entryPrice", "exitPrice", "lotSize",
    "realizedPnlGross", "realisedPnlSemantics", "grossReconciliation",
    "commission", "swap", "netPnlUsd", "priceImpliedGrossPnlUsd",
    "pnlComposition", "maxFavorablePnl", "maxAdversePnl", "mfeMaeSource",
    "pathObservationCount", "pathLastObservedAt", "closeReason",
    "stopLoss", "takeProfit", "trailingStopPips", "entryEvidenceFills",
    "entryEvidenceVwap", "entryEvidenceStatus", "exitEvidenceFills",
    "exitEvidenceVwap", "exitEvidenceStatus", "signalSource",
    "externalProviderCode", "executionAuthorityPath", "strategyRoute",
    "decisionPolicyVersion", "modelVersion", "timeframe",
    "preEntryDecisionRoute", "preEntryDecisionAt", "preEntryDecisionLink",
]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_ts(v: str) -> float:
    """Epoch seconds from ISO-8601 UTC or epoch-seconds strings."""
    if not v:
        return float("nan")
    if v.replace(".", "", 1).isdigit():
        return float(v)
    from datetime import datetime, timezone
    return datetime.fromisoformat(v.replace("Z", "+00:00")) \
        .astimezone(timezone.utc).timestamp()


def load_export(csv_path: str, manifest_path: str):
    """Load + fail-closed validate the frozen V1 DEMO export. Returns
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
    if meta.get("schemaVersion") != 3:
        print(f"EXPORT_WRONG_SCHEMA: expected v3, got "
              f"{meta.get('schemaVersion')}")
        raise SystemExit(3)
    if meta.get("scope", {}).get("brokerId") != "pepperstone-ctrader" \
            or meta.get("scope", {}).get("accountType") != "DEMO":
        print("EXPORT_WRONG_SCOPE: not a pepperstone-ctrader DEMO export")
        raise SystemExit(3)
    reader = csv.DictReader(text.splitlines())
    if reader.fieldnames != EXPORT_COLUMNS:
        print(f"EXPORT_INVALID_COLUMNS: {reader.fieldnames}")
        raise SystemExit(3)
    rows = []
    skipped_non_sig = 0
    bad_rows = 0
    for r in reader:
        opened = parse_ts(r["openedAt"])
        if not np.isfinite(opened):
            bad_rows += 1
            continue
        if r["direction"] not in ("BUY", "SELL"):
            print(f"EXPORT_INVALID_DIRECTION: {r['direction']}")
            raise SystemExit(3)
        if r["instrument"] not in core.SIG_PAIRS:
            skipped_non_sig += 1   # counted, not replayed
            continue
        entry_price = float(r["entryPrice"]) if r["entryPrice"] else None
        if entry_price is None or not (entry_price > 0):
            print(f"EXPORT_INVALID_ENTRY_PRICE: {r['tradeRef']}")
            raise SystemExit(3)
        if r["accountCurrency"] != "USD":
            print(f"EXPORT_WRONG_ACCOUNT_CURRENCY: {r['tradeRef']} "
                  f"{r['accountCurrency']}")
            raise SystemExit(3)
        # Review finding 2: netPnlUsd is the recorded NET P&L under the
        # exporter-verified sign convention ('' when costs are incomplete).
        net = float(r["netPnlUsd"]) if r["netPnlUsd"] else None
        rows.append({
            "tradeRef": r["tradeRef"], "pair": r["instrument"],
            "dir_long": r["direction"] == "BUY",
            "opened_at": int(opened),
            "entry_price_actual": entry_price,
            "lot_size": float(r["lotSize"]) if r["lotSize"] else None,
            "v1_net_pnl": net,
            "v1_pnl_composition": r["pnlComposition"],
            "v1_pnl_semantics": r["realisedPnlSemantics"],
            "v1_gross_reconciliation": r["grossReconciliation"],
            "v1_price_implied_gross_usd": (
                float(r["priceImpliedGrossPnlUsd"])
                if r["priceImpliedGrossPnlUsd"] else None),
            "close_reason": r["closeReason"],
            "strategy_route": r["strategyRoute"],
        })
    meta["skippedNonSigPairs"] = skipped_non_sig
    meta["badRows"] = bad_rows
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
        tmr.verify_corpus_alignment(m1, d, pair)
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
    """Map one actual V1 DEMO entry onto the frozen context. Returns
    (replay_row | None, reason). Pure — fully unit-tested.

    The ACTUAL executed entry price is carried through (Amendment #2);
    the entry bar is the first M1 bar closing after the entry moment."""
    pair = row["pair"]
    c = ctx.get(pair)
    if c is None:
        return None, "pair_not_in_corpus"
    opened = int(row["opened_at"])
    dec_time = c["dec_time"]
    m1 = c["m1"]
    ct = m1["ct"].to_numpy()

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

    entry_price = float(row["entry_price_actual"])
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
        "tradeRef": row["tradeRef"], "pair": pair, "dec_time": opened,
        "i0": i0, "i1": i1, "dir_long": bool(row["dir_long"]),
        "atr": atr, "entry_price": entry_price, "entry_t": int(ct[i0]),
        "mag": pred["mag"], "mfe": pred["mfe"], "mae": pred["mae"],
        "dur_s": dur_s, "veto": veto, "cost_fn": make_cost_fn(pair),
        "v1_net_pnl": row["v1_net_pnl"],
        "v1_pnl_composition": row["v1_pnl_composition"],
        "lot_size": row.get("lot_size"),
    }, None


def replay_all(export_rows, ctx_by_pair):
    """Map every V1 entry and simulate the policy ladder on identical
    actual entries. Returns (replay_rows, exclusions, coverage).

    coverage (review finding 5): entry path basis distribution (tick /
    actual_close_only / bar_open), ambiguous-entry-bar count (entry-bar
    extremes crossed a barrier but may pre-date the fill — outcome
    unknowable from bars, disclosed) and tick path coverage."""
    out, excluded = [], {}
    basis_counts = {"tick": 0, "actual_close_only": 0, "bar_open": 0}
    ambiguous_entry_bar = 0
    for row in export_rows:
        rr, reason = map_entry(row, ctx_by_pair)
        if rr is None:
            excluded[reason] = excluded.get(reason, 0) + 1
            continue
        m1 = ctx_by_pair[rr["pair"]]["m1"]
        pip = core.SIG_PIP_SIZE[rr["pair"]]
        for pol in ISOLATED_POLICIES:
            pp = tm.policy_params(pol, rr["mag"], rr["mfe"], rr["mae"],
                                  rr["dur_s"], 0.0, rr["entry_price"], pip)
            t = tm.simulate_trade(m1, rr["i0"], rr["i1"], rr["dir_long"],
                                  rr["atr"], pp, rr["cost_fn"],
                                  rr["dec_time"],
                                  entry_price=rr["entry_price"])
            if t is None:
                excluded["simulation_none"] = \
                    excluded.get("simulation_none", 0) + 1
                break
            rr[pol] = t
        else:
            basis = rr["P0"]["entry_path_basis"]
            basis_counts[basis] = basis_counts.get(basis, 0) + 1
            if rr["P0"]["ambiguous_entry_bar"]:
                ambiguous_entry_bar += 1
            out.append(rr)
    coverage = {
        "entry_path_basis": basis_counts,
        "ambiguous_entry_bar": ambiguous_entry_bar,
        "tick_path_trades": basis_counts.get("tick", 0),
        "note": "intraminute actual fills: the entry bar is represented "
                "by post-fill observations only (ticks when available, "
                "otherwise the entry-bar close); entry-bar extremes that "
                "crossed a barrier are counted as ambiguous, never booked",
    }
    return out, excluded, coverage


def summarize(rows, label):
    """Stats block for the policy ladder on one set of rows."""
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
            "avg_win": float(wins.mean()) if len(wins) else None,
            "avg_loss": float(losses.mean()) if len(losses) else None,
            "profit_factor_per_trade": float(wins.sum() / abs(losses.sum()))
            if losses.sum() != 0 else None,
            "retention": float(np.mean(net[m] / mfe[m])) if m.any() else None,
            "mean_hold_hours": float(np.mean(
                [r[key]["hold_s"] for r in rows]) / 3600.0),
            "mean_cost_pips": float(np.mean(
                [r[key]["cost_pips"] for r in rows])),
        }
    res = {"label": label, "n": len(rows),
           **{k: block(k) for k in ISOLATED_POLICIES}}
    if rows:
        for pol in ISOLATED_POLICIES[1:]:
            xs = [r[pol]["net_atr"] for r in rows]
            ys = [r["P0"]["net_atr"] for r in rows]
            res[f"delta_{pol}_minus_P0"] = tm.paired_boot_diff(
                xs, ys, n_boot=9999, seed=core.SIG_SEED)
        for pol in ISOLATED_POLICIES:
            trades = []
            for r in rows:
                t = dict(r[pol])
                t["pair"] = r["pair"]
                trades.append(t)   # stop_atr comes from simulate_trade
            res[f"portfolio_{pol}"] = tm.portfolio(trades)
        # All-decision accounting for the P5 overlay (review finding 6):
        # vetoed entries are abstentions — the unconditional per-decision
        # expectation books 0 for them, so selection cannot masquerade
        # as edge.
        kept = [r for r in rows if not r["veto"]]
        vetoed = [r for r in rows if r["veto"]]
        all_dec_p4 = [r["P4"]["net_atr"] if not r["veto"] else 0.0
                      for r in rows]
        res["P5_overlay"] = {
            "n_kept": len(kept), "n_vetoed": len(vetoed),
            "veto_rate": float(len(vetoed) / len(rows)),
            "P0_mean_kept": float(np.mean([r["P0"]["net_atr"]
                                           for r in kept])) if kept else None,
            "P0_mean_vetoed": float(np.mean([r["P0"]["net_atr"]
                                             for r in vetoed]))
            if vetoed else None,
            "all_decision_mean_P4_incl_abstentions":
                float(np.mean(all_dec_p4)),
            "portfolio_P4_taken_only": tm.portfolio(
                [dict(r["P4"], pair=r["pair"]) for r in kept]),
        }
        if kept and vetoed:
            res["P5_overlay"]["selection_value_boot"] = subset_diff_boot(
                [r["P0"]["net_atr"] for r in kept],
                [r["P0"]["net_atr"] for r in vetoed])
        res["v1_actual"] = v1_block(rows)
    return res


def v1_block(rows):
    """The actual V1 broker outcomes (descriptive, from the export)."""
    nets = [r["v1_net_pnl"] for r in rows]
    have = [x for x in nets if x is not None]
    out = {
        "n": len(rows), "n_with_complete_costs": len(have),
        "pnl_composition": {},
    }
    for r in rows:
        k = r["v1_pnl_composition"] or "UNKNOWN"
        out["pnl_composition"][k] = out["pnl_composition"].get(k, 0) + 1
    if have:
        arr = np.asarray(have, dtype="float64")
        wins, losses = arr[arr > 0], arr[arr <= 0]
        lots = [r for r in rows if r["v1_net_pnl"] is not None]
        # normalize to a per-trade R-like unit is impossible without V1's
        # own stops; report raw USD economics (descriptive side-by-side)
        out.update({
            "mean_net_usd": float(arr.mean()),
            "total_net_usd": float(arr.sum()),
            "win_rate": float(len(wins) / len(arr)),
            "avg_win_usd": float(wins.mean()) if len(wins) else None,
            "avg_loss_usd": float(losses.mean()) if len(losses) else None,
            "profit_factor": float(wins.sum() / abs(losses.sum()))
            if losses.sum() != 0 else None,
        })
        # improvement / harm accounting vs the P4 arm (Amendment #2):
        # how many historically losing trades could have been improved,
        # and how many profitable trades could have been harmed.
        # P4 USD outcome = simulated net pips x pip value x actual lots.
        improved_losers = 0
        harmed_winners = 0
        p4_usds = []
        for r in lots:
            pv = core.pepperstone_cost_pips(
                r["pair"], r["entry_price"])["pipValueUsd"]
            lots_r = r.get("lot_size") or 0.1
            p4_usd = r["P4"]["net_pips"] * pv * lots_r
            p4_usds.append(p4_usd)
            if r["v1_net_pnl"] <= 0 and p4_usd > r["v1_net_pnl"]:
                improved_losers += 1
            if r["v1_net_pnl"] > 0 and p4_usd < r["v1_net_pnl"]:
                harmed_winners += 1
        out["losers_improved_by_P4"] = improved_losers
        out["winners_harmed_by_P4"] = harmed_winners
        out["P4_mean_net_usd_at_actual_lots"] = float(np.mean(p4_usds))
    return out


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
    rows, excluded, coverage = replay_all(export_rows, ctx)
    n_excluded = sum(excluded.values())
    print(f"replay: {len(rows)} evaluable entries, excluded={excluded} "
          f"({time.time()-t0:.0f}s)", flush=True)
    print(f"execution realism: {coverage['entry_path_basis']} "
          f"ambiguous_entry_bar={coverage['ambiguous_entry_bar']}",
          flush=True)

    # Fail-closed data-coverage guard (Amendment #2): silently replaying
    # a biased subset of the DEMO window (e.g. a missing-November corpus)
    # is forbidden; >10% exclusions abort the campaign.
    if export_rows and n_excluded / len(export_rows) > COVERAGE_ABORT_FRAC:
        print(f"DATA_COVERAGE_INSUFFICIENT: {n_excluded}/{len(export_rows)} "
              f"entries excluded ({excluded}); acquire the matching "
              f"historical market data (incl. the DEMO period) before "
              f"replaying")
        with open(args.out, "w") as f:
            json.dump({
                "scenario": "SIG_TM2_V1_DEMO_ENTRY_REPLAY",
                "status": "DATA_COVERAGE_INSUFFICIENT",
                "preregistration": PREREG, "amendment2": AMENDMENT2,
                "export": {"csv": args.export_csv,
                           "csvSha256": meta.get("csvSha256"),
                           "rows": meta.get("rows")},
                "excluded": excluded, "evaluable": len(rows),
            }, f, indent=1)
        return 3

    demo_period = [r for r in rows if r["dec_time"] >= DEMO_PERIOD_START]
    earlier_out_of_fit = [r for r in rows
                          if OUT_OF_FIT_START <= r["dec_time"]
                          < DEMO_PERIOD_START]
    res = {
        "scenario": "SIG_TM2_V1_DEMO_ENTRY_REPLAY",
        "preregistration": PREREG,
        "amendment2": AMENDMENT2,
        "engine_corrections": "derived UTC windows; event-time portfolio; "
                              "executable-price trailing/SL booking; "
                              "actual-entry-price simulation; "
                              "entry-locked monetary additive settlement; "
                              "intraminute post-fill entry bars",
        "execution_realism": coverage,
        "export": {"csv": args.export_csv,
                   "csvSha256": meta.get("csvSha256"),
                   "manifestSha256": sha256_text(
                       open(args.export_manifest, encoding="utf-8").read()),
                   "rows": meta.get("rows"), "first": meta.get("firstOpenedAt"),
                   "last": meta.get("lastOpenedAt"),
                   "scope": meta.get("scope")},
        "windows": {
            "demo_period": {"start": DEMO_PERIOD_START,
                            "classification": "SIG-out-of-fit; beyond the "
                                              "HX sealed-test window; "
                                              "within HX corpus collection "
                                              "range (provenance "
                                              "disclosed)"},
        },
        "excluded": excluded,
        "sufficient_n": len(rows) >= MIN_N,
        "min_n": MIN_N,
        "full_set": summarize(rows, "full"),
    }
    if demo_period:
        res["demo_period"] = summarize(demo_period, "demo_period")
    if earlier_out_of_fit:
        res["earlier_out_of_fit"] = summarize(earlier_out_of_fit,
                                              "earlier_out_of_fit")

    # Holm across the pre-registered family (only if sufficient n)
    if res["sufficient_n"]:
        pvals = {}
        d = res["full_set"].get("delta_P4_minus_P0") or {}
        if d.get("p") is not None:
            pvals["H1_full_management_delta"] = d["p"]
        sv = (res["full_set"].get("P5_overlay") or {}).get(
            "selection_value_boot")
        if sv is not None:
            pvals["H2_veto_selection"] = sv["p_one_sided"]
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
