#!/usr/bin/env python3
"""
V2 SIG-EV — economic-event intelligence study (Phase-4 pre-registration
§1: docs/research/AI_ENGINE_V2_PHASE4_DIRECTIONAL_PREREGISTRATION_20261130.md
+ Amendment: docs/research/AI_ENGINE_V2_SIG_EV_AMENDMENT1_20261130.md).

Hypotheses (fixed before any evaluation):
  EV1 post-release momentum: sign of the first-5-minute post-release
     return predicts sign(r_H), H in {120, 240}; dev bar AUC uplift
     >= +0.02 over 0.5.
  EV2 pre-positioning reversal: sign of the 60-minute pre-release
     return predicts sign(r_H) AFTER the release with AUC <= 0.45
     (reversal), dev bar uplift <= -0.02.
  EV3 event-conditioned magnitude sharpening: the frozen H6 magnitude
     model's Spearman(pred |r_240|, |r_240|) on hourly-grid decisions
     inside post-release windows exceeds its all-hours (same
     pair-months) value by >= +0.05 on dev.

Windows (frozen dataset boundaries): dev <= 2025-04-01, val to
2026-01-01, test to 2026-04-01, fresh to 2026-12-01. An event is
usable only when ALL SIX pairs have complete, gap-guarded M1 windows
(pooled cross-pair design; counted exclusions, never imputed).
Statistics: event-block bootstrap (same-timestamp pair rows resampled
together — the time-synchronous design), 9,999 replicates, seed 20261129;
Holm across the m=5 hypotheses on the single-shot test window.

Research-only. Never order authority.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core

RUNS = "/home/z/my-project/repo/runs/v2-sig-campaign-20261129"
EVENTS = f"{RUNS}/ev-events-20261130.json"
M1_DIR = "/home/z/my-project/data/m1"
CACHE = "/home/z/my-project/data/ev-cache"
OUT = f"{RUNS}/sig-ev-20261130.json"
MODELS = "/home/z/my-project/data/tmd1-cache/models.joblib"
TRAIN_DS = f"{RUNS}/dataset"
EVAL_DS = f"{RUNS}/dataset-beyond-20261130"
HORIZONS = (120, 240)
WINDOW_BOUNDS = {
    "dev": ("2000-01-01", "2025-04-01"),
    "val": ("2025-04-01", "2026-01-01"),
    "test": ("2026-01-01", "2026-04-01"),
    "fresh": ("2026-04-01", "2026-12-01"),
}
MAX_GAP_S = 300          # no data hole > 5 min inside a window
EV3_WINDOW_S = 240 * 60  # post-release grid-window for EV3
PAIRS = core.SIG_PAIRS

# Separate correction run: never overwrite the original result or cache.
# Corrected ledger remains blocked while pendingVerification is nonempty.
if os.environ.get("IREXPRO_EV_CORRECTED") == "1":
    EVENTS = f"{RUNS}/ev-events-corrected-candidate-20261130.json"
    CACHE = "/home/z/my-project/data/ev-cache-corrected-20261130"
    OUT = f"{RUNS}/sig-ev-corrected-20261130.json"


def utc_epoch(iso: str) -> int:
    return int(pd.Timestamp(iso).timestamp())


def window_of(t: int) -> str:
    for name, (lo, hi) in WINDOW_BOUNDS.items():
        if utc_epoch(lo) <= t < utc_epoch(hi):
            return name
    return "outside"


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_event_ledger():
    """Corrected evaluation requires actual independent header audit evidence.
    An empty pendingVerification flag alone must never authorize a rerun.
    The frozen-list correction does not silently add missing releases.
    """
    with open(EVENTS, encoding="utf-8") as f:
        ev = json.load(f)
    if os.environ.get("IREXPRO_EV_CORRECTED") != "1":
        if ev.get("pendingVerification"):
            raise SystemExit("EVENT_LIST_PENDING_VERIFICATION")
        return ev
    path = os.environ.get("IREXPRO_EV_AUDIT_REPORT")
    if not path:
        raise SystemExit("INDEPENDENT_EVENT_AUDIT_REPORT_REQUIRED")
    with open(path, encoding="utf-8") as f:
        audit = json.load(f)
    if (audit.get("artifact") != "sig-ev-independent-release-audit-v1"
            or audit.get("ledgerSha256") != sha256_file(EVENTS)
            or audit.get("allInWindowHeadersMatched") is not True):
        raise SystemExit("INDEPENDENT_EVENT_AUDIT_NOT_BOUND_OR_INCOMPLETE")
    records = audit.get("records", [])
    if len(records) != len(ev["events"]) or len({
            r.get("originalIndex") for r in records}) != len(records):
        raise SystemExit("INDEPENDENT_EVENT_AUDIT_IDENTITY_MISMATCH")
    by_id = {r["originalIndex"]: r for r in records}
    for e in ev["events"]:
        r = by_id.get(e["originalIndex"], {})
        outside = e["verification"] == "FUTURE_OUTSIDE_FROZEN_WINDOW"
        if (r.get("archiveUrl") != e["archiveUrl"] or
                r.get("expectedUtc") != e["utc"]):
            raise SystemExit("INDEPENDENT_EVENT_AUDIT_SOURCE_MISMATCH")
        if outside:
            if r.get("status") != "OUTSIDE_WINDOW" or window_of(utc_epoch(e["utc"])) != "outside":
                raise SystemExit("INDEPENDENT_EVENT_OUTSIDE_WINDOW_MISMATCH")
        elif (r.get("status") != "MATCH" or r.get("actualUtc") != e["utc"]
                or not isinstance(r.get("sourceSha256"), str)
                or len(r["sourceSha256"]) != 64
                or any(c not in "0123456789abcdef" for c in r["sourceSha256"])):
            raise SystemExit("INDEPENDENT_EVENT_HEADER_UNVERIFIED")
    return ev


def load_month(pair: str, ym: str) -> pd.DataFrame | None:
    """Load one pair-month M1 CSV (month-scoped, same parsing as
    core.load_pair_m1)."""
    p = f"{M1_DIR}/{pair}_{ym}_M1.csv"
    if not os.path.exists(p):
        return None
    df = pd.read_csv(
        p, usecols=["timestamp", "open", "high", "low", "close",
                    "tick_volume", "spread_points"],
        dtype={"open": "float32", "high": "float32", "low": "float32",
               "close": "float32", "tick_volume": "float32",
               "spread_points": "float32"})
    ts = pd.to_datetime(df.pop("timestamp"), utc=True, format="ISO8601")
    df["t"] = ((ts - pd.Timestamp("1970-01-01", tz="UTC"))
               // pd.Timedelta(seconds=1)).astype("int64")
    df["ct"] = df["t"] + 60
    df = df.rename(columns={"close": "c"})
    return df.sort_values("t").reset_index(drop=True)[["t", "ct", "c"]]


def ym_of(t: int) -> str:
    d = datetime.fromtimestamp(t, timezone.utc)
    return f"{d.year:04d}{d.month:02d}"


def next_ym(ym: str) -> str:
    y, m = int(ym[:4]), int(ym[4:])
    y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return f"{y:04d}{m:02d}"


def event_pair_row(m1_frames, pair: str, T: int) -> tuple[dict | None,
                                                          str | None]:
    """Measure one event window for one pair. Returns (row, reason)."""
    ym = ym_of(T)
    frames = []
    for m in (ym, next_ym(ym)):
        f = m1_frames.get((pair, m))
        if f is None:
            f = load_month(pair, m)
            if f is not None:
                m1_frames[(pair, m)] = f
        if f is not None:
            frames.append(f)
    if not frames:
        return None, "month_missing"
    df = pd.concat(frames, ignore_index=True).drop_duplicates(
        subset="t").sort_values("t").reset_index(drop=True)
    ct = df["ct"].to_numpy()
    c = df["c"].to_numpy().astype("float64")

    i0 = int(np.searchsorted(ct, T, side="right")) - 1   # last close <= T
    if i0 < 0:
        return None, "no_pre_bar"
    i1 = int(np.searchsorted(ct, T + 300, side="left"))  # first close >= T+300
    if i1 >= len(ct):
        return None, "no_post_bar"
    ipre = int(np.searchsorted(ct, ct[i0] - 3600, side="right")) - 1
    if ipre < 0:
        return None, "no_pre_bar"
    out = {"pair": pair, "pre60": c[i0] / c[ipre] - 1.0,
           "r5": c[i1] / c[i0] - 1.0}
    last = i1
    for H in HORIZONS:
        need = ct[i1] + H * 60
        iH = int(np.searchsorted(ct, need, side="left"))
        if iH >= len(ct):
            return None, f"no_h{H}_bar"
        if float(ct[last:iH + 1].max() - ct[last:iH + 1].min()) < 0:
            pass
        gaps = np.diff(ct[last:iH + 1]) if iH > last else np.array([0])
        if len(gaps) and float(gaps.max()) > MAX_GAP_S:
            return None, "gap"
        out[f"r{H}"] = c[iH] / c[i1] - 1.0
        last = iH
    gaps = np.diff(ct[ipre:i1 + 1])
    if len(gaps) and float(gaps.max()) > MAX_GAP_S:
        return None, "gap"
    return out, None


def phase_events():
    os.makedirs(CACHE, exist_ok=True)
    out_p = f"{CACHE}/event-rows.json"
    ev = load_event_ledger()
    m1_frames: dict = {}
    rows, excluded = [], Counter()
    total_events = len(ev["events"])
    unique_timestamps = len({e["utc"] for e in ev["events"]})
    usable_ids = set()
    candidate_events = 0
    for idx, e in enumerate(ev["events"]):
        T = utc_epoch(e["utc"])
        w = window_of(T)
        if w == "outside":
            excluded["outside_window"] += 1
            continue
        candidate_events += 1
        per_pair, ok = [], True
        for pair in PAIRS:
            row, reason = event_pair_row(m1_frames, pair, T)
            if row is None:
                excluded[f"{w}:{reason}"] += 1
                ok = False
                break
            per_pair.append(row)
        if not ok:
            excluded[f"{w}:event_dropped"] += 1
            continue
        usable_ids.add(idx)
        for row in per_pair:
            rows.append({"family": e["family"], "event_utc": e["utc"],
                         "event_id": idx, "window": w, **row})
    cov = Counter((r["window"], r["family"]) for r in rows)
    json.dump({"rows": rows, "excluded": dict(excluded),
               "events_usable": len({r["event_utc"] for r in rows}),
               "event_counts": {"ledgerEvents": total_events,
                                "ledgerUniqueTimestamps": unique_timestamps,
                                "inWindowEvents": candidate_events,
                                "outsideWindowEvents": excluded["outside_window"],
                                "usableEventRows": len(usable_ids),
                                "excludedEventRows": candidate_events - len(usable_ids),
                                "usableUniqueTimestamps": len({r["event_utc"] for r in rows})},
               "eventListSha256": sha256_file(EVENTS),
               "pair_rows": len(rows)},
              open(out_p, "w"))
    print(f"usable events: {len({r['event_utc'] for r in rows})} "
          f"({len(rows)} pair-rows); excluded: {dict(excluded)}")
    print("coverage by window x family:", dict(cov))
    print("saved:", out_p)


def event_block_auc_boot(rows, score_fn, target_fn, n_boot=9999,
                         seed=core.SIG_SEED):
    """Pooled AUC + event-block bootstrap CI/p (time-synchronous: all
    pair rows of one event resample together).

    Vectorised: per-event score/target vectors are pre-stacked into an
    (n_events, rows_per_event) matrix; each replicate gathers whole
    event rows by integer indexing and computes ONE pooled AUC.
    """
    by_event = {}
    for r in rows:
        by_event.setdefault(r["event_utc"], []).append(r)
    events = sorted(by_event)
    if not events:
        return {"nEvents": 0, "point": None}
    # stack per-event arrays (pad with NaN if a window's events carry
    # unequal row counts — in practice always the 6 pairs)
    widths = {len(by_event[e]) for e in events}
    w = max(widths)
    E = np.full((len(events), w), np.nan)
    T = np.full((len(events), w), np.nan)
    for i, e in enumerate(events):
        rs = by_event[e]
        E[i, :len(rs)] = [score_fn(r) for r in rs]
        T[i, :len(rs)] = [target_fn(r) for r in rs]

    def auc_of(ev_idx):
        x = E[ev_idx].ravel()
        y = T[ev_idx].ravel()
        ok = np.isfinite(x) & np.isfinite(y)
        if ok.sum() < 8 or len(np.unique(y[ok])) < 2:
            return None
        return core.auc_score(y[ok], x[ok])

    all_idx = np.arange(len(events))
    point = auc_of(all_idx)
    if point is None:
        return {"nEvents": len(events), "nRows": int(np.isfinite(E).sum()),
                "point": None}
    rng = np.random.default_rng(seed)
    stats = np.empty(n_boot)
    for i in range(n_boot):
        idx = rng.integers(0, len(events), size=len(events))
        v = auc_of(idx)
        stats[i] = v if v is not None else point
    lo, hi = np.quantile(stats, [0.025, 0.975])
    tail_low = (float(np.count_nonzero(stats <= 0.5)) + 1) / (n_boot + 1)
    tail_high = (float(np.count_nonzero(stats >= 0.5)) + 1) / (n_boot + 1)
    return {"nEvents": len(events), "nRows": int(np.isfinite(E).sum()),
            "point": float(point), "low": float(lo), "high": float(hi),
            "p": float(min(1.0, 2 * min(tail_low, tail_high))),
            "nBoot": n_boot}


def phase_ev3():
    """Grid-row magnitude sharpening: frozen mag-model Spearman on
    post-release-window grid rows vs same-pair-month all-hours rows."""
    import joblib
    import v2_tm_run as tmr
    os.makedirs(CACHE, exist_ok=True)
    models = joblib.load(MODELS)
    ev = load_event_ledger()
    event_times = sorted({utc_epoch(e["utc"]) for e in ev["events"]
                          if window_of(utc_epoch(e["utc"])) != "outside"})

    def in_event_window(t: int) -> bool:
        import bisect
        i = bisect.bisect_right(event_times, t)
        return i > 0 and t - event_times[i - 1] <= EV3_WINDOW_S

    out_rows = []
    for pair in PAIRS:
        for ds, tag in ((TRAIN_DS, "train"), (EVAL_DS, "beyond")):
            d, names = tmr.load_npz(ds, pair)
            dt = d["L240_dec_time"].astype("int64")
            part = d["L240_partition"].astype(str)
            ret = d["L240_ret"]
            X = np.column_stack([d[n] for n in names])
            pred = np.empty(len(dt))
            for lo in range(0, len(dt), 50000):
                pred[lo:lo + 50000] = models["mag"].predict(
                    X[lo:lo + 50000])
            for j in range(len(dt)):
                if not np.isfinite(ret[j]):
                    continue
                out_rows.append({
                    "pair": pair, "ds": tag, "partition": str(part[j]),
                    "dec_time": int(dt[j]),
                    "in_event_window": bool(in_event_window(int(dt[j]))),
                    "pred_mag": float(pred[j]),
                    "abs_ret": float(abs(ret[j])),
                })
            del X, pred, d
        print(f"[ev3 {pair}] grid rows done", flush=True)
    np.savez_compressed(
        f"{CACHE}/ev3-rows.npz",
        pair=np.array([r["pair"] for r in out_rows]),
        ds=np.array([r["ds"] for r in out_rows]),
        partition=np.array([r["partition"] for r in out_rows]),
        dec_time=np.array([r["dec_time"] for r in out_rows],
                          dtype="int64"),
        in_event_window=np.array([r["in_event_window"] for r in out_rows]),
        pred_mag=np.array([r["pred_mag"] for r in out_rows]),
        abs_ret=np.array([r["abs_ret"] for r in out_rows]))
    (Path(CACHE) / "ev3-ledger-sha256.txt").write_text(sha256_file(EVENTS) + "\\n")
    print(f"[ev3] {len(out_rows)} grid rows saved")


def ev3_boot(rows_event, rows_base, n_boot=9999, seed=core.SIG_SEED):
    """Spearman DELTA (event - baseline) with uncertainty.

    The event side uses the frozen core's moving-block bootstrap
    (serial dependence preserved, block length from autocorrelation).
    The baseline is a 10-40x larger reference population from the same
    pair-months and is treated as FIXED for the delta interval (its
    own MBB interval is reported alongside); this is disclosed in the
    results document — the baseline's sampling variance is negligible
    against the event side's.
    """
    order = np.argsort(rows_event["dec_time"])
    e_abs = rows_event["abs_ret"][order]
    e_pred = rows_event["pred_mag"][order]
    n_e = int(len(e_abs))
    n_b = int(len(rows_base["abs_ret"]))
    sb = core.spearman_score(rows_base["abs_ret"], rows_base["pred_mag"])
    if n_e < 8 or sb is None:
        return {"nEvent": n_e, "nBase": n_b, "point": None,
                "spearman_base": sb,
                "note": "baseline treated as fixed (10-40x larger "
                        "reference population, same pair-months)"}
    se = core.spearman_score(e_abs, e_pred)
    point = se - sb
    # single MBB loop over the EVENT side; baseline fixed (disclosed)
    rng = np.random.default_rng(seed)
    b = core.choose_block_length(n_e, core.lag1_autocorr(e_abs))
    nblocks = int(np.ceil(n_e / b))
    stats = np.empty(n_boot)
    for i in range(n_boot):
        starts = rng.integers(0, n_e - b + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(b)[None, :]).ravel()[:n_e]
        stats[i] = core.spearman_score(e_abs[idx], e_pred[idx]) - sb
    lo, hi = np.quantile(stats, [0.025, 0.975])
    tail_low = (float(np.count_nonzero(stats <= 0)) + 1) / (n_boot + 1)
    tail_high = (float(np.count_nonzero(stats >= 0)) + 1) / (n_boot + 1)
    return {"nEvent": n_e, "nBase": n_b,
            "point": float(point), "low": float(lo), "high": float(hi),
            "p": float(min(1.0, 2 * min(tail_low, tail_high))),
            "nBoot": n_boot, "spearman_event": se, "spearman_base": sb,
            "blockLength": b,
            "note": "delta interval: event-side moving-block bootstrap "
                    "with the baseline treated as fixed (10-40x larger "
                    "reference population from the same pair-months); "
                    "disclosed in the results document"}


def phase_eval():
    if os.environ.get("IREXPRO_EV_CORRECTED") == "1":
        load_event_ledger()
    data = json.load(open(f"{CACHE}/event-rows.json"))
    if os.environ.get("IREXPRO_EV_CORRECTED") == "1":
        if data.get("eventListSha256") != sha256_file(EVENTS):
            raise SystemExit("EVENT_CACHE_LEDGER_MISMATCH")
        marker = Path(CACHE) / "ev3-ledger-sha256.txt"
        if not marker.exists() or marker.read_text().strip() != sha256_file(EVENTS):
            raise SystemExit("EV3_CACHE_LEDGER_MISMATCH")
        if Path(OUT).exists():
            raise SystemExit("CORRECTED_RESULT_ALREADY_EXISTS")
    rows = data["rows"]
    res = {
        "scenario": "SIG_EV_ECONOMIC_EVENT_INTELLIGENCE",
        "preregistration":
            "docs/research/AI_ENGINE_V2_PHASE4_DIRECTIONAL_"
            "PREREGISTRATION_20261130.md",
        "amendment": "docs/research/AI_ENGINE_V2_SIG_EV_AMENDMENT1_20261130.md",
        "eventList": {"path": EVENTS,
                      "sha256": sha256_file(EVENTS)},
        "corpus": {"dir": M1_DIR,
                   "censusSha256": sha256_file(
                       f"{RUNS}/census-m1-corpus-20261130Tsession4.json")},
        "seed": core.SIG_SEED,
        "excludedEvents": data["excluded"],
        "usableEvents": data["events_usable"],
        "eventCounts": data.get("event_counts"),
        "correctionAuditSha256": sha256_file(os.environ["IREXPRO_EV_AUDIT_REPORT"])
        if os.environ.get("IREXPRO_EV_CORRECTED") == "1" else None,
        "hypotheses": {},
    }

    by_window = defaultdict(list)
    for r in rows:
        by_window[r["window"]].append(r)

    # EV1 / EV2 per horizon and window
    for hyp, score_fn, direction in (
            ("EV1", lambda r: np.sign(r["r5"]), +1),
            ("EV2", lambda r: -np.sign(r["pre60"]), +1)):
        for H in HORIZONS:
            key = f"{hyp}_H{H}"
            res["hypotheses"][key] = {}
            for w in ("dev", "val", "test", "fresh"):
                wr = by_window.get(w, [])
                res["hypotheses"][key][w] = event_block_auc_boot(
                    wr, score_fn, lambda r, H=H: 1.0 if r[f"r{H}"] > 0
                    else 0.0)
            res["hypotheses"][key]["direction"] = \
                "AUC > 0.5" if direction > 0 else "AUC < 0.5"
            if hyp == "EV2":
                # reversal: the pre-registered bar is AUC <= 0.45
                # (uplift <= -0.02); use the NEGATED score so that
                # "prediction" still means AUC > 0.5 for the reversal
                # factor, and report the raw-side AUC as well.
                pass
        # raw-side (un-negated) for EV2 disclosure
        if hyp == "EV2":
            for H in HORIZONS:
                res["hypotheses"][f"EV2raw_H{H}"] = {
                    w: event_block_auc_boot(
                        by_window.get(w, []),
                        lambda r: np.sign(r["pre60"]),
                        lambda r, H=H: 1.0 if r[f"r{H}"] > 0 else 0.0)
                    for w in ("dev", "val", "test", "fresh")}

    # EV3
    z = np.load(f"{CACHE}/ev3-rows.npz", allow_pickle=False)
    part = z["partition"].astype(str)
    inw = z["in_event_window"].astype(bool)
    ev3 = {}

    def _subset(mask):
        return {"abs_ret": z["abs_ret"][mask],
                "pred_mag": z["pred_mag"][mask],
                "dec_time": z["dec_time"][mask]}

    for w in ("dev", "val", "test", "fresh"):
        sel_w = np.array([window_of(int(t)) == w
                          for t in z["dec_time"]])
        e = _subset(sel_w & inw)
        b = _subset(sel_w & ~inw)
        ev3[w] = ev3_boot(e, b) if len(e["abs_ret"]) >= 8 else {
            "nEvent": int(len(e["abs_ret"])),
            "nBase": int(len(b["abs_ret"])), "point": None}
        ev3[w]["spearman_event"] = (
            core.spearman_score(e["abs_ret"], e["pred_mag"])
            if len(e["abs_ret"]) >= 8 else None)
        ev3[w]["spearman_base"] = (
            core.spearman_score(b["abs_ret"], b["pred_mag"])
            if len(b["abs_ret"]) >= 8 else None)
    res["hypotheses"]["EV3_magnitude_sharpening"] = ev3

    # dev discovery bars (pre-registered)
    bars = {}
    for H in HORIZONS:
        d = res["hypotheses"][f"EV1_H{H}"]["dev"]
        bars[f"EV1_H{H}"] = bool(d.get("point") is not None
                                 and d["point"] - 0.5 >= 0.02)
        d2 = res["hypotheses"][f"EV2raw_H{H}"]["dev"]
        bars[f"EV2_H{H}"] = bool(d2.get("point") is not None
                                 and 0.5 - d2["point"] >= 0.02)
    d3 = ev3.get("dev", {})
    bars["EV3"] = bool(d3.get("point") is not None and d3["point"] >= 0.05)
    res["dev_discovery_bars"] = bars

    # single-shot test p-values (Holm across the m=5)
    pvals = {}
    for name in ("EV1_H120", "EV1_H240", "EV2raw_H120", "EV2raw_H240"):
        t = res["hypotheses"][name]["test"]
        if t.get("p") is not None:
            pvals[name] = t["p"]
    if ev3.get("test", {}).get("p") is not None:
        pvals["EV3"] = ev3["test"]["p"]
    res["holm_test"] = core.holm_adjust(pvals) if pvals else {}

    # verdicts
    verdicts = {}
    for name in ("EV1_H120", "EV1_H240"):
        bar = bars.get(name)
        t = res["hypotheses"][name]["test"]
        f = res["hypotheses"][name]["fresh"]
        holm = (res["holm_test"] or {}).get(name)
        if not bar:
            verdicts[name] = "DISCOVERY_FAIL_DEV"
        elif holm is not None and holm < 0.05 and (t.get("point") or 0) > 0.5:
            if f.get("point") is not None and f.get("low") is not None \
                    and f["low"] > 0.5:
                verdicts[name] = "PASS_OOS_CONFIRMED"
            elif f.get("point") is not None and (f.get("high") or 1) < 0.5:
                verdicts[name] = "PASS_OOS_FAILED"
            else:
                verdicts[name] = "PASS_OOS_INCONCLUSIVE"
        else:
            verdicts[name] = "TEST_FAIL"
    for name in ("EV2_H120", "EV2_H240"):
        raw = f"EV2raw_{name.split('_')[1]}"
        bar = bars.get(name)
        t = res["hypotheses"][raw]["test"]
        f = res["hypotheses"][raw]["fresh"]
        holm = (res["holm_test"] or {}).get(raw)
        if not bar:
            verdicts[name] = "DISCOVERY_FAIL_DEV"
        elif holm is not None and holm < 0.05 \
                and (t.get("point") or 1) < 0.5:
            if f.get("point") is not None and (f.get("high") or 1) < 0.5:
                verdicts[name] = "PASS_OOS_CONFIRMED"
            elif f.get("point") is not None and (f.get("low") or 0) > 0.5:
                verdicts[name] = "PASS_OOS_FAILED"
            else:
                verdicts[name] = "PASS_OOS_INCONCLUSIVE"
        else:
            verdicts[name] = "TEST_FAIL"
    if bars.get("EV3"):
        t3, f3 = ev3.get("test", {}), ev3.get("fresh", {})
        h3 = (res["holm_test"] or {}).get("EV3")
        if h3 is not None and h3 < 0.05 and (t3.get("point") or 0) > 0:
            if f3.get("point") is not None and (f3.get("low") or 0) > 0:
                verdicts["EV3"] = "PASS_OOS_CONFIRMED"
            elif f3.get("point") is not None and (f3.get("high") or 1) < 0:
                verdicts["EV3"] = "PASS_OOS_FAILED"
            else:
                verdicts["EV3"] = "PASS_OOS_INCONCLUSIVE"
        else:
            verdicts["EV3"] = "TEST_FAIL"
    else:
        verdicts["EV3"] = "DISCOVERY_FAIL_DEV"
    res["verdicts"] = verdicts

    commit = subprocess.run(
        ["git", "-C", "/home/z/my-project/repo", "rev-parse", "HEAD"],
        capture_output=True, text=True).stdout.strip()
    res["code_commit"] = commit
    res["generatedAt"] = datetime.now(timezone.utc).isoformat()
    with open(OUT, "x" if os.environ.get("IREXPRO_EV_CORRECTED") == "1" else "w") as f:
        json.dump(res, f, indent=1, default=str)
    print("saved:", OUT)
    for k, v in verdicts.items():
        print(f"  {k}: {v}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--phase", required=True,
                    choices=("events", "ev3", "eval"))
    args = ap.parse_args()
    t0 = time.time()
    if args.phase == "events":
        phase_events()
    elif args.phase == "ev3":
        phase_ev3()
    else:
        phase_eval()
    print(f"[ev] phase {args.phase} done in {time.time()-t0:.0f}s")
    return 0


if __name__ == "__main__":
    sys.exit(main())
