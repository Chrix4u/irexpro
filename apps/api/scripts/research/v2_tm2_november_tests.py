#!/usr/bin/env python3
"""Tests for the SIG-TM2 November 2026 acquisition + coverage pipeline
(review finding 6). CI-safe: synthetic CSV fixtures in temp dirs, a
dry-run fetch plan, and no network access.

CI: python3 v2_tm2_november_tests.py  (numpy + pandas only)
"""

import json
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_tm2_november_fetch as fetch
import v2_tm2_november_coverage as cov
import v2_tm2_run as tm2

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


# ── fetch schedule (dry-run logic) ────────────────────────────────────
# 2026-11-30 is a Monday; 2026-11-28 Saturday, 2026-11-29 Sunday.
start = datetime(2026, 11, 27, 0, 0, tzinfo=timezone.utc)   # Friday
end = datetime(2026, 11, 30, 5, 0, tzinfo=timezone.utc)     # Monday
plan = list(fetch.fetch_hours(start, end))
weekdays = {h.weekday() for h in plan}
check("plan skips Saturday entirely", 5 not in weekdays)
check("plan keeps post-21:00 Sunday hours and skips pre-21:00",
      all((h.weekday() != 6) or (h.hour >= 21) for h in plan)
      and any(h.weekday() == 6 and h.hour == 21 for h in plan))
check("plan keeps every Friday hour",
      sum(1 for h in plan if h.weekday() == 4 and h.hour == 0) == 1)
check("URL builder encodes zero-based Dukascopy month",
      fetch.hour_url("EURUSD", datetime(2026, 11, 5, 7,
                                        tzinfo=timezone.utc))
      == "https://datafeed.dukascopy.com/datafeed/EURUSD/2026/10/05/07h_ticks.bi5")
check("JPY point scale and digits",
      fetch.scale("USDJPY") == 1000.0 and fetch.digits("USDJPY") == 3
      and fetch.scale("USDCAD") == 100000.0
      and fetch.digits("USDCAD") == 5)
check("default window spans Nov 1 through Dec 1 05:59Z (exit horizon)",
      fetch.parse_utc(fetch.DEFAULT_START)
      == datetime(2026, 11, 1, tzinfo=timezone.utc)
      and fetch.parse_utc(fetch.DEFAULT_END)
      == datetime(2026, 12, 1, 5, 59, 59, tzinfo=timezone.utc))
check("all six SIG pairs are in the acquisition plan",
      set(fetch.PAIRS) == {"EURUSD", "GBPUSD", "USDJPY", "AUDUSD",
                           "USDCAD", "USDCHF"})

# bi5 minute-bar extraction (offline: craft a tiny LZMA-alone payload)
import lzma
import struct
import json

dt = datetime(2026, 11, 16, 10, 0, tzinfo=timezone.utc)  # Monday hour
# three ticks: 10:00:00.100 mid 1.05000, 10:00:30 mid 1.05010,
# 10:01:20 mid 1.05020 -> two M1 bars, zero-tick minutes omitted
ticks = [
    (100, int(1.05002 * 100000), int(1.04998 * 100000), 1.0, 1.0),
    (30_000, int(1.05012 * 100000), int(1.05008 * 100000), 1.0, 1.0),
    (80_000, int(1.05022 * 100000), int(1.05018 * 100000), 1.0, 1.0),
]
payload = b"".join(struct.pack(">IIIff", *t) for t in ticks)
raw = lzma.compress(payload, format=lzma.FORMAT_ALONE)
bars = fetch.minute_bars(dt, raw, 100000.0, 5)
check("bi5 mid-basis M1 bars extracted with tick-count volume",
      len(bars) == 2 and bars[0][0] == dt.isoformat()
      and bars[1][0] == (dt + timedelta(minutes=1)).isoformat()
      and bars[0][5] == 2 and bars[1][5] == 1
      and abs(bars[0][1] - 1.05000) < 1e-9
      and abs(bars[0][4] - 1.05010) < 1e-9)
check("bar timestamps are JSON-serializable ISO strings (resumable state)",
      isinstance(bars[0][0], str)
      and json.dumps({"bars": bars}) is not None)
check("empty/decompress-failure hours yield no bars",
      fetch.minute_bars(dt, None, 100000.0, 5) == []
      and fetch.minute_bars(dt, b"not-lzma", 100000.0, 5) == [])

# ── coverage validation on synthetic CSVs ────────────────────────────
tmp = Path(tempfile.mkdtemp(prefix="nov-coverage-"))


