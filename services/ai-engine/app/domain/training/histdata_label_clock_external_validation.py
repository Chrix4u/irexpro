"""Independent external-anchor validation of the HistData label-clock repair.

Directive 2026-11-29: "Independently validate the historical timezone
correction against authoritative provider documentation and external
timestamp anchors." This module performs that validation against TWO
classes of ground truth, neither derived from the provider itself:

  1. PROVIDER DOCUMENTATION (authority: histdata.com
     "Data Files: Detailed Specification",
     https://www.histdata.com/f-a-q/data-files-detailed-specification):
     both the "Generic ASCII in M1 Bars" and "Generic ASCII in Ticks"
     formats are documented as "TimeZone: Eastern Standard Time (EST)
     time-zone WITHOUT Day Light Savings adjustments". A +5h fixed
     conversion therefore follows the DOCUMENTED spec; the measured
     defect (summer vintages stamped one hour late after +5h) is a
     provider-side deviation from its own documentation, not a wrong
     baseline conversion.

  2. EXTERNAL TIMESTAMP ANCHORS (authorities: BLS and the Federal
     Reserve), each published at an exact Eastern-time minute:
       - BLS "Employment Situation" (NFP) releases, 08:30 ET, dated from
         the BLS release calendars (bls.gov/schedule/YYYY/home.htm,
         2021-2026; the 2025 lapse-of-appropriations revisions are
         included).
       - FOMC policy statements, 14:00 ET on the final day of each
         meeting, dated from the Federal Reserve meeting calendar
         (federalreserve.gov/monetarypolicy/fomccalendars.htm, 2023-2026).

  Both anchor families map to an EXPECTED UTC minute that depends only on
  the US DST calendar (second Sunday of March .. first Sunday of
  November): 08:30 ET = 12:30 UTC (EDT) / 13:30 UTC (EST); 14:00 ET =
  18:00 UTC (EDT) / 19:00 UTC (EST).

VALIDATION CHECKS (per corpus, per pair-month):
  A. event anchors: within +/-120 minutes of the expected UTC minute,
     the maximum-range M1 bar must land exactly on the expected minute
     (NFP) or within one minute of it (FOMC statements can straddle the
     14:00:00-14:01 window).
  B. Friday close: the last M1 bar of each trading Friday must be the
     minute before the true 17:00 ET close -> 20:59 UTC in EDT season,
     21:59 UTC in EST season.
  C. Sunday open: the first M1 bar after each weekend gap must be the
     true 17:00 ET Sunday open -> 21:00 UTC (EDT) / 22:00 UTC (EST).

A repaired corpus satisfies all three on every anchor; a defective
(fixed-+5h-converted, EDT-labeled) corpus shows +60 minute deviations on
checks A/B/C for the defective months. Fail-closed: every deviation is
reported, never averaged away.

CLI: python3 histdata_label_clock_external_validation.py \
        --data /home/z/my-project/data/m1 --out report.json
"""
from __future__ import annotations

import argparse
import csv
import json
from collections import Counter
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

try:  # package import
    from .histdata_label_clock import is_edt
except ImportError:  # direct script execution
    from histdata_label_clock import is_edt  # type: ignore[no-redef]

# --- External anchor tables (authoritative sources cited above) ----------

