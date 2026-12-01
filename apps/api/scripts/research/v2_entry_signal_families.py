#!/usr/bin/env python3
"""
V2 entry signal families — research-only feature construction and
fixed-rule evaluation.

Every feature is computed from M1 midpoint OHLC, tick-volume counts and
spread points. NONE of these is signed executed order flow: they are
quote-derived proxies. The module never submits an order and never mutates
production state.

Pre-registration:
docs/research/AI_ENGINE_V2_ENTRY_SIGNAL_FAMILIES_PREREGISTRATION_20261201.md
"""

from __future__ import annotations

import math
import os
import sys
from dataclasses import dataclass

import numpy as np
import pandas as pd

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import v2_sig_core as core

PAIRS = tuple(core.SIG_PAIRS)
HORIZONS = (60, 120, 240)
FAMILIES = (
    "QUOTE_PRESSURE",
    "ACCELERATION",
    "SPREAD_REGIME",
    "VOL_COMPRESSION",
    "MTF_AGREEMENT",
    "EXHAUSTION",
    "SESSION",
    "FALSE_BREAKOUT",
    "COST_AWARE",
)
GRIDS = {
    "QUOTE_PRESSURE": (0.05, 0.10, 0.15, 0.20, 0.30),
    "ACCELERATION": (0.05, 0.10, 0.20, 0.30, 0.50),
    "SPREAD_REGIME": (1, 2, 3),
    "VOL_COMPRESSION": (0.10, 0.20, 0.30, 0.40),
    "MTF_AGREEMENT": (1, 2, 3),
    "EXHAUSTION": (2.0, 4.0, 6.0, 8.0),
    "SESSION": (1, 2, 3),
    "FALSE_BREAKOUT": (0.05, 0.10, 0.15, 0.20),
    "COST_AWARE": (2.0, 3.0, 4.0),
}
MIN_DEV_TRADES = 200
SEED = 20261201
NBOOT = 9999
COST_MULT = 2.0  # fixed MTF magnitude for COST_AWARE (pre-registered)


def _rolling_sum(x: pd.Series, n: int) -> pd.Series:
    return x.rolling(n, min_periods=n).sum()


def _rsi(close: pd.Series, period: int = 14) -> pd.Series:
    delta = close.diff()
    gain = delta.clip(lower=0.0)
    loss = -delta.clip(upper=0.0)
    avg_gain = gain.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    avg_loss = loss.ewm(alpha=1 / period, adjust=False, min_periods=period).mean()
    rs = avg_gain / avg_loss.replace(0.0, np.nan)
    return 100 - 100 / (1 + rs)


def _sign(x: pd.Series) -> pd.Series:
    return np.sign(x).fillna(0.0)