def write_m1(pair: str, start_dt: datetime, end_dt: datetime,
             drop_minutes=(), path=None):
    """Continuous 1-minute bars [start_dt, end_dt]; drop_minutes is a
    set of epoch bar-open seconds to omit (holes)."""
    rows = []
    t = start_dt
    while t <= end_dt:
        if int(t.timestamp()) not in drop_minutes:
            rows.append((t, 1.05, 1.051, 1.049, 1.0505))
        t += timedelta(minutes=1)
    out = path or (tmp / f"{pair}_20261101-20261201_M1.csv")
    with out.open("w") as fh:
        fh.write("timestamp,open,high,low,close,volume,tick_volume,"
                 "spread_points,price_digits,quote_volume\n")
        for ts, o, h, l, c in rows:
            fh.write(f"{ts:%Y-%m-%dT%H:%M:%S}+00:00,{o},{h},{l},{c},"
                     f"1.0,1.0,0,5,0.0\n")
    return out


FIRST = datetime(2026, 11, 10, 12, 0, tzinfo=timezone.utc)
LAST = datetime(2026, 11, 30, 23, 0, tzinfo=timezone.utc)
warmup_start = FIRST - timedelta(seconds=cov.WARMUP_S)
horizon_end = LAST + timedelta(
    seconds=tm2.HORIZON_S + cov.HORIZON_MARGIN_S)

# baseline: all pairs fully covered -> PASS
for pair in cov.PAIRS:
    write_m1(pair, warmup_start - timedelta(minutes=5),
             horizon_end + timedelta(minutes=5))
report = cov.coverage_report(tmp, int(FIRST.timestamp()),
                             int(LAST.timestamp()))
check("full coverage passes every check",
      report["pass"] and all(report["checks"].values()))
check("required window derives warm-up and horizon bounds",
      report["required_window"]["warmup_start"]
      == int(FIRST.timestamp()) - cov.WARMUP_S
      and report["required_window"]["horizon_end"]
      == int(LAST.timestamp()) + tm2.HORIZON_S
      + cov.HORIZON_MARGIN_S)
check("tick coverage disclosed as close-only (finding 5)",
      report["tick_coverage"]["tick_path_trades"] == 0)

# C1: a pair missing entirely -> fail with MISSING
(tmp / "USDCHF_20261101-20261201_M1.csv").unlink()
report_missing = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                     int(LAST.timestamp()))
check("missing pair fails C1 and the report",
      not report_missing["pass"]
      and not report_missing["checks"]["C1_span_warmup_through_horizon"]
      and report_missing["per_pair"]["USDCHF"]["status"] == "MISSING")
write_m1("USDCHF", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5))

# C4: horizon tail truncated -> fail
tail_cut = write_m1("USDCAD", warmup_start - timedelta(minutes=5),
                    horizon_end - timedelta(hours=2))
report_tail = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                  int(LAST.timestamp()))
check("truncated exit horizon fails C4",
      not report_tail["pass"]
      and not report_tail["checks"]["C4_exit_horizon"]
      and not report_tail["per_pair"]["USDCAD"]["exit_horizon_ok"])
write_m1("USDCAD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5))

# C2: a mid-week 25-minute hole -> fail; minor gaps and weekend
# closures tolerated
hole_t = int(datetime(2026, 11, 17, 15, 30, tzinfo=timezone.utc)
             .timestamp())
drop = {hole_t + 60 * i for i in range(25)}
write_m1("GBPUSD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5), drop_minutes=drop)
report_hole = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                  int(LAST.timestamp()))
pp = report_hole["per_pair"]["GBPUSD"]
check("mid-week 25-minute hole fails continuity",
      not report_hole["checks"]["C2_intraweek_continuity"]
      and pp["n_intraweek_holes"] == 1
      and not report_hole["pass"])
# a 2-minute zero-tick/rollover pause is market microstructure, not a
# hole (the acquired November data shows 1-10 min rollover pauses)
write_m1("GBPUSD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5),
         drop_minutes={hole_t, hole_t + 60})
report_minor = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                   int(LAST.timestamp()))
check("sub-10-minute rollover/zero-tick gaps are tolerated",
      report_minor["per_pair"]["GBPUSD"]["n_intraweek_holes"] == 0
      and report_minor["per_pair"]["GBPUSD"]["n_minor_gaps_tolerated"]
      == 1
      and report_minor["checks"]["C2_intraweek_continuity"])
# restore GBPUSD without the hole but WITH a full weekend closure
# (Friday 22:00 UTC close -> Sunday 22:05 reopen; 2026-11-20/22 are
# Friday/Sunday, and post-DST the NY close is 22:00 UTC)
fri_close = datetime(2026, 11, 20, 22, 0, tzinfo=timezone.utc)
sun_open = datetime(2026, 11, 22, 22, 5, tzinfo=timezone.utc)
drop = set()
t = fri_close
while t < sun_open:
    drop.add(int(t.timestamp()))
    t += timedelta(minutes=1)
