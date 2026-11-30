#!/usr/bin/env python3
"""
V2 SIG core: elapsed-time labels, first-passage/barrier outcomes,
Pepperstone cost model, and dependence-aware statistics.

Mirrors the audited HX conventions (v2-hx-dataset.cjs / v2-hx-statistics.cjs):
  - outcome price = close of the LAST M1 bar fully closed by T
    (a bar covering T is never used);
  - partition assignment by OUTCOME AVAILABILITY, never decision time;
  - synchronized UTC boundaries dev/val/test/fresh shared by all pairs;
  - gap accounting: closure spanning flagged when gap > 120 s;
  - moving-block bootstrap, block length n^(1/3) with lag-1 inflator,
    9,999 replicates, seed 20261129;
  - Holm step-down correction across the pre-registered family.

Research-only. Never order authority. Pre-registration:
docs/research/AI_ENGINE_V2_SIG_PREREGISTRATION_20261129.md
"""

from __future__ import annotations

import hashlib
import json
import math
import os
from dataclasses import dataclass

import numpy as np
import pandas as pd

SIG_SEED = 20261129
SIG_NBOOT = 9999
SIG_ALPHA = 0.05
SIG_GAP_SECONDS = 120  # >2min between target and availability = closure span

SIG_HORIZONS = (60, 120, 240)          # H3 primary focus: 120/240
SIG_BARRIER_GRID = ((1.0, 1.0), (1.5, 1.0), (2.0, 1.0))  # (a, b) in ATR units

# Synchronized UTC partition boundaries (epoch seconds) — amended per
# SIG Amendment #1 (actual corpus coverage; chronological, availability-
# based): dev through 2025-03, val 2025-11..12, test 2026-01..03,
# fresh = 2026-11 from m1-fresh2 only.
def sig_partition_boundaries() -> dict:
    utc = lambda iso: int(pd.Timestamp(f"{iso}T00:00:00Z").timestamp())
    return {
        "devEnd": utc("2025-04-01"),
        "valEnd": utc("2026-01-01"),
        "testEnd": utc("2026-04-01"),
        "freshEnd": utc("2026-12-01"),
    }


def utc_epoch(iso_date: str, hour: int = 0) -> int:
    """Epoch seconds of a UTC calendar boundary.

    DERIVED, never hand-typed. Review finding (2026-11-30, PR #885):
    the hand-typed TM constants 1775107200 / 1793577600 disagree with
    the documented 2026-04-01 / 2026-11-01 UTC boundaries (they equal
    2026-04-02T05:20Z / 2026-11-02T00:00Z). All window bounds must be
    derived from calendar dates through this helper so the code and the
    pre-registration can never drift apart.
    """
    ts = pd.Timestamp(f"{iso_date}T{hour:02d}:00:00Z")
    return int(ts.timestamp())


def tm_windows() -> dict:
    """TM campaign windows, derived from the documented UTC boundaries.

    test  = 2026-01-01 .. 2026-04-01 (SIG test window, fit-free)
    beyond= 2026-04-01 .. 2026-11-01 (SIG-out-of-fit; NOTE: examined by
             the prior HX research program incl. its May-Oct sealed
             test — 'beyond', NOT globally-untouched; see the TM2
             Amendment #2 provenance reclassification).
    """
    return {
        "test": (utc_epoch("2026-01-01"), utc_epoch("2026-04-01")),
        "beyond": (utc_epoch("2026-04-01"), utc_epoch("2026-11-01")),
    }


def outcome_availability_bound(dec_times, horizon_s: int) -> int:
    """Last decision time whose full outcome window is available.

    A decision is outcome-evaluable only if dec_time + horizon_s does
    not exceed the last observed decision-row time; windows passed to
    the runners are capped at this bound so no decision near the data
    edge is silently dropped or half-simulated."""
    arr = np.asarray(dec_times)
    if arr.size == 0:
        raise ValueError("SIG_AVAILABILITY_EMPTY")
    return int(arr.max()) - int(horizon_s)


