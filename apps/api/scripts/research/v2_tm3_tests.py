#!/usr/bin/env python3
"""
V2 TM3 engine tests — truth tables on synthetic M1 paths + the
PARITY proof against the frozen engine (CI: python3 v2_tm3_tests.py;
numpy + pandas only — parity uses the frozen engine's policy_params).

Covers the SIG-TM3 pre-registration mechanics: APR lock ladder, ELD
early cut, DET duration terciles, the regime map, and the H2
winner-preservation guard. Test paths keep trigger quantities ≥ 0.05
ATR away from exact thresholds so binary float fuzz cannot flip a
comparison.
"""

import datetime as dt
import sys

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_tm_engine as tm
import v2_tm3_engine as tm3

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
PIP = 0.0001


def cost_fn(e, et, xt):
    return {"pip": PIP, "roundTripPips": 1.0, "financingPips": 0.0}


# ---- 1. PARITY: Q0/Q1 must reproduce the frozen engine bit-exactly
rng = np.random.default_rng(20261129)
parity_ok = True
fields = ("entry_time", "exit_time", "reason", "bars_held",
          "gross_atr", "net_atr", "net_pips", "cost_pips",
          "mfe_exit_atr", "stop_atr", "hold_s", "exit_price")
for trial in range(60):
    n = int(rng.integers(20, 120))
    walk = 1.0 + np.cumsum(rng.normal(0, 0.0004, n))
    o = walk + rng.normal(0, 0.0001, n)
    c = walk + rng.normal(0, 0.0001, n)
    h = np.maximum(o, c) + np.abs(rng.normal(0, 0.0002, n))
    l = np.minimum(o, c) - np.abs(rng.normal(0, 0.0002, n))
    m1 = mk_m1(o, h, l, c)
    long = bool(trial % 2 == 0)
    mae = float(rng.uniform(0.5, 2.0))
    mfe = float(rng.uniform(0.5, 2.5))
    dur = float(rng.uniform(1800, 14400))
    for arm, pol in (("Q0", "P0"), ("Q1", "P4")):
        p_new = tm3.arm_params(arm, 0.0012, mfe, mae, dur, 1.0, 1.0,
                               PIP, ATR, ATR)
        p_old = tm.policy_params(pol, 0.0012, mfe, mae, dur, 1.0, 1.0,
                                 PIP)
        t_new = tm3.simulate_trade_tm3(m1, 1, n - 1, long, ATR, p_new,
                                       cost_fn, 60)
        t_old = tm.simulate_trade(m1, 1, n - 1, long, ATR, p_old,
                                  cost_fn, 60)
        if t_new is None or t_old is None:
            if (t_new is None) != (t_old is None):
                parity_ok = False
            continue
        for f in fields:
            if t_new[f] != t_old[f]:
                parity_ok = False
                print(f"  parity break trial={trial} {arm} {f}: "
                      f"{t_new[f]} vs {t_old[f]}")
check("Q0/Q1 bit-exact parity with the frozen engine (60 random paths)",
      parity_ok)

# ---- 2. APR lock ladder
# mfe=1.25 -> tp_d = 1.0 ATR; mae=2.0 -> sl_d = 2.0 ATR (wide stop:
# the trail sits 1.0 ATR behind the peak, so the LOCK floors bind
# first — the regime where APR adds protection beyond trailing).
# tier1 floor = 1 pip = 0.1 ATR; tier2 floor = 0.5 ATR.
p = tm3.arm_params("Q2", 0.0012, 1.25, 2.0, 1e9, 1.0, 1.0, PIP, ATR,
                   ATR)

# tier1 only: fav peaks 0.70 ATR (>= 0.60, < 0.85), then closes at
# +0.05 ATR (< 0.10 floor) -> lock.
o = np.full(8, 1.0)
h = np.array([1.0, 1.0007, 1.0007, 1.0007, 1.0007, 1.0007, 1.0007,
              1.0007])