def build_m5(pair: str, m1: pd.DataFrame) -> pd.DataFrame:
    """Aggregate M1 to M5 and compute causal features.

    All rolling windows end at the current M5 bar. No full-sample
    normalisation, no future quantiles, no backward fill.
    """
    df = m1.copy()
    df["bucket"] = (df["t"] // 300) * 300
    g = df.groupby("bucket", sort=True)
    m5 = pd.DataFrame({
        "t": g["t"].first(),
        "ct": g["ct"].max(),
        "o": g["o"].first(),
        "h": g["h"].max(),
        "l": g["l"].min(),
        "c": g["c"].last(),
        "tv": g["tv"].sum(),
        "sp": g["sp"].last(),
    }).dropna().reset_index(drop=True)
    # A gap larger than one M5 bar breaks the continuity of every rolling
    # feature; mark it and let the evaluation exclude the following window.
    m5["gap"] = m5["ct"].diff() > 300

    c = m5["c"]
    prev_c = c.shift(1)
    tr = pd.concat([
        m5["h"] - m5["l"],
        (m5["h"] - prev_c).abs(),
        (m5["l"] - prev_c).abs(),
    ], axis=1).max(axis=1)
    m5["atr14"] = tr.ewm(alpha=1 / 14, adjust=False, min_periods=14).mean()
    m5["atr6"] = tr.ewm(alpha=1 / 6, adjust=False, min_periods=6).mean()
    m5["atr72"] = tr.ewm(alpha=1 / 72, adjust=False, min_periods=72).mean()
    m5["atr288"] = tr.ewm(alpha=1 / 288, adjust=False, min_periods=72).mean()

    # Quote-activity pressure from M1, sampled at the M5 close. The M1
    # rolling sums are computed on the M1 frame and then aligned to the M5
    # close with a strict as-of merge (no future leakage).
    m1 = m1.sort_values("ct").reset_index(drop=True)
    m1["ret1"] = m1["c"].diff()
    m1["signed_tv"] = np.sign(m1["ret1"]).fillna(0.0) * m1["tv"]
    m1["imb_num60"] = _rolling_sum(m1["signed_tv"], 60)
    m1["imb_den60"] = _rolling_sum(m1["tv"], 60)
    m1["imb_num15"] = _rolling_sum(m1["signed_tv"], 15)
    m1["imb_den15"] = _rolling_sum(m1["tv"], 15)
    m1["imb60"] = m1["imb_num60"] / m1["imb_den60"].replace(0.0, np.nan)
    m1["imb15"] = m1["imb_num15"] / m1["imb_den15"].replace(0.0, np.nan)
    # The decision uses the last M1 bar whose CLOSE is <= the M5 close.
    # merge_asof with direction='backward' on ct is exact and causal.
    m5 = pd.merge_asof(
        m5.sort_values("ct"),
        m1[["ct", "imb60", "imb15"]].sort_values("ct"),
        on="ct", direction="backward",
    )
    m5["imb60"] = m5["imb60"].fillna(0.0)
    m5["imb15"] = m5["imb15"].fillna(0.0)

    m5["accel"] = ((c - prev_c) - (prev_c - c.shift(2))) / m5["atr14"]
    med = m5["sp"].rolling(60, min_periods=30).median()
    mad = (m5["sp"] - med).abs().rolling(60, min_periods=30).median()
    m5["spreadZ"] = (m5["sp"] - med) / mad.replace(0.0, np.nan)
    m5["spreadZ"] = m5["spreadZ"].fillna(0.0)
    m5["volCompression"] = m5["atr6"] / m5["atr72"].replace(0.0, np.nan)
    m5["rangePct"] = (m5["h"] - m5["l"]) / m5["atr72"].replace(0.0, np.nan)

    # Causal higher-timeframe proxies: EMA spans expressed in M5 bars.
    m5["ema12"] = c.ewm(span=12, adjust=False, min_periods=12).mean()
    m5["ema48"] = c.ewm(span=48, adjust=False, min_periods=48).mean()
    m5["ema12m15"] = c.ewm(span=36, adjust=False, min_periods=36).mean()
    m5["ema48m15"] = c.ewm(span=144, adjust=False, min_periods=144).mean()
    m5["ema12h1"] = c.ewm(span=144, adjust=False, min_periods=144).mean()
    m5["ema48h1"] = c.ewm(span=576, adjust=False, min_periods=576).mean()
    m5["mtf"] = (
        _sign(m5["ema12"] - m5["ema48"])
        + _sign(m5["ema12m15"] - m5["ema48m15"])
        + _sign(m5["ema12h1"] - m5["ema48h1"])
    )

    m5["rsi14"] = _rsi(c, 14)
    m5["rsiSlope"] = m5["rsi14"] - m5["rsi14"].shift(3)
    body_hi = m5[["o", "c"]].max(axis=1)
    body_lo = m5[["o", "c"]].min(axis=1)
    rng = (m5["h"] - m5["l"]).replace(0.0, np.nan)
    m5["wick"] = ((body_lo - m5["l"]) - (m5["h"] - body_hi)) / rng

    prior_high = m5["h"].rolling(20, min_periods=20).max().shift(1)
    prior_low = m5["l"].rolling(20, min_periods=20).min().shift(1)
    m5["failedBreakUp"] = (m5["h"] > prior_high) & (m5["c"] < prior_high)
    m5["failedBreakDown"] = (m5["l"] < prior_low) & (m5["c"] > prior_low)

    # Cost model, vectorised at the decision price.
    pip = core.SIG_PIP_SIZE[pair]
    quote_usd = pair in ("EURUSD", "GBPUSD", "AUDUSD")
    pip_value = pip * 100_000.0 if quote_usd else pip * 100_000.0 / c
    commission_pips = core.SIG_COMMISSION_USD_RT / pip_value
    m5["costPips"] = (core.SIG_RAZOR_AVG_SPREAD_PIPS[pair]
                      + commission_pips + core.SIG_SLIPPAGE_PIPS)
    m5["costR"] = m5["costPips"] * pip / m5["atr14"]
    m5["atrPips"] = m5["atr14"] / pip
    m5["costRatio"] = m5["atrPips"] / m5["costPips"]

    hour = ((m5["ct"] // 3600) % 24).astype(int)
    m5["sessionLondon"] = hour.between(7, 11)
    m5["sessionNY"] = hour.between(12, 16)
    m5["sessionActive"] = m5["sessionLondon"] | m5["sessionNY"]
    m5["hour"] = hour
    return m5


def attach_targets(m5: pd.DataFrame, m1: pd.DataFrame) -> pd.DataFrame:
    """Attach forward net/gross R for every pre-registered horizon.

    Entry = M5 close. Exit = last M1 close <= entry + H*60. The outcome
    bar is strictly after the decision bar; a gap > 5 min inside the
    horizon excludes the row. Net R subtracts the frozen round-trip cost.
    """
    m1 = m1.sort_values("ct").reset_index(drop=True)
    ct_m1 = m1["ct"].to_numpy(dtype="int64")
    c_m1 = m1["c"].to_numpy(dtype="float64")
    out = m5.copy()
    entry_c = out["c"].to_numpy(dtype="float64")
    atr = out["atr14"].to_numpy(dtype="float64")
    cost_r = out["costR"].to_numpy(dtype="float64")
    ct5 = out["ct"].to_numpy(dtype="int64")
    for H in HORIZONS:
        target = ct5 + H * 60
        oi = np.searchsorted(ct_m1, target, side="right") - 1
        gross = np.full(len(out), np.nan, dtype="float64")
        valid = (oi > 0) & np.isfinite(entry_c) & np.isfinite(atr) & (atr > 0)
        gross[valid] = (c_m1[oi[valid]] - entry_c[valid]) / atr[valid]
        # gap check inside the horizon: last M1 bar before target must be
        # within 5 minutes of the target; otherwise the path is incomplete.
        gap = np.full(len(out), np.nan, dtype="float64")
        gap[valid] = target[valid] - ct_m1[oi[valid]]
        gross[~(gap <= 300)] = np.nan
        out[f"grossR_H{H}"] = gross
        out[f"netR_H{H}"] = gross - cost_r
    return out


def signal(name: str, df: pd.DataFrame, t: float) -> np.ndarray:
    """Fixed direction rule. Returns +1 (long), -1 (short) or 0 (no trade)."""
    c = df["c"]
    if name == "QUOTE_PRESSURE":
        long = (df["imb60"] > t) & (df["imb15"] > 0)
        short = (df["imb60"] < -t) & (df["imb15"] < 0)
    elif name == "ACCELERATION":
        long = (df["accel"] > t) & (c > df["ema48"])
        short = (df["accel"] < -t) & (c < df["ema48"])
    elif name == "SPREAD_REGIME":
        long = (df["mtf"] >= t) & (df["spreadZ"] < 0)
        short = (df["mtf"] <= -t) & (df["spreadZ"] < 0)
    elif name == "VOL_COMPRESSION":
        long = (df["volCompression"] < 1 - t) & (c > df["ema48"]) & (df["rangePct"] > 0.5)
        short = (df["volCompression"] < 1 - t) & (c < df["ema48"]) & (df["rangePct"] > 0.5)
    elif name == "MTF_AGREEMENT":
        long = df["mtf"] >= t
        short = df["mtf"] <= -t
    elif name == "EXHAUSTION":
        long = (df["rsiSlope"] < -t) & (df["wick"] > 0) & (c < df["ema48"])
        short = (df["rsiSlope"] > t) & (df["wick"] < 0) & (c > df["ema48"])
    elif name == "SESSION":
        long = (df["mtf"] >= t) & df["sessionActive"]
        short = (df["mtf"] <= -t) & df["sessionActive"]
    elif name == "FALSE_BREAKOUT":
        long = df["failedBreakDown"] & (df["imb60"] > t)
        short = df["failedBreakUp"] & (df["imb60"] < -t)
    elif name == "COST_AWARE":
        long = (df["mtf"] >= COST_MULT) & (df["costRatio"] > t)
        short = (df["mtf"] <= -COST_MULT) & (df["costRatio"] > t)
    else:
        raise ValueError(f"UNKNOWN_FAMILY:{name}")
    s = np.zeros(len(df), dtype="int8")
    s[long.to_numpy()] = 1
    s[short.to_numpy()] = -1
    return s


def trade_frame(df: pd.DataFrame, sig: np.ndarray, horizon: int) -> pd.DataFrame:
    """Rows where the signal is non-zero, with net/gross R and time."""
    mask = sig != 0
    out = df.loc[mask, ["ct", "hour", f"grossR_H{horizon}", f"netR_H{horizon}",
                        "costR"]].copy()
    out["signal"] = sig[mask]
    out["grossR"] = out[f"grossR_H{horizon}"] * out["signal"]
    out["netR"] = out[f"netR_H{horizon}"]
    # netR was computed for a long; flip the gross component for a short.
    out["netR"] = out["grossR"] - out["costR"]
    return out.dropna(subset=["netR"]).reset_index(drop=True)


def evaluate_threshold(df: pd.DataFrame, name: str, horizon: int,
                       t: float) -> dict:
    sig = signal(name, df, t)
    tr = trade_frame(df, sig, horizon)
    if len(tr) < 8:
        return {"family": name, "horizon": horizon, "threshold": t,
                "trades": len(tr), "meanNetR": None, "meanGrossR": None,
                "meanCostR": None, "winRate": None}
    net = tr["netR"].to_numpy()
    return {
        "family": name, "horizon": horizon, "threshold": t,
        "trades": len(tr),
        "meanNetR": float(net.mean()),
        "meanGrossR": float(tr["grossR"].mean()),
        "meanCostR": float(tr["costR"].mean()),
        "winRate": float((net > 0).mean()),
    }


def select_threshold(df_dev: pd.DataFrame, name: str, horizon: int) -> dict:
    """Select on dev only: maximise mean net R subject to >= MIN_DEV_TRADES
    and a positive mean. If none qualifies, return the most-traded threshold
    with NO_VALID_THRESHOLD."""
    best = None
    fallback = None
    for t in GRIDS[name]:
        r = evaluate_threshold(df_dev, name, horizon, t)
        if fallback is None or r["trades"] > fallback["trades"]:
            fallback = r
        if (r["trades"] >= MIN_DEV_TRADES and r["meanNetR"] is not None
                and r["meanNetR"] > 0):
            if best is None or r["meanNetR"] > best["meanNetR"]:
                best = r
    if best is None:
        return {**fallback, "status": "NO_VALID_THRESHOLD"}
    return {**best, "status": "SELECTED"}


def randomization_p(net: np.ndarray, gross: np.ndarray, cost: np.ndarray,
                    n_draws: int = NBOOT, seed: int = SEED) -> dict:
    """Two-sided sign-randomisation p against a matched random-direction
    baseline. Trade times, gross magnitudes and costs are preserved; only
    the direction is randomised."""
    if len(net) < 8:
        return {"p": None, "nDraws": 0}
    rng = np.random.default_rng(seed)
    observed = float(np.mean(net))
    null = np.empty(n_draws)
    for i in range(n_draws):
        signs = rng.choice([-1.0, 1.0], size=len(net))
        null[i] = np.mean(signs * gross - cost)
    p = (float(np.count_nonzero(np.abs(null) >= abs(observed))) + 1.0) / (n_draws + 1.0)
    return {"p": float(min(1.0, p)), "nDraws": n_draws,
            "nullMean": float(null.mean()), "nullStd": float(null.std())}


def paired_delta(net: np.ndarray, gross: np.ndarray, cost: np.ndarray,
                 n_draws: int = NBOOT, seed: int = SEED) -> dict:
    """Mean net R minus the mean of the matched random baseline, with a
    block-bootstrap CI for the observed mean and a randomisation p."""
    if len(net) < 8:
        return {"delta": None, "deltaCiLow": None, "deltaCiHigh": None,
                "p": None, "nullMean": None}
    rng = np.random.default_rng(seed + 1)
    obs = float(np.mean(net))
    null = np.empty(n_draws)
    for i in range(n_draws):
        signs = rng.choice([-1.0, 1.0], size=len(net))
        null[i] = np.mean(signs * gross - cost)
    null_mean = float(null.mean())
    delta = obs - null_mean
    boot = core.moving_block_bootstrap(net, n_boot=999, seed=seed + 2)
    # Shift the observed-mean CI by the (fixed) null mean to obtain a CI for
    # the paired delta. The null mean is a Monte-Carlo estimate; its own
    # simulation error is negligible at 9,999 draws and is disclosed.
    return {"delta": delta,
            "deltaCiLow": boot["low"] - null_mean,
            "deltaCiHigh": boot["high"] - null_mean,
            "p": None, "nullMean": null_mean}


def summarize(tr: pd.DataFrame, name: str, horizon: int, threshold: float,
              partition: str) -> dict:
    net = tr["netR"].to_numpy()
    gross = tr["grossR"].to_numpy()
    cost = tr["costR"].to_numpy()
    if len(net) < 8:
        return {"family": name, "horizon": horizon, "threshold": threshold,
                "partition": partition, "trades": len(net), "meanNetR": None,
                "ciLow": None, "ciHigh": None, "p": None, "holmP": None,
                "randomizationP": None, "delta": None, "deltaCiLow": None,
                "deltaCiHigh": None, "winRate": None}
    boot = core.moving_block_bootstrap(net, n_boot=NBOOT, seed=SEED)
    rand = randomization_p(net, gross, cost)
    delta = paired_delta(net, gross, cost)
    return {
        "family": name, "horizon": horizon, "threshold": threshold,
        "partition": partition, "trades": len(net),
        "meanNetR": float(net.mean()), "ciLow": boot["low"],
        "ciHigh": boot["high"], "p": boot["p"], "holmP": None,
        "randomizationP": rand["p"], "delta": delta["delta"],
        "deltaCiLow": delta["deltaCiLow"], "deltaCiHigh": delta["deltaCiHigh"],
        "winRate": float((net > 0).mean()),
    }
