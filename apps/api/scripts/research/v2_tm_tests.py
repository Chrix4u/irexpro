#!/usr/bin/env python3
"""
V2 TM engine tests — simulator truth tables on synthetic M1 paths
(CI: python3 v2_tm_tests.py; dependency-light: numpy + pandas only).
"""

import sys

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_tm_engine as tm

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def mk_m1(o, h=None, l=None, c=None):
    n = len(o)
    h = h if h is not None else o
    l = l if l is not None else o
    c = c if c is not None else o
    return pd.DataFrame({"t": np.arange(n) * 60,
                         "ct": np.arange(n) * 60 + 60,
                         "o": o, "h": h, "l": l, "c": c,
                         "tv": np.ones(n), "sp": np.ones(n)})


ATR = 0.0010


def cost_fn(e, et, xt):
    return {"pip": 0.0001, "roundTripPips": 1.0, "financingPips": 0.0}


# 1. P0 rising path -> TP at +1 ATR
prices = np.linspace(1.0, 1.0012, 12)
m1 = mk_m1(prices, prices + 0.0002, prices - 0.0002, prices)
p0 = tm.policy_params("P0", 0, 0, 0, 1e9, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1, 1, 11, True, ATR, p0, cost_fn, 60)
check("P0 rising exits TP", tr["reason"] == "tp")
check("P0 TP gross ~ +1 ATR", abs(tr["gross_atr"] - 1.0) < 1e-9)

# 2. P0 falling path -> SL at -1 ATR
m1d = mk_m1(prices, prices + 0.0002, prices - 0.0002, prices)
m1d[["o", "h", "l", "c"]] = m1d[["o", "h", "l", "c"]].iloc[::-1].values
tr = tm.simulate_trade(m1d, 1, 11, True, ATR, p0, cost_fn, 60)
check("P0 falling exits SL", tr["reason"] == "sl")
check("P0 SL gross ~ -1 ATR", abs(tr["gross_atr"] + 1.0) < 1e-9)

# 3. same-bar SL+TP -> conservative SL
both = np.array([1.0] + [1.0016] * 3 + [1.0] * 8)  # +0.0003 high, -0.0003 low
m1b = mk_m1(both, both + 0.0007, both - 0.0007, both)
tr = tm.simulate_trade(m1b, 1, 11, True, ATR, p0, cost_fn, 60)
check("same-bar SL+TP -> SL (conservative)", tr["reason"] == "sl")

# 4. P3 trailing: spike then fade -> trail exit with positive gross
spike = np.array([1.0, 1.0005, 1.0012, 1.0010, 1.0006, 1.0002, 0.9998]
                 + [1.0] * 5)
m1s = mk_m1(spike, spike + 0.0001, spike - 0.0001, spike)
p3 = tm.policy_params("P3", 0.0, 1.2, 0.4, 1e9, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1s, 1, 11, True, ATR, p3, cost_fn, 60)
check("P3 spike-fade exits trail", tr["reason"] == "trail")
check("P3 trail gross positive (0.55 ATR)", abs(tr["gross_atr"] - 0.55)
      < 1e-6)

# 5. P2 duration time-exit on a flat path (no barrier touches); the
# duration label convention runs from the DECISION time, so a 120 s
# hold limit with entry one bar after the decision yields ~60 s held
flat = np.full(12, 1.0)
m1f = mk_m1(flat, flat + 0.0002, flat - 0.0002, flat)
p2 = tm.policy_params("P2", 0, 1.0, 1.0, 120 / 1.25, 1.0, 1.0, 0.0001)
tr = tm.simulate_trade(m1f, 1, 11, True, ATR, p2, cost_fn, 60)
check("P2 flat path time exit", tr["reason"] == "time")
check("P2 exit at dec_time + 120 s (hold ~60 s)", 50 <= tr["hold_s"] <= 70)

# 6. P5 cost filter: predicted magnitude below 3x RT cost -> skipped
p5_take = tm.policy_params("P5", 0.0050, 1.0, 1.0, 1e5, 1.0, 1.0, 0.0001)
p5_skip = tm.policy_params("P5", 0.0001, 1.0, 1.0, 1e5, 1.0, 1.0, 0.0001)
check("P5 takes plausibly-profitable magnitude", p5_take["take"] is True)
check("P5 skips cost-dominated dead zone", p5_skip["take"] is False)

# 7. short-side symmetry: falling path short -> TP
tr = tm.simulate_trade(m1d, 1, 11, False, ATR, p0, cost_fn, 60)
check("P0 short falling exits TP", tr["reason"] == "tp")
check("P0 short TP gross ~ +1 ATR", abs(tr["gross_atr"] - 1.0) < 1e-9)

# 8. portfolio accounting: one win one loss at 1% risk -> equity 1.0*1.01*0.99
trades = [
    {"pair": "X", "entry_time": 0, "exit_time": 10,
     "net_atr": 1.0, "stop_atr": 1.0},
    {"pair": "X", "entry_time": 20, "exit_time": 30,
     "net_atr": -1.0, "stop_atr": 1.0},
]
port = tm.portfolio(trades)
check("portfolio equity ~1.0", abs(port["final_equity"] - 1.0 * 1.01 * 0.99)
      < 1e-12)
check("portfolio profit factor 1.0", abs(port["profit_factor"] - 1.0)
      < 1e-12)

# 9. concurrency cap: overlapping trade skipped
trades.append({"pair": "X", "entry_time": 5, "exit_time": 8,
               "net_atr": 5.0, "stop_atr": 1.0})
port2 = tm.portfolio(trades)
check("overlap skipped (taken=2)", port2["taken"] == 2)

# 10. financing: crossing 22:00 UTC adds financing pips
import v2_sig_core as core
cst = core.pepperstone_cost_pips("EURUSD", 1.08, entry_time=1700000000,
                                 exit_time=1700090000)
check("financing applied across 22:00 line", cst["financingPips"] > 0)

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM engine tests passed")
