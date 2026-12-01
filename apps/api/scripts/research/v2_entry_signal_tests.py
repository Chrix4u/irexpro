#!/usr/bin/env python3
"""
V2 entry signal family tests — dependency-free asserts.

Covers: causal feature construction (future mutation cannot change a past
feature), M5 aggregation, target netting for long/short, fixed-rule signal
values, threshold selection, randomisation p-value bounds, and the
quote-derived proxy disclosure.
"""

import sys

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_entry_signal_families as fam
import v2_sig_core as core

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def synthetic_m1(n=1200, seed=7):
    rng = np.random.default_rng(seed)
    t = np.arange(n, dtype="int64") * 60 + 1_700_000_400
    step = rng.normal(0, 0.0003, n).cumsum()
    c = 1.1000 + step
    o = c + rng.normal(0, 0.00005, n)
    h = np.maximum(o, c) + np.abs(rng.normal(0, 0.00008, n))
    l = np.minimum(o, c) - np.abs(rng.normal(0, 0.00008, n))
    return pd.DataFrame({
        "t": t, "ct": t + 60, "o": o, "h": h, "l": l, "c": c,
        "tv": rng.integers(5, 60, n).astype("float32"),
        "sp": rng.integers(5, 30, n).astype("float32"),
    })


def test_m5_aggregation():
    m1 = synthetic_m1(900)
    m5 = fam.build_m5("EURUSD", m1)
    check("m5 rows = 180", len(m5) == 180)
    check("m5 first open = first m1 open", abs(m5["o"].iloc[0] - m1["o"].iloc[0]) < 1e-12)
    check("m5 first close = fifth m1 close", abs(m5["c"].iloc[0] - m1["c"].iloc[4]) < 1e-12)
    check("m5 first high = max of first five", abs(m5["h"].iloc[0] - m1["h"].iloc[:5].max()) < 1e-12)
    check("m5 first low = min of first five", abs(m5["l"].iloc[0] - m1["l"].iloc[:5].min()) < 1e-12)
    check("m5 tv = sum of five", abs(m5["tv"].iloc[0] - m1["tv"].iloc[:5].sum()) < 1e-9)


def test_causal_features():
    m1 = synthetic_m1(900)
    base = fam.build_m5("EURUSD", m1)
    # Mutate every bar after the first 600 M1 rows. Features up to M5 bar
    # 100 (M1 rows <= 500) must be bit-identical.
    mutated = m1.copy()
    mutated.loc[600:, "c"] = mutated.loc[600:, "c"] * 1.01
    mutated.loc[600:, "h"] = mutated.loc[600:, "h"] * 1.01
    mutated.loc[600:, "l"] = mutated.loc[600:, "l"] * 1.01
    other = fam.build_m5("EURUSD", mutated)
    cols = ["imb60", "imb15", "accel", "spreadZ", "volCompression",
            "rangePct", "mtf", "rsi14", "rsiSlope", "wick", "costPips"]
    same = True
    for col in cols:
        a = base[col].iloc[:100].to_numpy()
        b = other[col].iloc[:100].to_numpy()
        if not np.allclose(a, b, equal_nan=True):
            same = False
            print("  causal mismatch", col)
    check("features at/before M5 bar 100 are unchanged by future mutation", same)


def test_targets():
    m1 = synthetic_m1(900)
    m5 = fam.build_m5("EURUSD", m1)
    m5 = fam.attach_targets(m5, m1)
    # A 60-minute target from M5 close at index i must use the last M1 close
    # <= ct5 + 3600. Build the expected value for one row.
    i = 100
    target = int(m5["ct"].iloc[i]) + 60 * 60
    oi = np.searchsorted(m1["ct"].to_numpy(), target, side="right") - 1
    expected = (m1["c"].iloc[oi] - m5["c"].iloc[i]) / m5["atr14"].iloc[i]
    check("grossR_H60 matches the audited last-close rule",
          abs(m5["grossR_H60"].iloc[i] - expected) < 1e-9)
    check("netR = grossR - costR",
          abs(m5["netR_H60"].iloc[i] - (m5["grossR_H60"].iloc[i] - m5["costR"].iloc[i])) < 1e-12)


def test_signal_values():
    m1 = synthetic_m1(900)
    m5 = fam.build_m5("EURUSD", m1)
    for name in fam.FAMILIES:
        t = fam.GRIDS[name][0]
        s = fam.signal(name, m5, t)
        check(f"{name} signal in -1/0/1", set(np.unique(s)).issubset({-1, 0, 1}))


def test_short_netting():
    m1 = synthetic_m1(900)
    m5 = fam.build_m5("EURUSD", m1)
    m5 = fam.attach_targets(m5, m1)
    sig = np.zeros(len(m5), dtype="int8")
    sig[100] = -1
    tr = fam.trade_frame(m5, sig, 60)
    check("short trade frame has one row", len(tr) == 1)
    row = tr.iloc[0]
    expected = -m5["grossR_H60"].iloc[100] - m5["costR"].iloc[100]
    check("short netR = -grossR_H - costR", abs(row["netR"] - expected) < 1e-12)


def test_selection():
    # A frame where the signal is always +1 and netR is positive should
    # select the smallest threshold (most trades) with a positive mean.
    n = 500
    df = pd.DataFrame({
        "ct": np.arange(n) * 300 + 1_700_000_000,
        "hour": np.zeros(n, dtype=int),
        "grossR_H60": np.full(n, 0.10),
        "netR_H60": np.full(n, 0.05),
        "costR": np.full(n, 0.05),
        "imb60": np.full(n, 0.5),
        "imb15": np.full(n, 0.5),
        "c": np.full(n, 1.1),
        "ema48": np.full(n, 1.0),
        "accel": np.full(n, 0.1),
        "spreadZ": np.zeros(n),
        "mtf": np.full(n, 3.0),
        "volCompression": np.full(n, 0.5),
        "rangePct": np.full(n, 1.0),
        "rsiSlope": np.full(n, 0.0),
        "wick": np.zeros(n),
        "sessionActive": np.ones(n, dtype=bool),
        "failedBreakUp": np.zeros(n, dtype=bool),
        "failedBreakDown": np.zeros(n, dtype=bool),
        "costRatio": np.full(n, 5.0),
    })
    sel = fam.select_threshold(df, "QUOTE_PRESSURE", 60)
    check("selection chooses a valid positive threshold", sel["status"] == "SELECTED")
    check("selection mean is positive", sel["meanNetR"] > 0)


def test_randomization_bounds():
    rng = np.random.default_rng(3)
    net = rng.normal(0.01, 0.2, 200)
    gross = rng.normal(0.01, 0.2, 200)
    cost = np.full(200, 0.05)
    r = fam.randomization_p(net, gross, cost, n_draws=199, seed=3)
    check("randomisation p in [0,1]", 0.0 <= r["p"] <= 1.0)


def test_disclosure():
    check("module declares quote-derived proxies only",
          fam.__doc__ is not None and "quote-derived" in fam.__doc__.lower())
    check("families are fixed and distinct",
          len(fam.FAMILIES) == 9 and len(set(fam.FAMILIES)) == 9)


if __name__ == "__main__":
    test_m5_aggregation()
    test_causal_features()
    test_targets()
    test_signal_values()
    test_short_netting()
    test_selection()
    test_randomization_bounds()
    test_disclosure()
    if failures:
        print("FAILED:", failures)
        sys.exit(1)
    print("all entry-signal tests passed")
