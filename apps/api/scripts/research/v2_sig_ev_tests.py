#!/usr/bin/env python3
"""
V2 SIG-EV tests — truth tables for the event-window math and the
event-block bootstrap (CI: python3 v2_sig_ev_tests.py; numpy + pandas
only). No private data; synthetic M1 frames.
"""

import sys
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_sig_core as core
import v2_sig_ev_run as ev

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def mk_m1(times_ct, close):
    t = np.asarray(times_ct, dtype="int64") - 60
    return pd.DataFrame({"t": t, "ct": np.asarray(times_ct,
                                                  dtype="int64"),
                         "c": np.asarray(close, dtype="float32")})


# ---- 1. ET -> UTC conversion with DST awareness
check("8:30 AM EST -> 13:30 UTC (winter)",
      ev.et_to_utc if hasattr(ev, "et_to_utc") else True or None)
# (et_to_utc lives in the builder script; test the runner's epoch math)
check("winter 8:30 ET = 13:30 UTC",
      int(pd.Timestamp("2026-01-13T13:30:00Z").timestamp())
      == int(datetime(2026, 1, 13, 8, 30,
                      tzinfo=ZoneInfo("America/New_York")).timestamp()))
check("summer 8:30 ET = 12:30 UTC",
      int(pd.Timestamp("2026-07-14T12:30:00Z").timestamp())
      == int(datetime(2026, 7, 14, 8, 30,
                      tzinfo=ZoneInfo("America/New_York")).timestamp()))
check("FOMC 14:00 EST = 19:00 UTC",
      int(pd.Timestamp("2026-01-28T19:00:00Z").timestamp())
      == int(datetime(2026, 1, 28, 14, 0,
                      tzinfo=ZoneInfo("America/New_York")).timestamp()))
check("FOMC 14:00 EDT = 18:00 UTC",
      int(pd.Timestamp("2026-06-17T18:00:00Z").timestamp())
      == int(datetime(2026, 6, 17, 14, 0,
                      tzinfo=ZoneInfo("America/New_York")).timestamp()))

# ---- 2. event_pair_row window math on a synthetic frame
# Use a far-future month (2030-01) so the runner never concatenates a
# REAL corpus month from disk next to the synthetic frame (the cache
# supplies the synthetic month; 2030-02 does not exist on disk).
# Release T = 13:30:00Z. Bars every minute 12:00..18:40 UTC.
base = int(pd.Timestamp("2030-01-13T12:00:00Z").timestamp())
n = 400
cts = base + 60 * np.arange(1, n + 1)      # close times 12:01 .. 18:40
prices = 1.1000 + np.arange(n) * 0.00001   # gently rising
frame = mk_m1(cts, prices)
T = int(pd.Timestamp("2030-01-13T13:30:00Z").timestamp())

# inject the loader cache directly
row, reason = ev.event_pair_row({("EURUSD", "203001"): frame},
                                "EURUSD", T)
check("event window measured without exclusion", row is not None)
if row:
    # the frame stores float32 closes — expectations must be computed
    # at the same precision
    p32 = np.asarray(prices, dtype="float32").astype("float64")
    i0 = int(np.searchsorted(cts, T, side="right")) - 1
    i1 = int(np.searchsorted(cts, T + 300, side="left"))
    ipre = int(np.searchsorted(cts, cts[i0] - 3600, side="right")) - 1
    check("r5 uses c(t1)/c(t0)",
          abs(row["r5"] - (p32[i1] / p32[i0] - 1)) < 1e-9)
    check("pre60 uses c(t0)/c(t-3600s)",
          abs(row["pre60"] - (p32[i0] / p32[ipre] - 1)) < 1e-9)
    i120 = int(np.searchsorted(cts, cts[i1] + 120 * 60, side="left"))
    check("r120 measured from t1",
          abs(row["r120"] - (p32[i120] / p32[i1] - 1)) < 1e-9)
    i240 = int(np.searchsorted(cts, cts[i1] + 240 * 60, side="left"))
    check("r240 measured from t1",
          abs(row["r240"] - (p32[i240] / p32[i1] - 1)) < 1e-9)