def verify_corpus_alignment(m1, d, pair: str, horizon: int = 240):
    """Fail-closed dataset-vs-corpus alignment guard (2026-11-30).

    The frozen datasets store M1 indices (L{H}_dec_idx) computed against
    the corpus AS IT EXISTED at build time. If corpus months have since
    gone missing, stored indices point at the wrong bars and simulations
    silently run on misaligned paths. Matching bar COUNTS never proved
    identity (review finding 5); this guard asserts the index domain AND
    the decision-time correspondence before any simulation is allowed.
    Raises SystemExit with CORPUS_DATASET_MISALIGNED on violation.
    """
    ct = m1["ct"].to_numpy()
    dec_idx = d[f"L{horizon}_dec_idx"].astype("int64")
    dec_time = d[f"L{horizon}_dec_time"].astype("int64")
    if len(dec_idx) and int(dec_idx.max()) >= len(ct):
        raise SystemExit(
            f"CORPUS_DATASET_MISALIGNED[{pair}]: dataset max dec_idx "
            f"{int(dec_idx.max())} exceeds corpus bars {len(ct)} — the M1 "
            f"corpus is incomplete relative to the frozen dataset "
            f"(missing months must be restored; see the dataset archive "
            f"manifests)")
    if len(dec_idx):
        off = np.abs(ct[dec_idx] - dec_time)
        frac_ok = float(np.mean(off < 120))
        if frac_ok < 0.999:
            raise SystemExit(
                f"CORPUS_DATASET_MISALIGNED[{pair}]: only "
                f"{frac_ok:.4%} of decision rows map to their stored bar "
                f"close times — the M1 corpus does not match the frozen "
                f"dataset (restore the pinned corpus months)")


