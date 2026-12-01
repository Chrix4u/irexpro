#!/usr/bin/env python3
"""Independently verify the clock transformation of the REVISED 202603
months (HistData server-side revision, Amendment #4 §7).

For each pair's <PAIR>_202603_M1.csv in the TM2 replay corpus:
  1. every bar timestamp is minute-aligned (seconds == 0) and unique;
  2. the daily rollover pause (NY 17:00 ET close) is located per trading
     day as the largest intraweek gap; its UTC hour must be 22 before the
     US DST change (2026-03-08) and 21 after it — an independent check that
     the label clock (EST-fixed source + importer repair) is aligned to
     true UTC across the DST boundary;
  3. the decision grid consists of exact :00 closes (bars opening at :59);
     quiet hours without a :59 bar simply yield no decision row.
Research-only. Writes data/m1-tm2-replay-20261130/clock-verification-202603.json.
"""
import json
from datetime import datetime, timezone
from pathlib import Path

import pandas as pd

CORPUS = Path("/home/z/my-project/data/m1-tm2-replay-20261130")
PAIRS = ("EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF")
DST_CHANGE = pd.Timestamp("2026-03-08T07:00:00Z")   # 2026-03-08 02:00 EST

out = {}
for pair in PAIRS:
    f = CORPUS / f"{pair}_202603_M1.csv"
    df = pd.read_csv(f, usecols=["timestamp"])
    ts = pd.to_datetime(df["timestamp"], utc=True, format="ISO8601")
    sec_aligned = bool(((ts.dt.second == 0) & (ts.dt.microsecond == 0)).all())
    unique = bool(ts.is_unique)
    epoch = ((ts - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta(seconds=1)).astype("int64").to_numpy()
    # decision grid: rows are bars opening at :59 (close exactly on the
    # hour); a quiet hour without a :59 bar simply yields no decision row
    opens = set(int(x) for x in epoch)
    hourly_decision_rows = sum(1 for e in opens if e % 3600 == 59 * 60)
    grid_ok = sec_aligned and unique and hourly_decision_rows > 0
    s = pd.Series(epoch)
    gaps = s.diff().to_numpy()[1:]
    times = epoch[1:]
    # daily rollover pause: the LARGEST sub-30-minute intraweek gap of each
    # UTC day (zero-tick minutes give 1-2 min gaps; the NY rollover pause
    # is 1-10 min and is the largest intraday pause). Its END hour must be
    # 22 UTC before the US DST change and 21 UTC after it.
    by_day = {}
    for g, t in zip(gaps, times):
        dt = datetime.fromtimestamp(int(t), tz=timezone.utc)
        if dt.weekday() in (5, 6) or (dt.weekday() == 4 and dt.hour >= 22):
            continue
        if not (60 < g < 1800):
            continue
        day = dt.strftime("%Y-%m-%d")
        if day not in by_day or g > by_day[day][1]:
            by_day[day] = (int(t), int(g), dt.hour)
    rollover = list(by_day.values())
    pre = [h for t, g, h in rollover if pd.Timestamp(t, unit="s", tz="UTC") < DST_CHANGE]
    post = [h for t, g, h in rollover if pd.Timestamp(t, unit="s", tz="UTC") >= DST_CHANGE]
    from collections import Counter
    pre_mode = Counter(pre).most_common(1)[0][0] if pre else None
    post_mode = Counter(post).most_common(1)[0][0] if post else None
    out[pair] = {
        "file": f.name, "bars": int(len(epoch)),
        "firstBar": datetime.fromtimestamp(int(epoch[0]), tz=timezone.utc).isoformat(),
        "lastBar": datetime.fromtimestamp(int(epoch[-1]), tz=timezone.utc).isoformat(),
        "minuteAligned": sec_aligned, "unique": unique,
        "hourlyDecisionRows": int(hourly_decision_rows),
        "decisionGridOnHourCloses": bool(grid_ok),
        "rolloverDaysFound": len(rollover),
        "rolloverHourBeforeDstChange": dict(Counter(pre)),
        "rolloverHourAfterDstChange": dict(Counter(post)),
        "rolloverModeBefore": pre_mode, "rolloverModeAfter": post_mode,
        "clockConsistent": bool(pre_mode == 22 and post_mode == 21),
    }
summary = {
    "artifact": "tm2-clock-verification-202603",
    "purpose": "independent verification of the clock transformation on the "
               "provider-revised 202603 months (Amendment #4 §7)",
    "rule": "daily NY rollover pause at 22 UTC before the 2026-03-08 US DST "
            "change and 21 UTC after it (mode over trading days); "
            "minute-aligned unique bars; decision rows are exact :00 closes",
    "dstChangeUtc": DST_CHANGE.isoformat(),
    "allConsistent": all(v["clockConsistent"] and v["minuteAligned"]
                         and v["unique"] and v["decisionGridOnHourCloses"]
                         for v in out.values()),
    "perPair": out,
    "disclosure": "consistency of the CURRENT files' clock is verified "
                  "directly; this does not and cannot prove identity with "
                  "the original (pre-revision) 202603 bytes, which are not "
                  "available. Original byte identity is NOT claimed.",
}
(CORPUS / "clock-verification-202603.json").write_text(json.dumps(summary, indent=1))
print(json.dumps({p: {k: v[k] for k in ("bars", "minuteAligned", "unique",
                                         "decisionGridOnHourCloses", "rolloverModeBefore",
                                         "rolloverModeAfter",
                                         "rolloverHourBeforeDstChange",
                                         "rolloverHourAfterDstChange", "clockConsistent")}
                  for p, v in out.items()}, indent=1))
print("allConsistent:", summary["allConsistent"])