# BLS Employment Situation (NFP) release dates, 08:30 ET.
# Source: https://www.bls.gov/schedule/{year}/home.htm (2021-2026).
NFP_RELEASE_DATES_0830_ET: tuple[str, ...] = (
    "2021-01-08", "2021-02-05", "2021-03-05", "2021-04-02", "2021-05-07",
    "2021-06-04", "2021-07-02", "2021-08-06", "2021-09-03", "2021-10-08",
    "2021-11-05", "2021-12-03",
    "2022-01-07", "2022-02-04", "2022-03-04", "2022-04-01", "2022-05-06",
    "2022-06-03", "2022-07-08", "2022-08-05", "2022-09-02", "2022-10-07",
    "2022-11-04", "2022-12-02",
    "2023-01-06", "2023-02-03", "2023-03-10", "2023-04-07", "2023-05-05",
    "2023-06-02", "2023-07-07", "2023-08-04", "2023-09-01", "2023-10-06",
    "2023-11-03", "2023-12-08",
    "2024-01-05", "2024-02-02", "2024-03-08", "2024-04-05", "2024-05-03",
    "2024-06-07", "2024-07-05", "2024-08-02", "2024-09-06", "2024-10-04",
    "2024-11-01", "2024-12-06",
    "2025-01-10", "2025-02-07", "2025-03-07", "2025-04-04", "2025-05-02",
    "2025-06-06", "2025-07-03", "2025-08-01", "2025-09-05", "2025-11-20",
    "2025-12-16",
    "2026-01-09", "2026-02-11", "2026-03-06", "2026-04-03", "2026-05-08",
    "2026-06-05", "2026-07-02", "2026-08-07", "2026-09-04", "2026-10-02",
    "2026-11-06",
)

# FOMC statement dates (final day of each meeting), 14:00 ET.
# Source: https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm
# (2023-2026 calendars; statement + implementation note at 2:00 p.m. ET).
FOMC_STATEMENT_DATES_1400_ET: tuple[str, ...] = (
    "2023-02-01", "2023-03-22", "2023-05-03", "2023-06-14", "2023-07-26",
    "2023-09-20", "2023-11-01", "2023-12-13",
    "2024-01-31", "2024-03-20", "2024-05-01", "2024-06-12", "2024-07-31",
    "2024-09-18", "2024-11-07", "2024-12-18",
    "2025-01-29", "2025-03-19", "2025-05-07", "2025-06-18", "2025-07-30",
    "2025-09-17", "2025-10-29", "2025-12-10",
    "2026-01-28", "2026-03-18", "2026-04-29", "2026-06-17", "2026-07-29",
    "2026-09-16", "2026-10-28", "2026-12-09",
)

PAIRS = ("EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF")


def expected_utc_minute(day: str, et_hour: int, et_minute: int) -> datetime:
    """The true UTC minute of an Eastern-time release/decision on `day`.

    08:30 ET -> 12:30 UTC (EDT season) / 13:30 UTC (EST season);
    14:00 ET -> 18:00 UTC (EDT) / 19:00 UTC (EST).
    """
    d = date.fromisoformat(day)
    utc_hour = et_hour + 4 if is_edt(d) else et_hour + 5
    return datetime(d.year, d.month, d.day, utc_hour, et_minute, tzinfo=timezone.utc)


def true_friday_last_bar_utc(friday: date) -> datetime:
    """The last M1 bar before the true 17:00 ET weekly close."""
    hour = 20 if is_edt(friday) else 21
    return datetime(friday.year, friday.month, friday.day, hour, 59, tzinfo=timezone.utc)


def true_sunday_first_bar_utc(sunday: date) -> datetime:
    """The first M1 bar at the true 17:00 ET Sunday open."""
    hour = 21 if is_edt(sunday) else 22
    return datetime(sunday.year, sunday.month, sunday.day, hour, 0, tzinfo=timezone.utc)


def _month_days(month_token: str):
    y, m = int(month_token[:4]), int(month_token[4:6])
    if m == 12:
        nxt = date(y + 1, 1, 1)
    else:
        nxt = date(y, m + 1, 1)
    d = date(y, m, 1)
    while d < nxt:
        yield d
        d += timedelta(days=1)