l = np.full(8, 0.9998)
c = np.array([1.0, 1.0003, 1.0007, 1.0007, 1.00005, 1.00005, 1.00005,
              1.00005])
m1 = mk_m1(o, h, l, c)
tr = tm3.simulate_trade_tm3(m1, 1, 7, True, ATR, p, cost_fn, 60)
check("APR tier1 arms at 0.6 x TP and locks before the wide trail",
      tr["reason"] == "lock")
check("APR lock books at the observed trigger close (gap-safe)",
      abs(tr["gross_atr"] - 0.05) < 1e-6)
check("APR lock exit price equals the trigger close",
      abs(tr["exit_price"] - float(c[tr["bars_held"]])) < 1e-12)

# tier2: fav peaks 0.90 ATR (>= 0.85 -> floor 0.5 ATR), closes at
# +0.40 ATR -> lock at 0.4 (proves the 0.5 floor, not the 0.1 one)
h2 = np.array([1.0, 1.0009, 1.0009, 1.0009, 1.0009, 1.0009, 1.0009,
               1.0009])
c2 = np.array([1.0, 1.0005, 1.0009, 1.0009, 1.0004, 1.0004, 1.0004,
               1.0004])
m1 = mk_m1(np.full(8, 1.0), h2, np.full(8, 0.9998), c2)
tr = tm3.simulate_trade_tm3(m1, 1, 7, True, ATR, p, cost_fn, 60)
check("APR tier2 arms at 0.85 x TP (floor 0.5 x TP)",
      tr["reason"] == "lock" and abs(tr["gross_atr"] - 0.4) < 1e-6)

# no lock when fav never reaches 0.6 x TP (peak 0.45)
h3 = np.array([1.0, 1.00045, 1.00045, 1.00045, 1.00045, 1.00045,
               1.00045, 1.00045])
c3 = np.array([1.0, 1.0003, 1.00045, 1.0003, 1.0002, 1.0001, 1.00005,
               1.0])
m1 = mk_m1(np.full(8, 1.0), h3, np.full(8, 0.9998), c3)
tr = tm3.simulate_trade_tm3(m1, 1, 7, True, ATR, p, cost_fn, 60)
check("APR inert when favourable < 0.6 x TP (no lock exit)",
      tr["reason"] != "lock")

# same-bar SL beats lock (conservative priority): fav peaks 0.7 then a
# bar crashes through BOTH the 0.1 floor and the 2.0 ATR stop
h4 = np.array([1.0, 1.0007, 1.0007, 1.0007, 1.0007, 1.0007, 1.0007,
               1.0007])
l4 = np.array([1.0, 0.9998, 0.9998, 0.9998, 0.9975, 0.9975, 0.9975,
               0.9975])
c4 = np.array([1.0, 1.0003, 1.0007, 1.0007, 0.9976, 0.9975, 0.9975,
               0.9975])
m1 = mk_m1(np.full(8, 1.0), h4, l4, c4)
tr = tm3.simulate_trade_tm3(m1, 1, 7, True, ATR, p, cost_fn, 60)
check("same-bar SL outranks the lock (conservative priority)",
      tr["reason"] == "sl")

# ---- 3. ELD early cut
# sl_d = 1.0 ATR, tp_d = 1.0 ATR, dur_pred = 1800 s -> elapsed >= 540.
# adv reaches 0.63 ATR (>= 0.5, < 1.0), fav stays 0.10 ATR (< 0.15).
o = np.full(12, 1.0)
h5 = np.full(12, 1.0001)
l5 = np.array([1.0, 0.9999, 0.99937, 0.99937, 0.99937, 0.99937,
               0.99937, 0.99937, 0.99937, 0.99937, 0.99937, 0.99937])
c5 = np.array([1.0, 0.9999, 0.9995, 0.99937, 0.99937, 0.99937,
               0.99937, 0.99937, 0.99937, 0.99937, 0.99937, 0.99937])
