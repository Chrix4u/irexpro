#!/usr/bin/env python3
"""
V2 TM-D1 cost-dominance floor tests — the P6 construction on synthetic
regimes (CI: python3 v2_tmd1_tests.py; numpy + pandas only).
"""

import sys

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm
import v2_tmd1_run as d1

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


PIP = 0.0001

# 1. floor mechanics: rt cost in ATR units, floor = 3x, both sides floored
params, floor = d1.floored_params(mag=0.004, mfe=1.1, mae=0.7,
                                  dur_s=3600.0, rt_pips=1.2,
                                  entry_price=1.08, pip=PIP, atr=0.0010)
rt_atr = 1.2 * PIP / 0.0010
check("floor is 3x round-trip cost in ATR units",
      abs(floor - 3.0 * rt_atr) < 1e-12)
check("floor inert in normal regime -> P6 degenerates to P4",
      abs(params["sl_atr"] - 0.7) < 1e-12
      and abs(params["tp_atr"] - 0.8 * 1.1) < 1e-12)
p4 = tm.policy_params("P4", 0.004, 1.1, 0.7, 3600.0, 1.2, 1.08, PIP)
check("inert-floor P6 == P4 params exactly",
      abs(params["sl_atr"] - p4["sl_atr"]) < 1e-12
      and abs(params["tp_atr"] - p4["tp_atr"]) < 1e-12
      and abs(params["max_hold_s"] - p4["max_hold_s"]) < 1e-12
      and params["trailing"] == p4["trailing"])

# 2. dead session: ATR 2 pips, cost 1.2 pips -> floor 1.8 ATR binds over
#    the 0.7-ATR predicted stop
params_dead, floor_dead = d1.floored_params(
    mag=0.0002, mfe=0.4, mae=0.3, dur_s=3600.0, rt_pips=1.2,
    entry_price=1.08, pip=PIP, atr=0.0002)
check("floor binds in the cost-dominated regime",
      floor_dead > 0.3 and params_dead["sl_atr"] == floor_dead)
check("TP floored symmetrically", params_dead["tp_atr"] >= floor_dead)
check("floored stop guarantees cost <= 1/3 of risk",
      (1.2 * PIP) / (params_dead["sl_atr"] * 0.0002) <= 1.0 / 3.0 + 1e-9)

# 3. net-R bound: a full stop-out on a binding floor loses at most 4/3 R
#    (1 R stop + <= 1/3 R cost) — no more -2..-9 R catastrophes
n = 400
m1 = pd.DataFrame({
    "t": np.arange(n) * 60, "ct": np.arange(1, n + 1) * 60,
    "o": np.full(n, 1.0), "h": np.full(n, 1.0), "l": np.full(n, 1.0),
    "c": np.full(n, 1.0), "tv": np.ones(n), "sp": np.ones(n)})
# falling path: guaranteed stop-out (steep enough to beat the 75-bar
# duration-exit limit of this synthetic setup)
m1["h"] = 1.0
m1["l"] = 1.0 - 0.0010 * np.minimum(np.arange(n), 60) / 60.0
m1["c"] = m1["l"]
m1["o"] = np.r_[1.0, m1["l"][:-1]]


def cost_fn(e, et, xt):
    return {"pip": PIP, "roundTripPips": 1.2, "financingPips": 0.0}


tr = tm.simulate_trade(m1, 1, n - 1, True, 0.0002, params_dead, cost_fn, 60)
check("dead-session stop-out is an SL exit", tr["reason"] == "sl")
net_R = tr["net_atr"] / tr["stop_atr"]
check("floored stop-out bounded at -4/3 R", -4.0 / 3.0 - 1e-6 <= net_R
      <= -1.0 + 1e-6)

# 4. same path under unfloored P4 in the dead regime: cost-dominated loss
p4_dead = tm.policy_params("P4", 0.0002, 0.4, 0.3, 3600.0, 1.2, 1.08, PIP)
tr4 = tm.simulate_trade(m1, 1, n - 1, True, 0.0002, p4_dead, cost_fn, 60)
net_R4 = tr4["net_atr"] / tr4["stop_atr"]
check("unfloored P4 dead-regime loss is cost-dominated (< -4/3 R)",
      net_R4 < -4.0 / 3.0)