write_m1("GBPUSD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5), drop_minutes=drop)
report_wknd = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                  int(LAST.timestamp()))
check("bounded weekend closure is tolerated (not a hole)",
      report_wknd["per_pair"]["GBPUSD"]["n_intraweek_holes"] == 0
      and report_wknd["checks"]["C2_intraweek_continuity"])

# C3: drop a full entry-window trading hour from one pair -> grid
# fails (2026-11-12 is a Thursday; bars OPENING 13:59..14:59 all CLOSE
# within hour 14, so the whole range must go to empty the hour)
grid_hour = datetime(2026, 11, 12, 14, 0, tzinfo=timezone.utc)
drop_h = set()
t = grid_hour - timedelta(minutes=1)
while t < grid_hour + timedelta(hours=1):
    drop_h.add(int(t.timestamp()))
    t += timedelta(minutes=1)
write_m1("EURUSD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5), drop_minutes=drop_h)
report_grid = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                  int(LAST.timestamp()))
check("missing entry-window hour fails the decision grid",
      not report_grid["checks"]["C3_hourly_decision_grid"]
      and report_grid["per_pair"]["EURUSD"]["n_missing_decision_hours"]
      == 1)
check("weekend hours are never required by the decision grid",
      all(not cov.in_weekend(h * 3600)
          for h in report_grid["per_pair"]["EURUSD"]
          ["missing_decision_hours"]))
write_m1("EURUSD", warmup_start - timedelta(minutes=5),
         horizon_end + timedelta(minutes=5))

# C5: synchrony — with every pair restored, sync is 1.0 over the window
report_sync = cov.coverage_report(tmp, int(FIRST.timestamp()),
                                  int(LAST.timestamp()))
check("restored full coverage has full cross-pair synchrony",
      report_sync["cross_pair_sync_frac"] == 1.0
      and report_sync["pass"])

# CLI surface: parse_ts accepts ISO and epoch forms
check("parse_ts accepts ISO-8601 UTC and epoch seconds",
      cov.parse_ts("2026-11-10T00:00:00Z")
      == cov.parse_ts("1794268800")
      == int(datetime(2026, 11, 10, tzinfo=timezone.utc).timestamp()))

# ── frozen cohort (Amendment #4, re-review item 5): derived from the corpus
#    VINTAGE, never from outcomes; every eligible entry keeps a full horizon
last_bars = {p: report["per_pair"][p]["last_bar"] for p in cov.PAIRS}
derived = cov.derive_cohort_window(last_bars, tm2.HORIZON_S,
                                  cov.HORIZON_MARGIN_S)
check("last eligible entry = earliest corpus end - horizon - margin",
      derived["lastEligibleEntry"] == min(last_bars.values())
      - tm2.HORIZON_S - cov.HORIZON_MARGIN_S)
check("derivation follows the EARLIEST corpus end, not the latest",
      cov.derive_cohort_window({**last_bars, "USDCHF": min(last_bars.values()) - 86400},
                              tm2.HORIZON_S, cov.HORIZON_MARGIN_S)["lastEligibleEntry"]
      == min(last_bars.values()) - 86400 - tm2.HORIZON_S - cov.HORIZON_MARGIN_S)
freeze = cov.cohort_freeze(report, int(FIRST.timestamp()), tmp)
check("cohort-freeze artifact carries window, vintage hashes and coverage",
      freeze["artifact"] == "sig-tm2-frozen-cohort"
      and freeze["start"] == int(FIRST.timestamp())
      and freeze["end"] == derived["lastEligibleEntry"]
      and freeze["coveragePass"] is True
      and len(freeze["corpusVintage"]) == len(cov.PAIRS)
      and all(len(h) == 64 for h in freeze["corpusVintage"].values())
      and freeze["frozenBeforeReplay"] is True
      and "AMENDMENT4" in freeze["amendment"])
check("the frozen window itself passes the coverage validator",
      cov.coverage_report(tmp, int(FIRST.timestamp()),
                          freeze["end"])["pass"])
freeze_path = tmp / "cohort-freeze.json"
freeze_path.write_text(json.dumps(freeze))
loaded = json.loads(freeze_path.read_text())
_, dropped = tm2.apply_cohort([{"opened_at": freeze["start"] + 60.0},
                                {"opened_at": freeze["end"] + 3600.0}],
                               {}, loaded)
check("freeze JSON round-trips through the replay's cohort loader",
      dropped == {"outside_cohort_before": 0, "outside_cohort_after": 1}
      and loaded["end"] == freeze["end"])

print()
if failures:
    print(f"FAILED: {len(failures)} -> {failures}")
    sys.exit(1)
print("all November pipeline tests passed")