SIG_PIP_SIZE = {
    # Pip = 10**(-price_digits+1): five-decimal majors (incl. USDCAD and
    # USDCHF, which are NOT JPY-style pairs) -> 0.0001; USDJPY (3 digits)
    # -> 0.01. DEFECT FIXED 2026-11-30 (session 3): USDCAD/USDCHF were
    # wrongly set to 0.01, inflating their simulated round-trip cost
    # ~100x and contaminating every cost-based result for those two
    # pairs (TM campaign isolation ladder; H10 computed a fortiori).
    "EURUSD": 0.0001, "GBPUSD": 0.0001, "AUDUSD": 0.0001,
    "USDJPY": 0.01, "USDCAD": 0.0001, "USDCHF": 0.0001,
}
# Pepperstone Razor published average spreads (pips), fetched 2026-11-29.
SIG_RAZOR_AVG_SPREAD_PIPS = {
    "EURUSD": 0.1, "GBPUSD": 0.3, "USDJPY": 0.3,
    "AUDUSD": 0.1, "USDCAD": 0.2, "USDCHF": 0.2,
}
SIG_COMMISSION_USD_RT = 7.0   # $3.50/lot/side (Razor), $7 round trip
SIG_SLIPPAGE_PIPS = 0.2       # disclosed assumption
SIG_FINANCING_PA = 0.025      # financing sensitivity: +2.5% p.a.
SIG_PAIRS = ("EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF")


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_pair_m1(data_dir: str, pair: str) -> pd.DataFrame:
    """Load a pair's full M1 corpus (sorted, deduped) with epoch-second times.

    Columns kept: t (open, epoch s), ct (close, epoch s), o/h/l/c (float32),
    tv (tick volume), sp (spread points).
    """
    files = sorted(
        f for f in os.listdir(data_dir)
        if f.startswith(f"{pair}_") and f.endswith("_M1.csv")
    )
    if not files:
        raise ValueError(f"SIG_DATA_NO_FILES:{pair}:{data_dir}")
    frames = []
    for fn in files:
        df = pd.read_csv(
            os.path.join(data_dir, fn),
            usecols=["timestamp", "open", "high", "low", "close", "tick_volume",
                     "spread_points"],
            dtype={"open": "float32", "high": "float32", "low": "float32",
                   "close": "float32", "tick_volume": "float32",
                   "spread_points": "float32"},
        )
        ts = pd.to_datetime(df.pop("timestamp"), utc=True, format="ISO8601")
        # epoch seconds, unit-independent: pandas 2.x parses to
        # datetime64[ns] but pandas 3.x to datetime64[us] — a bare
        # astype(int64) would silently scale by the resolution
        df["t"] = ((ts - pd.Timestamp("1970-01-01", tz="UTC"))
                   // pd.Timedelta(seconds=1)).astype("int64")
        frames.append(df)
    m1 = pd.concat(frames, ignore_index=True)
    m1 = m1.drop_duplicates(subset="t").sort_values("t").reset_index(drop=True)
    m1["ct"] = m1["t"] + 60
    m1 = m1.rename(columns={"open": "o", "high": "h", "low": "l", "close": "c",
                            "tick_volume": "tv", "spread_points": "sp"})
    return m1[["t", "ct", "o", "h", "l", "c", "tv", "sp"]]


def decision_grid(m1: pd.DataFrame, grid: str = "h1") -> np.ndarray:
    """M1 indices whose CLOSE time is exactly on the hour (grid='h1') or
    on a 5-minute boundary (grid='m5'). Decision time = bar close time."""
    ct = m1["ct"].to_numpy()
    if grid == "h1":
        mask = (ct % 3600) == 0
    elif grid == "m5":
        mask = (ct % 300) == 0
    else:
        raise ValueError(f"SIG_GRID_INVALID:{grid}")
    return np.flatnonzero(mask)


def assign_partition(avail: np.ndarray, bounds: dict) -> np.ndarray:
    """Partition labels by outcome availability (HX rule)."""
    p = np.empty(len(avail), dtype="<U6")
    p[(avail <= bounds["devEnd"]) & (avail > 0)] = "dev"
    p[(avail > bounds["devEnd"]) & (avail <= bounds["valEnd"])] = "val"
    p[(avail > bounds["valEnd"]) & (avail <= bounds["testEnd"])] = "test"
    p[(avail > bounds["testEnd"]) & (avail <= bounds["freshEnd"])] = "fresh"
    p[avail > bounds["freshEnd"]] = "beyond"
    return p


def elapsed_time_outcomes(m1: pd.DataFrame, dec_idx: np.ndarray,
                          horizon_min: int) -> pd.DataFrame:
    """Elapsed-time H-minute outcomes for each decision (audited HX rule).

    decision time D = close of decision bar; T = D + H*60;
    outcome bar = last M1 bar with close time <= T; availability = its
    close time; gap = T - availability; spansClosure = gap > 120 s.
    """
    ct = m1["ct"].to_numpy()
    c = m1["c"].to_numpy()
    D = ct[dec_idx]
    T = D + horizon_min * 60
    oi = np.searchsorted(ct, T, side="right") - 1  # last closed by T
    valid = oi > dec_idx  # outcome strictly after the decision bar
    oi = np.where(valid, oi, -1)
    out = pd.DataFrame({
        "dec_idx": dec_idx,
        "dec_time": D,
        "target_time": T,
        "out_idx": oi,
        "avail_time": np.where(oi >= 0, ct[np.clip(oi, 0, len(ct) - 1)], 0),
        "out_close": np.where(oi >= 0, c[np.clip(oi, 0, len(c) - 1)], np.nan),
        "dec_close": c[dec_idx],
    })
    out["gap_seconds"] = out["target_time"] - out["avail_time"]
    out["spansClosure"] = out["gap_seconds"] > SIG_GAP_SECONDS
    out["ret"] = (np.log(out["out_close"]) - np.log(out["dec_close"])).astype("float32")
    out.loc[~valid, ["out_idx", "avail_time", "out_close", "ret"]] = np.nan
    return out


@dataclass
class BarrierResult:
    mfe: np.ndarray          # max favorable excursion, ATR units (long side)
    mae: np.ndarray          # max adverse excursion, ATR units (long side)
    hit: dict                # (a,b) -> +1 TP first / -1 SL first / 0 timeout
    dur: dict                # (a,b) -> seconds to first hit (NaN if timeout)
    path_end_idx: np.ndarray # outcome bar index per decision (-1 invalid)


def barrier_outcomes(m1: pd.DataFrame, dec_idx: np.ndarray,
                     out_idx: np.ndarray, atr: np.ndarray,
                     dir_long: np.ndarray | None = None,
                     grid=SIG_BARRIER_GRID, conservative_tie: bool = True,
                     ) -> BarrierResult:
    """First-passage outcomes on the M1 path (decision bar, exclusive] to
    outcome bar (inclusive]. Trade direction is supplied by the caller
    (the pre-registered continuation rule: long iff the elapsed-time
    past-horizon return is positive); MFE/MAE are reported on the LONG
    side. Same-bar TP+SL counts as SL (conservative tie rule).
    """
    n = len(dec_idx)
    mfe = np.full(n, np.nan, dtype="float32")
    mae = np.full(n, np.nan, dtype="float32")
    hit = {ab: np.zeros(n, dtype="int8") for ab in grid}
    dur = {ab: np.full(n, np.nan) for ab in grid}
    h = m1["h"].to_numpy("float64")
    l = m1["l"].to_numpy("float64")
    c = m1["c"].to_numpy("float64")
    ct = m1["ct"].to_numpy()
    for k in range(n):
        oi_raw = out_idx[k]
        if not np.isfinite(oi_raw):
            continue
        di, oi = int(dec_idx[k]), int(oi_raw)
        if oi < 0 or oi <= di or not np.isfinite(atr[k]) or atr[k] <= 0:
            continue
        hi = h[di + 1: oi + 1]
        lo = l[di + 1: oi + 1]
        if hi.size == 0:
            continue
        entry = float(c[di])
        a = float(atr[k])
        mfe[k] = (hi.max() - entry) / a
        mae[k] = (entry - lo.min()) / a
        long = bool(dir_long[k]) if dir_long is not None else True
        for (up, dn) in grid:
            tp_long = hi >= entry + up * a
            sl_long = lo <= entry - dn * a
            tp_short = lo <= entry - up * a
            sl_short = hi >= entry + dn * a
            i_tp_l = np.argmax(tp_long) if tp_long.any() else -1
            i_sl_l = np.argmax(sl_long) if sl_long.any() else -1
            i_tp_s = np.argmax(tp_short) if tp_short.any() else -1
            i_sl_s = np.argmax(sl_short) if sl_short.any() else -1
            if long:
                i_tp, i_sl = i_tp_l, i_sl_l
            else:
                i_tp, i_sl = i_tp_s, i_sl_s
            if i_tp < 0 and i_sl < 0:
                hit[(up, dn)][k] = 0
                continue
            if i_sl < 0:                      # TP hit only
                hit[(up, dn)][k] = 1
                dur[(up, dn)][k] = float(ct[di + 1 + i_tp] - ct[di])
            elif i_tp < 0:                    # SL hit only
                hit[(up, dn)][k] = -1
                dur[(up, dn)][k] = float(ct[di + 1 + i_sl] - ct[di])
            elif i_sl < i_tp:                 # SL strictly first
                hit[(up, dn)][k] = -1
                dur[(up, dn)][k] = float(ct[di + 1 + i_sl] - ct[di])
            elif i_tp < i_sl:                 # TP strictly first
                hit[(up, dn)][k] = 1
                dur[(up, dn)][k] = float(ct[di + 1 + i_tp] - ct[di])
            else:                             # same bar -> conservative SL
                hit[(up, dn)][k] = -1
                dur[(up, dn)][k] = float(ct[di + 1 + i_sl] - ct[di])
    return BarrierResult(mfe=mfe, mae=mae, hit=hit, dur=dur,
                         path_end_idx=out_idx.copy())


horizon_bars = 240  # past-window length for the continuation direction rule


def _overnights_crossed(entry_time: int, exit_time: int) -> int:
    """Number of 22:00 UTC lines crossed in (entry, exit] (HX convention)."""
    if exit_time <= entry_time:
        return 0
    day = 86400
    line = 22 * 3600
    first = ((entry_time // day) * day) + line
    if first <= entry_time:
        first += day
    return max(0, int((exit_time - first) // day) + 1)


def pepperstone_cost_pips(pair: str, entry_price: float,
                          hold_seconds: float = 0.0,
                          entry_time: int | None = None,
                          exit_time: int | None = None) -> dict:
    """Frozen Pepperstone Razor round-trip cost (identical to HX F-2).

    Financing sensitivity (HX convention): 2.5% p.a. = 0.025/365 per
    overnight crossed, in return units, applied per 22:00 UTC line
    crossed during the hold; expressed here in price pips.
    """
    pip = SIG_PIP_SIZE[pair]
    quote_usd = pair in ("EURUSD", "GBPUSD", "AUDUSD")
    pip_value = pip * 100_000.0 if quote_usd else pip * 100_000.0 / entry_price
    if not (pip_value > 0 and math.isfinite(pip_value)):
        raise ValueError(f"SIG_COST_PIPVALUE:{pair}:{pip_value}")
    commission_pips = SIG_COMMISSION_USD_RT / pip_value
    spread = SIG_RAZOR_AVG_SPREAD_PIPS[pair]
    base = spread + commission_pips + SIG_SLIPPAGE_PIPS
    fin = 0.0
    if entry_time is not None and exit_time is not None:
        overnights = _overnights_crossed(entry_time, exit_time)
        fin = overnights * (SIG_FINANCING_PA / 365.0) * entry_price / pip
    elif hold_seconds and hold_seconds > 0:
        fin = (SIG_FINANCING_PA / 365.0) * (hold_seconds / 86400.0) \
            * entry_price / pip
    return {
        "spreadPips": spread,
        "commissionPips": commission_pips,
        "slippagePips": SIG_SLIPPAGE_PIPS,
        "roundTripPips": base,
        "financingPips": fin,
        "withFinancingPips": base + fin,
        "pipValueUsd": pip_value,
    }


def choose_block_length(n: int, observed_lag1: float = 0.0) -> int:
    """HX rule: n^(1/3) with a serial-correlation inflator (cap n/10)."""
    base = max(2, math.ceil(n ** (1 / 3)))
    inflator = 1 + min(abs(observed_lag1), 0.95)
    return max(2, min(math.ceil(base * inflator), math.ceil(n / 10)))


def lag1_autocorr(x: np.ndarray) -> float:
    x = np.asarray(x, dtype="float64")
    n = x.size
    if n < 3:
        return 0.0
    d = x - x.mean()
    den = float(d @ d)
    if den == 0:
        return 0.0
    return float((d[:-1] @ d[1:]) / den)


def moving_block_bootstrap(values: np.ndarray,
                           n_boot: int = SIG_NBOOT, alpha: float = SIG_ALPHA,
                           seed: int = SIG_SEED, block: int | None = None,
                           ) -> dict:
    """Moving-block bootstrap of the mean.

    Values are resampled as contiguous blocks (moving-block), deterministic
    seeded PRNG. Returns point estimate, percentile CI, and a two-sided
    bootstrap p-value against 0. Index-based statistics (AUC/Spearman) use
    bootstrap_index_stat instead.
    """
    v = np.asarray(values, dtype="float64")
    v = v[np.isfinite(v)]
    n = v.size
    if n < 8:
        return {"n": n, "point": float(v.mean()) if n else float("nan"),
                "low": None, "high": None, "p": None, "blockLength": None,
                "nBoot": 0, "alpha": alpha,
                "method": "insufficient observations (n < 8); interval withheld"}
    b = block if block else choose_block_length(n, lag1_autocorr(v))
    rng = np.random.default_rng(seed)
    point = float(v.mean())
    stats = np.empty(n_boot)
    nblocks = int(math.ceil(n / b))
    starts_max = n - b
    for i in range(n_boot):
        starts = rng.integers(0, starts_max + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(b)[None, :]).ravel()[:n]
        stats[i] = v[idx].mean()
    lo, hi = np.quantile(stats, [alpha / 2, 1 - alpha / 2])
    # H0: mean = 0 -> uncentered tail probability of the bootstrap
    # distribution (the centred variant is degenerate: it always yields
    # p ~ 1 because the resampling distribution is centred on the point).
    # Add-one correction: a zero tail count must not report p = 0.0 — the
    # smallest attainable two-sided p with B replicates is 2/(B+1)
    # (review finding: artifact p-values of exactly 0.0 are reported as
    # p < 2/(B+1), i.e. < 0.0002 at B = 9,999).
    tail_low = (float(np.count_nonzero(stats <= 0)) + 1.0) / (n_boot + 1.0)
    tail_high = (float(np.count_nonzero(stats >= 0)) + 1.0) / (n_boot + 1.0)
    p = min(1.0, 2.0 * min(tail_low, tail_high))
    return {"n": n, "point": point, "low": float(lo), "high": float(hi),
            "p": p, "blockLength": b, "nBoot": n_boot, "alpha": alpha,
            "ciExcludesZero": bool(lo > 0 or hi < 0),
            "method": "moving-block bootstrap of the mean"}


def bootstrap_index_stat(y: np.ndarray, x: np.ndarray, stat: str = "auc",
                         n_boot: int = SIG_NBOOT, alpha: float = SIG_ALPHA,
                         seed: int = SIG_SEED) -> dict:
    """Moving-block bootstrap of an index-based statistic (AUC/Spearman).

    Resamples row indices in contiguous blocks; the statistic is recomputed
    on the resample, so serial dependence is preserved under H0 testing.
    """
    y = np.asarray(y); x = np.asarray(x, dtype="float64")
    ok = np.isfinite(x) & np.isfinite(y)
    y, x = y[ok], x[ok]
    n = y.size
    if n < 8:
        return {"n": n, "point": None, "low": None, "high": None, "p": None,
                "nBoot": 0, "alpha": alpha,
                "method": f"{stat}: insufficient observations"}
    b = choose_block_length(n, lag1_autocorr(x))
    rng = np.random.default_rng(seed)
    nblocks = int(math.ceil(n / b))
    point = _index_stat(y, x, stat)
    stats = np.empty(n_boot)
    starts_max = n - b  # blocks must fit inside [0, n)
    for i in range(n_boot):
        starts = rng.integers(0, starts_max + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(b)[None, :]).ravel()[:n]
        stats[i] = _index_stat(y[idx], x[idx], stat)
    lo, hi = np.quantile(stats, [alpha / 2, 1 - alpha / 2])
    # H0: statistic = 0 -> uncentered tail probability (centred variant is
    # degenerate, always p ~ 1; see moving_block_bootstrap note). Add-one
    # correction as above: p is floored at 2/(B+1), never exactly 0.
    tail_low = (float(np.count_nonzero(stats <= 0)) + 1.0) / (n_boot + 1.0)
    tail_high = (float(np.count_nonzero(stats >= 0)) + 1.0) / (n_boot + 1.0)
    p = min(1.0, 2.0 * min(tail_low, tail_high))
    return {"n": n, "point": float(point), "low": float(lo), "high": float(hi),
            "p": p, "blockLength": b, "nBoot": n_boot, "alpha": alpha,
            "ciExcludesZero": bool(lo > 0 or hi < 0),
            "method": f"moving-block bootstrap of {stat}"}


def _index_stat(y: np.ndarray, x: np.ndarray, stat: str) -> float:
    if stat == "auc":
        pos = y > 0
        npos = int(pos.sum())
        if npos == 0 or npos == len(y):
            return 0.5
        r = _rankdata(x)
        s = r[pos].sum()
        return (s - npos * (npos + 1) / 2.0) / (npos * (len(y) - npos))
    if stat == "spearman":
        rx, ry = _rankdata(x), _rankdata(y)
        rx -= rx.mean(); ry -= ry.mean()
        den = math.sqrt(float(rx @ rx) * float(ry @ ry))
        return float(rx @ ry) / den if den > 0 else 0.0
    raise ValueError(f"SIG_STAT_INVALID:{stat}")


def _rankdata(x: np.ndarray) -> np.ndarray:
    """Average ranks (ties averaged), O(n log n)."""
    order = np.argsort(x, kind="mergesort")
    ranks = np.empty(len(x))
    sx = x[order]
    i = 0
    while i < len(x):
        j = i
        while j + 1 < len(x) and sx[j + 1] == sx[i]:
            j += 1
        avg = (i + j) / 2.0 + 1.0
        ranks[order[i:j + 1]] = avg
        i = j + 1
    return ranks


def holm_adjust(pvals: dict) -> dict:
    """Holm-Bonferroni step-down adjusted p-values (family-wise)."""
    items = sorted(((k, p) for k, p in pvals.items()
                    if p is not None and math.isfinite(p)),
                   key=lambda kv: kv[1])
    m = len(items)
    adj, running = {}, 0.0
    for i, (k, p) in enumerate(items):
        running = max(running, min(1.0, (m - i) * p))
        adj[k] = running
    for k, p in pvals.items():
        if k not in adj:
            adj[k] = None
    return adj


def auc_score(y: np.ndarray, x: np.ndarray) -> float:
    return _index_stat(np.asarray(y), np.asarray(x, dtype="float64"), "auc")


def spearman_score(y: np.ndarray, x: np.ndarray) -> float:
    return _index_stat(np.asarray(y), np.asarray(x, dtype="float64"),
                       "spearman")
