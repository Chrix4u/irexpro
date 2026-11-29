#!/usr/bin/env python3
"""
V2 SIG dataset builder: assembles the per-pair decision-grid dataset with
SIG features, elapsed-time labels (H in {60,120,240}), first-passage
barrier outcomes, and outcome-availability partitioning.

Two passes (memory-bounded, 3 GB sandbox):
  pass 1: per pair — load M1, build features, keep H1 close series
  pass 2: cross-currency features from the H1 matrix, merged per pair

Artifacts: runs/v2-sig-campaign-20261129/dataset/<PAIR>.npz + manifest.json
Research-only. Never order authority. Pre-registration:
docs/research/AI_ENGINE_V2_SIG_PREREGISTRATION_20261129.md
"""

from __future__ import annotations

import json
import os
import sys
import time

import numpy as np
import pandas as pd

RESEARCH = "/home/z/my-project/repo/apps/api/scripts/research"
sys.path.insert(0, RESEARCH)

import v2_sig_core as core
import v2_sig_features as feat

DATA_DIR = os.environ.get("SIG_DATA_DIR", "/home/z/my-project/data/m1")
OUT_DIR = os.environ.get("SIG_OUT_DIR", "/home/z/my-project/repo/runs/v2-sig-campaign-20261129/dataset")
ALL_PAIRS = tuple(core.SIG_PAIRS)  # pass-0 H1 always needs all six
PAIRS = tuple(p for p in os.environ.get("SIG_PAIRS", ",".join(core.SIG_PAIRS)).split(",") if p)
HORIZONS = core.SIG_HORIZONS
RESUME = os.environ.get("SIG_RESUME", "0") == "1"


def build_pair(pair: str, h1_close_by_pair: dict) -> dict:
    t0 = time.time()
    m1 = core.load_pair_m1(DATA_DIR, pair)
    dec_idx = core.decision_grid(m1, "h1")
    # require one hour of history before the first decision
    dec_idx = dec_idx[dec_idx >= 240]
    dec_times = m1["ct"].to_numpy()[dec_idx]

    X = feat.build_pair_features(m1, dec_idx, cross_block=None, micro=True)

    # ATR24 on the H1 grid (24-hour ATR) for barrier R units + Stage D risk
    h1 = feat.resample_tf(m1, 60)
    tr1 = feat._true_range(h1)
    atr24 = tr1.rolling(24).mean().to_numpy()
    jh1 = np.searchsorted(h1["ct"].to_numpy(), dec_times, side="right") - 1
    atr_d = atr24[np.clip(jh1, 0, len(h1) - 1)].astype("float32")

    labels = {}
    for H in HORIZONS:
        lab = core.elapsed_time_outcomes(m1, dec_idx, H)
        oi = lab["out_idx"].to_numpy()
        # elapsed-time past-horizon return -> continuation direction rule
        past_t = dec_times - H * 60
        past_i = np.searchsorted(m1["ct"].to_numpy(), past_t, side="right") - 1
        past_i = np.clip(past_i, 0, len(m1) - 1)
        past_ret = np.log(lab["dec_close"].to_numpy()) \
            - np.log(m1["c"].to_numpy()[past_i])
        dir_long = past_ret > 0
        br = core.barrier_outcomes(m1, dec_idx, oi, atr_d, dir_long=dir_long)
        lab["pastRet"] = past_ret.astype("float32")
        lab["dirLong"] = dir_long
        lab["mfeATR"] = br.mfe
        lab["maeATR"] = br.mae
        for (a, b) in core.SIG_BARRIER_GRID:
            lab[f"hit_{a}_{b}"] = br.hit[(a, b)]
            lab[f"dur_{a}_{b}"] = br.dur[(a, b)]
        # partition by outcome availability (HX rule; SIG Amendment #1 map)
        lab["partition"] = core.assign_partition(
            lab["avail_time"].to_numpy(), core.sig_partition_boundaries())
        labels[H] = lab

    # pass 2: cross-currency features
    cross = feat.cross_currency_features(h1_close_by_pair, pair, dec_times)
    for col in cross.columns:
        X[col] = cross[col].to_numpy()

    X["atr24h"] = atr_d
    result = {"X": X, "labels": labels}
    dt = time.time() - t0
    print(f"[{pair}] decisions={len(X)} features={X.shape[1]} "
          f"build={dt:.1f}s", flush=True)
    return result


