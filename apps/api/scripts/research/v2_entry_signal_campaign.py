#!/usr/bin/env python3
"""
V2 entry signal families — pre-registered single-shot campaign.

Research-only. Never order authority. Reads the frozen M1 corpus, builds
causal quote-derived features, selects one threshold per family/horizon on
the dev partition, freezes it, then evaluates val/test/holdout and a
quarterly walk-forward. All acceptance rules are fixed in
docs/research/AI_ENGINE_V2_ENTRY_SIGNAL_FAMILIES_PREREGISTRATION_20261201.md.

Usage:
  python3 apps/api/scripts/research/v2_entry_signal_campaign.py \
    --phase prepare   # build and cache M5 features/targets per pair
    --phase run       # select, evaluate, write the artifact
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import pickle
import sys
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import v2_sig_core as core
import v2_entry_signal_families as fam

DATA_DIR = "/home/z/my-project/data/m1"
CACHE_DIR = "/home/z/my-project/data/entry-signal-cache"
RUNS = "/home/z/my-project/repo/runs/v2-entry-signal-campaign-20261201"
OUT = f"{RUNS}/entry-signal-campaign-20261201.json"

BOUNDS = {
    "dev": (core.utc_epoch("2021-11-01"), core.utc_epoch("2025-01-01")),
    "val": (core.utc_epoch("2025-01-01"), core.utc_epoch("2025-07-01")),
    "test": (core.utc_epoch("2025-07-01"), core.utc_epoch("2026-01-01")),
    "holdout": (core.utc_epoch("2026-01-01"), core.utc_epoch("2026-12-01")),
}
QUARTERS = [
    ("2025-Q3", "2025-07-01", "2025-10-01"),
    ("2025-Q4", "2025-10-01", "2026-01-01"),
    ("2026-Q1", "2026-01-01", "2026-04-01"),
    ("2026-Q2", "2026-04-01", "2026-07-01"),
    ("2026-Q3", "2026-07-01", "2026-10-01"),
]


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def prepare_pair(pair: str) -> Path:
    os.makedirs(CACHE_DIR, exist_ok=True)
    out = Path(f"{CACHE_DIR}/{pair}.pkl")
    if out.exists():
        return out
    m1 = core.load_pair_m1(DATA_DIR, pair)
    m5 = fam.build_m5(pair, m1)
    m5 = fam.attach_targets(m5, m1)
    # Keep only rows with a computable target for every horizon; the
    # feature window itself may still be causal. Rows without a target are
    # excluded by name in the evaluation, never imputed.
    m5.to_pickle(out)
    return out


def load_pair(pair: str) -> pd.DataFrame:
    return pd.read_pickle(f"{CACHE_DIR}/{pair}.pkl")


def agg_threshold(df: pd.DataFrame, name: str, horizon: int, t: float,
                  mask: np.ndarray) -> dict:
    # Subset BEFORE evaluating the signal: trade_frame drops rows without a
    # computable target, so a post-hoc boolean mask would have the wrong
    # length. Subsetting also keeps every feature causal because the
    # features were built on the full chronological frame.
    sub = df.loc[mask].reset_index(drop=True)
    if len(sub) == 0:
        return {"count": 0, "sumNet": 0.0, "sumGross": 0.0,
                "sumCost": 0.0, "wins": 0}
    sig = fam.signal(name, sub, t)
    tr = fam.trade_frame(sub, sig, horizon)
    if len(tr) == 0:
        return {"count": 0, "sumNet": 0.0, "sumGross": 0.0,
                "sumCost": 0.0, "wins": 0}
    net = tr["netR"].to_numpy()
    return {"count": int(len(net)), "sumNet": float(net.sum()),
            "sumGross": float(tr["grossR"].sum()),
            "sumCost": float(tr["costR"].sum()),
            "wins": int((net > 0).sum())}


def select_threshold(pooled: dict, name: str) -> dict:
    best = None
    fallback = None
    for t in fam.GRIDS[name]:
        a = pooled[t]
        mean = a["sumNet"] / a["count"] if a["count"] else None
        rec = {"threshold": t, "trades": a["count"], "meanNetR": mean,
               "meanGrossR": a["sumGross"] / a["count"] if a["count"] else None,
               "meanCostR": a["sumCost"] / a["count"] if a["count"] else None}
        if fallback is None or rec["trades"] > fallback["trades"]:
            fallback = rec
        if (rec["trades"] >= fam.MIN_DEV_TRADES
                and rec["meanNetR"] is not None and rec["meanNetR"] > 0):
            if best is None or rec["meanNetR"] > best["meanNetR"]:
                best = rec
    if best is None:
        return {**fallback, "status": "NO_VALID_THRESHOLD"}
    return {**best, "status": "SELECTED"}


def evaluate_frozen(pair_frames: dict, name: str, horizon: int,
                    threshold: float, partition: str) -> pd.DataFrame:
    lo, hi = BOUNDS[partition]
    frames = []
    for pair, df in pair_frames.items():
        ct = df["ct"].to_numpy()
        sub = df.loc[(ct >= lo) & (ct < hi)].reset_index(drop=True)
        if len(sub) == 0:
            continue
        sig = fam.signal(name, sub, threshold)
        tr = fam.trade_frame(sub, sig, horizon)
        if len(tr):
            tr["pair"] = pair
            frames.append(tr)
    if not frames:
        return pd.DataFrame(columns=["ct", "netR", "grossR", "costR", "pair"])
    return pd.concat(frames, ignore_index=True)


def evaluate_quarter(pair_frames: dict, name: str, horizon: int,
                     threshold: float, start: str, end: str) -> pd.DataFrame:
    lo, hi = core.utc_epoch(start), core.utc_epoch(end)
    frames = []
    for pair, df in pair_frames.items():
        ct = df["ct"].to_numpy()
        sub = df.loc[(ct >= lo) & (ct < hi)].reset_index(drop=True)
        if len(sub) == 0:
            continue
        sig = fam.signal(name, sub, threshold)
        tr = fam.trade_frame(sub, sig, horizon)
        if len(tr):
            tr["pair"] = pair
            frames.append(tr)
    if not frames:
        return pd.DataFrame(columns=["ct", "netR", "grossR", "costR", "pair"])
    return pd.concat(frames, ignore_index=True)


def run() -> dict:
    os.makedirs(RUNS, exist_ok=True)
    pair_frames = {p: load_pair(p) for p in fam.PAIRS}
    results = {"families": {}, "selection": {}, "walkForward": {}}

    # ---- selection on dev (pooled across pairs) -------------------------
    for name in fam.FAMILIES:
        results["selection"][name] = {}
        for H in fam.HORIZONS:
            pooled = {}
            for t in fam.GRIDS[name]:
                total = {"count": 0, "sumNet": 0.0, "sumGross": 0.0,
                         "sumCost": 0.0, "wins": 0}
                for pair, df in pair_frames.items():
                    a = agg_threshold(df, name, H, t,
                                      (df["ct"].to_numpy() >= BOUNDS["dev"][0])
                                      & (df["ct"].to_numpy() < BOUNDS["dev"][1]))
                    for k in total:
                        total[k] += a[k]
                pooled[t] = total
            sel = select_threshold(pooled, name)
            results["selection"][name][f"H{H}"] = sel

    # ---- frozen evaluation on val/test/holdout --------------------------
    test_pvals = {}
    holdout_pvals = {}
    for name in fam.FAMILIES:
        results["families"][name] = {}
        for H in fam.HORIZONS:
            sel = results["selection"][name][f"H{H}"]
            entry = {"selected": sel, "partitions": {}}
            if sel["status"] != "SELECTED":
                results["families"][name][f"H{H}"] = entry
                continue
            t = sel["threshold"]
            for part in ("val", "test", "holdout"):
                tr = evaluate_frozen(pair_frames, name, H, t, part)
                s = fam.summarize(tr, name, H, t, part)
                entry["partitions"][part] = s
                if part == "test":
                    test_pvals[f"{name}_H{H}"] = s["p"]
                if part == "holdout":
                    holdout_pvals[f"{name}_H{H}"] = s["p"]
            results["families"][name][f"H{H}"] = entry

    test_holm = core.holm_adjust(test_pvals)
    holdout_holm = core.holm_adjust(holdout_pvals)
    for name in fam.FAMILIES:
        for H in fam.HORIZONS:
            e = results["families"].get(name, {}).get(f"H{H}")
            if not e:
                continue
            for part, holm in (("test", test_holm), ("holdout", holdout_holm)):
                s = e["partitions"].get(part)
                if s:
                    s["holmP"] = holm.get(f"{name}_H{H}")

    # ---- quarterly walk-forward ----------------------------------------
    for name in fam.FAMILIES:
        results["walkForward"][name] = {}
        for H in fam.HORIZONS:
            rows = []
            for qname, start, end in QUARTERS:
                lo_back = core.utc_epoch(start) - 365 * 86400
                hi_back = core.utc_epoch(start)
                pooled = {}
                for t in fam.GRIDS[name]:
                    total = {"count": 0, "sumNet": 0.0, "sumGross": 0.0,
                             "sumCost": 0.0, "wins": 0}
                    for pair, df in pair_frames.items():
                        ct = df["ct"].to_numpy()
                        mask = (ct >= lo_back) & (ct < hi_back)
                        a = agg_threshold(df, name, H, t, mask)
                        for k in total:
                            total[k] += a[k]
                    pooled[t] = total
                sel = select_threshold(pooled, name)
                rec = {"quarter": qname, "start": start, "end": end,
                       "selected": sel}
                if sel["status"] == "SELECTED":
                    tr = evaluate_quarter(pair_frames, name, H,
                                          sel["threshold"], start, end)
                    rec["summary"] = fam.summarize(
                        tr, name, H, sel["threshold"], f"wf:{qname}")
                rows.append(rec)
            results["walkForward"][name][f"H{H}"] = rows

    # ---- verdicts -------------------------------------------------------
    verdicts = {}
    for name in fam.FAMILIES:
        for H in fam.HORIZONS:
            e = results["families"].get(name, {}).get(f"H{H}")
            if not e or e["selected"]["status"] != "SELECTED":
                verdicts[f"{name}_H{H}"] = "NO_VALID_THRESHOLD"
                continue
            test = e["partitions"].get("test", {})
            hold = e["partitions"].get("holdout", {})
            h1 = (test.get("meanNetR") or 0) > 0 and \
                (test.get("ciLow") is not None and test["ciLow"] > 0) and \
                (test.get("randomizationP") is not None and test["randomizationP"] < 0.05)
            h2 = (test.get("delta") is not None and test["delta"] > 0
                  and test.get("deltaCiLow") is not None and test["deltaCiLow"] > 0)
            h3 = (hold.get("meanNetR") or 0) > 0 and \
                (hold.get("ciLow") is not None and hold["ciLow"] > 0)
            holm_ok = test.get("holmP") is not None and test["holmP"] < 0.05
            verdicts[f"{name}_H{H}"] = (
                "CONFIRMED" if (h1 and h2 and h3 and holm_ok)
                else "TEST_FAIL" if not (h1 and h2 and holm_ok)
                else "HOLDOUT_FAIL")
    results["verdicts"] = verdicts
    results["holm"] = {"test": test_holm, "holdout": holdout_holm}
    results["meta"] = {
        "artifact": "v2-entry-signal-campaign-v1",
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "preregistration":
            "docs/research/AI_ENGINE_V2_ENTRY_SIGNAL_FAMILIES_PREREGISTRATION_20261201.md",
        "dataDir": DATA_DIR,
        "corpusCensusSha256": sha256_file(
            "/home/z/my-project/repo/runs/v2-sig-campaign-20261129/"
            "census-m1-corpus-20261130Tsession4.json"),
        "seed": fam.SEED,
        "horizons": list(fam.HORIZONS),
        "families": list(fam.FAMILIES),
        "bounds": {k: list(v) for k, v in BOUNDS.items()},
        "quarters": QUARTERS,
        "quoteDerivedProxiesOnly": True,
        "orderFlowEvidence": False,
        "actualBrokerExecution": False,
        "researchOnly": True,
        "authority": "NONE",
    }
    with open(OUT, "w", encoding="utf-8") as f:
        json.dump(results, f, indent=2, default=float)
    print("wrote", OUT)
    print("verdicts:", json.dumps(verdicts, indent=2))
    return results


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--phase", choices=("prepare", "run"), required=True)
    ap.add_argument("--pair", choices=fam.PAIRS, default=None)
    args = ap.parse_args()
    if args.phase == "prepare":
        pairs = [args.pair] if args.pair else list(fam.PAIRS)
        for p in pairs:
            path = prepare_pair(p)
            print("prepared", p, path, flush=True)
    else:
        run()


if __name__ == "__main__":
    main()