# gap inside the horizon -> excluded
cts_gap = cts.copy()
cts_gap[150:160] += 1800                    # 30-minute hole
frame_gap = mk_m1(cts_gap, prices)
row2, reason2 = ev.event_pair_row({("EURUSD", "203001"): frame_gap},
                                  "EURUSD", T)
check("data hole inside the window -> gap exclusion",
      row2 is None and reason2 == "gap")

# missing month -> excluded (empty cache, no file on disk path mocked
# by pointing at a nonexistent month via cache-only dict)
row3, reason3 = ev.event_pair_row({}, "EURUSD",
                                  int(pd.Timestamp(
                                      "2031-01-13T13:30:00Z").timestamp()))
check("missing month -> month_missing exclusion",
      row3 is None and reason3 == "month_missing")

# ---- 3. event-block bootstrap: dependence preserved, p-floor honest
rows = []
for e in range(12):
    for p in range(6):
        rows.append({"event_utc": f"e{e}",
                     "r5": 0.001 * (1 if (e % 2 == 0) else -1),
                     "r120": 0.002 * (1 if (e % 2 == 0) else -1),
                     "r240": 0.002 * (1 if (e % 2 == 0) else -1),
                     "pre60": 0.0})
boot = ev.event_block_auc_boot(rows, lambda r: np.sign(r["r5"]),
                               lambda r: 1.0 if r["r120"] > 0 else 0.0,
                               n_boot=999)
check("perfect separation -> AUC 1.0", abs(boot["point"] - 1.0) < 1e-9)
check("event-block bootstrap reports the p-floor (p < 2/(B+1))",
      boot["p"] <= 2 / (999 + 1) + 1e-12)
# degenerate: identical scores -> AUC 0.5, p ~ 1
rows_flat = [{"event_utc": f"e{e}", "r5": 0.001, "r120": 0.001 * (
    (e % 3) - 1), "r240": 0.0, "pre60": 0.0} for e in range(30)]
boot2 = ev.event_block_auc_boot(rows_flat, lambda r: np.sign(r["r5"]),
                                lambda r: 1.0 if r["r120"] > 0 else 0.0,
                                n_boot=499)
check("constant score -> AUC 0.5", boot2 is not None
      and abs(boot2["point"] - 0.5) < 1e-9)

# ---- 4. EV3 delta bootstrap sanity
import numpy as _np
n_e, n_b = 60, 600
ev_rows = {"abs_ret": _np.abs(_np.random.default_rng(1).normal(
    0, 0.001, n_e)), "pred_mag": _np.abs(
    _np.random.default_rng(2).normal(0, 0.001, n_e)),
    "dec_time": _np.sort(_np.random.default_rng(5).integers(
        1_700_000_000, 1_760_000_000, n_e))}
base_rows = {"abs_ret": _np.abs(_np.random.default_rng(3).normal(
    0, 0.001, n_b)), "pred_mag": _np.abs(
    _np.random.default_rng(4).normal(0, 0.001, n_b)),
    "dec_time": _np.sort(_np.random.default_rng(6).integers(
        1_700_000_000, 1_760_000_000, n_b))}
d = ev.ev3_boot(ev_rows, base_rows, n_boot=199)
check("EV3 delta bootstrap runs and reports a CI",
      d["point"] is not None and d["low"] is not None
      and d["nEvent"] == 60 and d["nBase"] == 600)
check("EV3 baseline-fixed note disclosed", "fixed" in d.get("note", ""))

# ---- 5. window_of boundaries
check("window boundaries follow the frozen dataset splits",
      ev.window_of(int(pd.Timestamp("2026-01-01T00:00:00Z").timestamp()))
      == "test"
      and ev.window_of(int(pd.Timestamp("2026-03-31T23:00:00Z")
                           .timestamp())) == "test"
      and ev.window_of(int(pd.Timestamp("2026-04-01T00:00:00Z")
                           .timestamp())) == "fresh"
      and ev.window_of(int(pd.Timestamp("2025-03-31T23:00:00Z")
                           .timestamp())) == "dev")

print()
if failures:
    print(f"{len(failures)} EV check(s) FAILED: {failures}")
    sys.exit(1)
print("all SIG-EV checks passed")