def save_pair(pair: str, res: dict) -> str:
    pair_dir = os.path.join(OUT_DIR, pair)
    os.makedirs(pair_dir, exist_ok=True)
    X = res["X"]
    feats = {c: X[c].to_numpy() for c in X.columns}
    npz_payload = {"features": np.array(list(feats.keys())),
                   "dec_idx_meta": np.array(["placeholder"])}
    for k, v in feats.items():
        npz_payload[k] = v
    for H, lab in res["labels"].items():
        for c in lab.columns:
            npz_payload[f"L{H}_{c}"] = lab[c].to_numpy()
    path = os.path.join(pair_dir, f"{pair}.npz")
    np.savez_compressed(path, **npz_payload)
    man = {
        "pair": pair,
        "rows": int(len(X)),
        "featureNames": list(X.columns),
        "horizons": list(HORIZONS),
        "barrierGrid": [list(ab) for ab in core.SIG_BARRIER_GRID],
        "dataDir": DATA_DIR,
        "partitionBoundaries": core.sig_partition_boundaries(),
        "seed": core.SIG_SEED,
        "npz": os.path.basename(path),
    }
    man_path = os.path.join(pair_dir, "manifest.json")
    with open(man_path, "w") as f:
        json.dump(man, f, indent=1)
    return path


def main() -> int:
    os.makedirs(OUT_DIR, exist_ok=True)
    bounds = core.sig_partition_boundaries()
    print("partitions:", bounds, flush=True)
    # resume support (chunked runs): skip pairs whose npz already exists
    todo = [p for p in PAIRS
            if not (RESUME and os.path.exists(
                os.path.join(OUT_DIR, p, f"{p}.npz")))]
    if RESUME:
        print(f"[resume] {len(todo)}/{len(PAIRS)} pairs to build", flush=True)
    # pass 1+2 need H1 closes of ALL pairs (cross-currency features),
    # even when only a subset is being built in this chunk
    h1_close_by_pair = {}
    for pair in ALL_PAIRS:
        m1 = core.load_pair_m1(DATA_DIR, pair)
        h1 = feat.resample_tf(m1, 60)
        h1_close_by_pair[pair] = h1
        del m1
        print(f"[pass0 {pair}] H1 bars={len(h1)}", flush=True)
    for pair in todo:
        res = build_pair(pair, h1_close_by_pair)
        path = save_pair(pair, res)
        print(f"[saved {pair}] {path} ({os.path.getsize(path)//1024} KB)",
              flush=True)
        del res
    # corpus manifest: sha256 of each npz + input file hashes
    man = {"seed": core.SIG_SEED, "boundaries": bounds,
           "pairs": {}, "inputManifests": []}
    m1_files = sorted(os.listdir(DATA_DIR))
    n_clean = n_flagged = n_prehx = 0
    for fn in m1_files:
        if fn.endswith(".manifest.json"):
            d = json.load(open(os.path.join(DATA_DIR, fn)))
            lv = d.get("label_clock_verification")
            state = ("clean" if lv and lv.get("verified_clean")
                     else "flagged" if lv else "pre-HX-schema")
            if state == "clean":
                n_clean += 1
            elif state == "flagged":
                n_flagged += 1
            else:
                n_prehx += 1
            man["inputManifests"].append({
                "file": fn, "sha256": d.get("dataset_sha256"),
                "clockState": state})
    man["manifestSummary"] = {"clean": n_clean, "flagged": n_flagged,
                              "preHXSchema": n_prehx}
    for pair in PAIRS:
        p = os.path.join(OUT_DIR, pair, f"{pair}.npz")
        if os.path.exists(p):
            man["pairs"][pair] = {"sha256": core.sha256_file(p),
                                  "bytes": os.path.getsize(p)}
    with open(os.path.join(OUT_DIR, "corpus-manifest.json"), "w") as f:
        json.dump(man, f, indent=1)
    print("corpus manifest written:", man["manifestSummary"], flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