m1 = mk_m1(o, h5, l5, c5)
p = tm3.arm_params("Q3", 0.0012, 1.25, 1.0, 1800.0, 1.0, 1.0, PIP,
                   ATR, ATR)
tr = tm3.simulate_trade_tm3(m1, 1, 11, True, ATR, p, cost_fn, 60)
check("ELD cuts the persistent half-stop loser after 30% of E[dur]",
      tr["reason"] == "early_cut")
check("ELD fires no earlier than 0.30 x E[dur] after the decision",
      tr["exit_time"] - 60 >= 540)
check("ELD books at the observed close (gross = -0.63 ATR)",
      abs(tr["gross_atr"] + 0.63) < 1e-6)

# ELD inert when favourable progress is made (fav = 0.30 >= 0.15 tp_d)
h6 = np.array([1.0, 1.0003, 1.0003, 1.0003, 1.0003, 1.0003, 1.0003,
               1.0003, 1.0003, 1.0003, 1.0003, 1.0003])
m1 = mk_m1(np.full(12, 1.0), h6, l5, c5)
tr = tm3.simulate_trade_tm3(m1, 1, 11, True, ATR, p, cost_fn, 60)
check("ELD inert once favourable >= 0.15 x TP",
      tr["reason"] != "early_cut")

# ELD never fires on the entry bar (k >= 1) even when k=0 is
# eligible: dur=200 -> threshold 60 s == the entry bar's elapsed, so a
# buggy engine would cut at k=0 (bars_held=1); the correct one cuts at
# k=1 (bars_held=2).
o7 = np.full(4, 1.0)
l7 = np.array([1.0, 0.99937, 0.99937, 0.99937])
c7 = np.array([1.0, 0.99937, 0.99937, 0.99937])
m1 = mk_m1(o7, np.full(4, 1.0001), l7, c7)
p = tm3.arm_params("Q3", 0.0012, 1.25, 1.0, 200.0, 1.0, 1.0, PIP, ATR,
                   ATR)
tr = tm3.simulate_trade_tm3(m1, 1, 3, True, ATR, p, cost_fn, 60)
check("ELD skips the entry bar even when eligible",
      tr["reason"] == "early_cut" and tr["bars_held"] == 2)

# ---- 4. DET duration terciles
check("DET mult LOW tercile = 1.0", tm3.det_mult(0.0010) == 1.0)
check("DET mult MID tercile = 1.25", tm3.det_mult(0.0014) == 1.25)
check("DET mult HIGH tercile = 1.5", tm3.det_mult(0.0017) == 1.5)
pL = tm3.arm_params("Q4", 0.0010, 1.25, 1.0, 7200.0, 1.0, 1.0, PIP,
                    ATR, ATR)
pH = tm3.arm_params("Q4", 0.0017, 1.25, 1.0, 7200.0, 1.0, 1.0, PIP,
                    ATR, ATR)
check("DET LOW holds 1.0 x dur", pL["max_hold_s"] == 7200.0)
check("DET HIGH holds 1.5 x dur", pH["max_hold_s"] == 10800.0)
check("DET capped at H", tm3.arm_params(
    "Q4", 0.0017, 1.25, 1.0, 72000.0, 1.0, 1.0, PIP, ATR, ATR)
    ["max_hold_s"] == 240 * 60)

# ---- 5. regime map
low = tm3.arm_params("Q5", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0, PIP,
                     ATR, 0.0010)
mid = tm3.arm_params("Q5", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0, PIP,
                     ATR, 0.0015)
high = tm3.arm_params("Q5", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0, PIP,
                      ATR, 0.0030)
check("REGIME LOW = Q1 + ELD + tight trail",
      low["early_cut"] and not low["lock"]
      and low["trail_dist_frac"] == tm3.TRAIL_DIST_LOW)
check("REGIME MID = Q1 exactly",
      not mid["early_cut"] and not mid["lock"]
      and mid["trail_dist_frac"] == tm.TRAIL_DIST_FRAC)