# 5. floor-bind bookkeeping in simulate_all (synthetic rows)
rows = [{
    "pair": "EURUSD", "dec_time": 3600, "i0": 1, "i1": n - 1,
    "dir_long": True, "atr": 0.0002, "entry_price": 1.0, "entry_t": 120,
    "mag": 0.0002, "mfe": 0.4, "mae": 0.3, "dur_s": 3600.0,
    "cost_fn": cost_fn,
}, {
    "pair": "EURUSD", "dec_time": 7200, "i0": 1, "i1": n - 1,
    "dir_long": True, "atr": 0.0010, "entry_price": 1.0, "entry_t": 120,
    "mag": 0.004, "mfe": 1.1, "mae": 0.7, "dur_s": 3600.0,
    "cost_fn": cost_fn,
}]
sim = d1.simulate_all(rows, {"EURUSD": m1})
check("floor binds on exactly the dead-regime row",
      sim["P6"]["floor_bind"] == 1 and sim["P6"]["n_rows"] == 2)
check("P6 takes every row (no entry filter)",
      len(sim["P6"]["trades"]) == 2)
check("P5 skips the dead-regime row",
      len(sim["P5"]["trades"]) == 1)
check("all simulated trades carry net_R and atr_pips",
      all(np.isfinite(t["net_R"]) and t["atr_pips"] > 0
          for t in sim["P6"]["trades"]))

# 6. stats_block shape + floor-bind fraction from per-trade flags
blk = d1.stats_block(sim["P6"]["trades"])
check("stats_block has the pre-registered keys",
      {"n", "mean_net_R", "mean_net_atr", "mbb_net_R", "win_rate",
       "avg_loss_R", "profit_factor_per_trade", "retention",
       "mean_cost_pips", "reasons", "portfolio", "median_cost_over_risk",
       "floor_bind_frac"} <= set(blk))
check("floor_bind_frac counts binding trades", blk["floor_bind_frac"] == 0.5)

# 7. checkpoint round-trip: trades survive the npz serialization exactly
cols = d1.trades_to_npz(sim["P6"]["trades"])
import numpy as _np
rt = d1.npz_to_trades(cols, "EURUSD")
check("npz round-trip preserves trade fields",
      len(rt) == 2 and all(
          a["reason"] == b["reason"]
          and abs(a["net_R"] - b["net_R"]) < 1e-12
          and abs(a["net_atr"] - b["net_atr"]) < 1e-12
          and a["dec_time"] == b["dec_time"]
          and a["floor_binds"] == b["floor_binds"]
          for a, b in zip(sim["P6"]["trades"], rt)))

# 8. Amendment #1 bar location: exact decision bar, i0 = jd+1, gap rule
ct = np.arange(1, 601) * 60            # 600 minute bars
i0, i1, why = d1.locate_bars(ct, 3600, 240 * 60)
check("locate_bars finds entry after the decision bar",
      i0 == 60 and why is None)        # bar closing at 3600 is index 59
check("locate_bars horizon ends at last bar <= t+240m",
      i1 == int(np.searchsorted(ct, 3600 + 14400, "right")) - 1)
_, _, why_nb = d1.locate_bars(ct, 3601, 240 * 60)
check("off-grid decision time excluded (no_decision_bar)",
      why_nb == "no_decision_bar")
# 8b. gap-rule scope honesty: a >100h hole inside a 4h horizon manifests
# as horizon truncation (never misaligned bars); the rule fires only for
# horizons long enough to span the hole (kept as a general invariant).
ct_gap = ct.copy()
ct_gap[100:] += 30 * 24 * 3600         # month-sized hole after bar 100
i0g, i1g, why_g = d1.locate_bars(ct_gap, 3600, 240 * 60)
check("4h horizon over a month hole truncates (no misalignment)",
      why_g is None and i1g == 99 and i0g == 60)
_, _, why_long = d1.locate_bars(ct_gap, 3600, 31 * 24 * 3600)
check("long horizon over a month hole is excluded (coverage_gap)",
      why_long == "coverage_gap")
ct_wk = ct.copy()
ct_wk[100:] += 48 * 3600               # weekend-sized gap
i0w, i1w, why_wk = d1.locate_bars(ct_wk, 3600, 240 * 60)
check("weekend-sized gap passes", why_wk is None)

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all TM-D1 floor tests passed")
