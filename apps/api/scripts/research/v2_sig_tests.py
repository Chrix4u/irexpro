#!/usr/bin/env python3
"""
V2 SIG research tests — dependency-free asserts (CI: python3 v2_sig_tests.py).
Covers: Holm, block-length rule, MBB p-value (regression: centred-p bug),
barrier first-hit truth table, elapsed-time outcome rule, partitions,
Pepperstone cost constants, overnights, AUC/Spearman basics.
"""

import sys
import math

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


# 1. Holm step-down
p = {"b": 0.01, "a": 0.03, "c": 0.20, "d": None}
adj = core.holm_adjust(p)
check("holm monotone + family size", adj["b"] == 0.03 and adj["a"] == 0.06
      and adj["c"] == 0.20 and adj["d"] is None)

# 2. block-length rule (HX parity)
check("block n=1000 lag1=0", core.choose_block_length(1000, 0.0) == 10)
check("block inflator", core.choose_block_length(1000, 0.9) ==
      min(math.ceil(10 * 1.9), 100))

# 3. MBB p-value regression: strongly positive series must yield small p
rng = np.random.default_rng(1)
res = core.moving_block_bootstrap(rng.normal(1.0, 0.1, 4000), n_boot=999)
check("mbb positive series p small", res["p"] < 0.01)
check("mbb CI excludes 0", res["low"] > 0)
res0 = core.moving_block_bootstrap(rng.normal(0.0, 1.0, 4000), n_boot=999)
check("mbb null series p large", res0["p"] > 0.05)

# 3b. MBB p-value floor (review finding 2026-11-30): a zero tail count must
# report p >= 2/(B+1) (add-one correction), never exactly 0.0.
res_strong = core.moving_block_bootstrap(rng.normal(5.0, 0.01, 4000),
                                         n_boot=999)
check("mbb p floored at 2/(B+1)", res_strong["p"] >= 2 / 1000 - 1e-12
      and res_strong["p"] > 0)
y_strong = (rng.normal(size=4000) > 0).astype(int)
x_strong = y_strong * 50.0 + rng.normal(size=4000)
boot_strong = core.bootstrap_index_stat(y_strong, x_strong, "auc", n_boot=499)
check("index-stat p floored at 2/(B+1)",
      boot_strong["p"] >= 2 / 500 - 1e-12 and boot_strong["p"] > 0)

# 4. index-stat bootstrap regression: same fix
y = (rng.normal(size=4000) > 0).astype(int)
x = y * 0.8 + rng.normal(size=4000)  # informative feature
boot = core.bootstrap_index_stat(y, x, "auc", n_boot=499)
check("index auc informative p small", boot["p"] < 0.05)

# 5. barrier first-hit truth table on synthetic M1 paths
def barrier_case(hi_path, lo_path, dir_long):
    n = len(hi_path) + 1
    m1 = pd.DataFrame({
        "t": np.arange(n) * 60, "ct": np.arange(n) * 60 + 60,
        "o": np.full(n, 1.0), "h": np.full(n, 1.0), "l": np.full(n, 1.0),
        "c": np.full(n, 1.0), "tv": np.ones(n), "sp": np.ones(n)})
    # decision bar at index 0 (entry 1.0, ATR 0.1); path bars appended
    hi = np.concatenate([[1.0], hi_path])
    lo = np.concatenate([[1.0], lo_path])
    m1["h"] = hi; m1["l"] = lo
    br = core.barrier_outcomes(m1, np.array([0]),
                               np.array([len(hi_path)]),
                               np.array([0.1]),
                               np.array([dir_long]))
    return int(br.hit[(1.0, 1.0)][0])


check("barrier TP-only -> +1", barrier_case(
    [1.05, 1.12], [0.99, 0.99], True) == 1)
check("barrier SL-only -> -1", barrier_case(
    [1.02, 1.02], [0.90, 0.89], True) == -1)
check("barrier SL first -> -1", barrier_case(
    [1.00, 0.90, 1.15], [0.99, 0.90, 0.90], True) == -1)