check("REGIME HIGH = Q1 + APR + wide trail + 1.5x dur",
      high["lock"] and not high["early_cut"]
      and high["trail_dist_frac"] == tm3.TRAIL_DIST_HIGH
      and high["max_hold_s"] == 10800.0)
check("vol_regime quartile boundaries",
      tm3.vol_regime(0.0010) == "LOW" and tm3.vol_regime(0.0015) == "MID"
      and tm3.vol_regime(0.0030) == "HIGH")
check("NaN atr24h classifies MID (no-crash default)",
      tm3.vol_regime(float("nan")) == "MID")


def ts(h):
    return dt.datetime(2026, 6, 1, h, tzinfo=dt.timezone.utc).timestamp()


check("session buckets", tm3.session_of(ts(3)) == "asia"
      and tm3.session_of(ts(9)) == "london"
      and tm3.session_of(ts(15)) == "ny"
      and tm3.session_of(ts(22)) == "late")

# ---- 6. winner guard logic (H2)
# 10 winners of 0.05 R; Qk keeps 9 flat (0.05) and flips ONE to
# -0.01: mean drop 0.006 <= 0.015, flip frac 0.10 <= 0.10 -> PASS.
q1_trades = [{"pair": "A", "dec_time": i, "net_R": 0.05}
             for i in range(10)] + [{"pair": "A", "dec_time": 99,
                                     "net_R": -0.5}]
qk_trades = [{"pair": "A", "dec_time": i, "net_R": 0.05}
             for i in range(9)] \
    + [{"pair": "A", "dec_time": 9, "net_R": -0.01},
       {"pair": "A", "dec_time": 99, "net_R": -0.2}]
import v2_tm3_run as tm3r
g = tm3r.winner_guard(qk_trades, q1_trades)
check("winner guard: tolerated drop + 10% flips passes",
      g["pass"] is True and g["n_S"] == 10
      and abs(g["mean_drop_R"] - 0.006) < 1e-9)
# 2 of 10 flips -> flip frac 0.2 > 0.10 -> FAIL (flip-driven)
qk_flip = [{"pair": "A", "dec_time": i, "net_R": 0.05}
           for i in range(8)] \
    + [{"pair": "A", "dec_time": 8, "net_R": -0.01},
       {"pair": "A", "dec_time": 9, "net_R": -0.01}]
gf = tm3r.winner_guard(qk_flip, q1_trades)
check("winner guard: 20% winner flips fail", gf["pass"] is False)
# no flips but mean drop 0.1 > 0.015 -> FAIL (drop-driven)
q1_big = [{"pair": "A", "dec_time": i, "net_R": 0.5}
          for i in range(10)]
qk_big = [{"pair": "A", "dec_time": i, "net_R": 0.4}
          for i in range(10)]
g2 = tm3r.winner_guard(qk_big, q1_big)
check("winner guard: large drop fails", g2["pass"] is False)

# ---- 7. arm_params Q0/Q1 equal the frozen policy_params
p_new0 = tm3.arm_params("Q0", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0,
                        PIP, ATR, ATR)
p_old0 = tm.policy_params("P0", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0,
                          PIP)
p_new1 = tm3.arm_params("Q1", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0,
                        PIP, ATR, ATR)
p_old1 = tm.policy_params("P4", 0.0012, 1.25, 1.0, 7200.0, 1.0, 1.0,
                          PIP)
check("Q0 params == frozen P0 params",
      all(p_new0[k] == p_old0[k] for k in
          ("sl_atr", "tp_atr", "max_hold_s", "trailing", "take")))
check("Q1 params == frozen P4 params",
      all(p_new1[k] == p_old1[k] for k in
          ("sl_atr", "tp_atr", "max_hold_s", "trailing", "take")))

print()
if failures:
    print(f"{len(failures)} TM3 check(s) FAILED: {failures}")
    sys.exit(1)
print("all TM3 engine checks passed")