def validate_pair_month(csv_path: Path, anchors: dict):
    """Run checks A/B/C over one pair-month CSV. Returns a dict of
    per-check deviation lists (in minutes; 0 == exact)."""
    rows_ts: list[datetime] = []
    rows_range: list[float] = []
    with csv_path.open(newline="", encoding="utf-8") as handle:
        reader = csv.DictReader(handle)
        for row in reader:
            rows_ts.append(datetime.fromisoformat(row["timestamp"]))
            rows_range.append(float(row["high"]) - float(row["low"]))
    if not rows_ts:
        return {"event": [], "friday_close": [], "sunday_open": [], "n_bars": 0}

    by_day: dict[date, list[int]] = {}
    for i, t in enumerate(rows_ts):
        by_day.setdefault(t.date(), []).append(i)

    out = {"event": [], "friday_close": [], "sunday_open": [], "n_bars": len(rows_ts)}

    # Check A: external event anchors inside this month.
    month_token = csv_path.name.split("_")[1]
    for day_str, expected in anchors.get(month_token, []):
        d = date.fromisoformat(day_str)
        idxs = by_day.get(d)
        if not idxs:
            continue
        window = [
            i for i in idxs
            if abs((rows_ts[i] - expected).total_seconds()) <= 120 * 60
        ]
        if not window:
            continue
        best = max(window, key=lambda i: rows_range[i])
        dev_minutes = int(round((rows_ts[best] - expected).total_seconds() / 60))
        out["event"].append({"day": day_str, "deviation_minutes": dev_minutes,
                             "window_bars": len(window)})

    # Check B: Friday closes (last bar of each Friday present in the data).
    for d, idxs in by_day.items():
        if d.weekday() != 4:
            continue
        last = rows_ts[idxs[-1]]
        expected = true_friday_last_bar_utc(d)
        out["friday_close"].append(int(round((last - expected).total_seconds() / 60)))

    # Check C: Sunday opens (first bar of each Sunday present in the data).
    for d, idxs in by_day.items():
        if d.weekday() != 6:
            continue
        first = rows_ts[idxs[0]]
        expected = true_sunday_first_bar_utc(d)
        out["sunday_open"].append(int(round((first - expected).total_seconds() / 60)))
    return out


def build_anchor_index() -> dict[str, list[tuple[str, datetime]]]:
    idx: dict[str, list[tuple[str, datetime]]] = {}
    for day in NFP_RELEASE_DATES_0830_ET:
        idx.setdefault(day[:4] + day[5:7], []).append((day, expected_utc_minute(day, 8, 30)))
    for day in FOMC_STATEMENT_DATES_1400_ET:
        idx.setdefault(day[:4] + day[5:7], []).append((day, expected_utc_minute(day, 14, 0)))
    return idx


def validate_corpus(data_dir: Path) -> dict:
    anchors = build_anchor_index()
    per_check: dict[str, Counter] = {
        "event": Counter(), "friday_close": Counter(), "sunday_open": Counter(),
    }
    event_detail = []
    months = 0
    for pair in PAIRS:
        for csv_path in sorted(data_dir.glob(f"{pair}_*_M1.csv")):
            res = validate_pair_month(csv_path, anchors)
            months += 1
            for check in ("event", "friday_close", "sunday_open"):
                values = res[check]
                for value in values:
                    dev = value["deviation_minutes"] if check == "event" else value
                    per_check[check][dev] += 1
            for ev in res["event"]:
                if ev["deviation_minutes"] != 0:
                    event_detail.append({
                        "pair": pair,
                        "month": csv_path.name.split("_")[1],
                        **ev,
                    })
    return {
        "months_validated": months,
        "deviation_histograms_minutes": {k: dict(sorted(v.items())) for k, v in per_check.items()},
        "nonzero_event_anchors": event_detail,
    }


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data", required=True, help="corpus directory of canonical M1 CSVs")
    ap.add_argument("--out", default=None, help="write the JSON report here")
    args = ap.parse_args()
    report = {
        "corpus": str(args.data),
        "anchors": {
            "nfp_0830_et_dates": len(NFP_RELEASE_DATES_0830_ET),
            "fomc_1400_et_dates": len(FOMC_STATEMENT_DATES_1400_ET),
            "sources": {
                "nfp": "BLS release calendars, bls.gov/schedule/YYYY/home.htm (2021-2026)",
                "fomc": "Federal Reserve meeting calendar (2023-2026), statement 2:00 p.m. ET",
                "provider_timezone_spec": "histdata.com Data Files: Detailed Specification — "
                                          "'Eastern Standard Time (EST) time-zone WITHOUT Day "
                                          "Light Savings adjustments'",
            },
        },
        "results": validate_corpus(Path(args.data)),
    }
    text = json.dumps(report, indent=1, sort_keys=True)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
    print(text)


if __name__ == "__main__":
    main()