check("barrier TP first -> +1", barrier_case(
    [1.00, 1.15, 0.90], [0.99, 0.99, 0.90], True) == 1)

# 6. elapsed-time outcome: last bar CLOSED by T is used
n = 600
t0 = int(pd.Timestamp("2024-01-01T00:00:00Z").timestamp())
c = 1.0 + 0.0001 * np.arange(n)
m1 = pd.DataFrame({"t": t0 + np.arange(n) * 60,
                   "ct": t0 + np.arange(n) * 60 + 60,
                   "o": c, "h": c, "l": c, "c": c,
                   "tv": np.ones(n), "sp": np.ones(n)})
dec = core.decision_grid(m1, "h1")
lab = core.elapsed_time_outcomes(m1, dec, 120)
# T = D + 120min; last closed bar close time <= T is exactly T-60+... check
k = 1
D = lab["dec_time"].iat[k]
T = D + 120 * 60
oi = int(lab["out_idx"].iat[k])
check("elapsed rule last-closed", m1["ct"].iat[oi] <= T
      and m1["ct"].iat[oi + 1] > T)

# 7. partitions (amended boundaries)
b = core.sig_partition_boundaries()
pa = core.assign_partition(np.array([b["devEnd"], b["devEnd"] + 1,
                                     b["valEnd"], b["valEnd"] + 1,
                                     b["testEnd"], b["testEnd"] + 1,
                                     b["freshEnd"], b["freshEnd"] + 1]), b)
check("partition map", list(pa) == ["dev", "val", "val", "test", "test",
                                    "fresh", "fresh", "beyond"])
# 8. Pepperstone cost constants (HX parity)
cost = core.pepperstone_cost_pips("USDJPY", 157.0, 0)
check("usdjpy commission-pips at 157", abs(cost["commissionPips"] - 1.099)
      < 0.01)
check("usdjpy RT cost", abs(cost["roundTripPips"] - (0.3 + 1.099 + 0.2))
      < 0.01)
c2 = core.pepperstone_cost_pips("EURUSD", 1.08, 0)
check("eurusd commission-pips fixed $10/pip", abs(c2["commissionPips"] - 0.7)
      < 0.01)

# 9. overnights crossed (22:00 UTC line)
t0 = int(pd.Timestamp("2024-01-01T20:00:00Z").timestamp())
check("overnights 2 (Mon 22:00 + Tue 22:00 in 27h)",
      core._overnights_crossed(t0, t0 + 27 * 3600) == 2)
check("overnights 0 (intraday)", core._overnights_crossed(t0, t0 + 3600) == 0)

# 10. AUC/Spearman basics
rng = np.random.default_rng(2)
xc = np.full(500, 0.5)
check("auc constant = 0.5", abs(core.auc_score((rng.random(500) > 0.5) * 1,
                                               xc) - 0.5) < 1e-9)
check("spearman monotone = 1", abs(core.spearman_score(
    np.arange(100, dtype=float), np.arange(100, dtype=float)) - 1.0) < 1e-9)

# 11. pip-size truth table (regression: USDCAD/USDCHF were wrongly 0.01,
#     inflating their round-trip cost ~100x — the TM-campaign cost bug)
EXPECTED_PIPS = {"EURUSD": 0.0001, "GBPUSD": 0.0001, "AUDUSD": 0.0001,
                 "USDJPY": 0.01, "USDCAD": 0.0001, "USDCHF": 0.0001}
for p, v in EXPECTED_PIPS.items():
    check(f"pip size {p} == {v}", core.SIG_PIP_SIZE[p] == v)
# USDCAD/USDCHF commission must be ~$7 / $10-per-pip = 0.7 pips (not 0.007)
for p, px in (("USDCAD", 1.37), ("USDCHF", 0.88)):
    cst = core.pepperstone_cost_pips(p, px, 0)
    check(f"{p} commission-pips ~0.7 (5-decimal major)",
          0.5 < cst["commissionPips"] < 1.0)
    check(f"{p} RT cost 0.8..1.6 pips (not ~0.4 fake pips)",
          0.8 < cst["roundTripPips"] < 1.6)

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all SIG core tests passed")
