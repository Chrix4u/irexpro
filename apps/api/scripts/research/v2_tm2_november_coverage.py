#!/usr/bin/env python3
"""SIG-TM2 — November 2026 coverage validation for the actual-DEMO
replay (review finding 6, 2026-11-30).

Fail-closed validation that the acquired M1 market data actually covers
what the TM2 replay of the V1 Champion's actual DEMO entries needs:

  C1 span          — per pair, bars must span [warm-up start, horizon
                     end]: warm-up = first entry - WARMUP_S (ATR24h
                     needs 24h of M1; hourly decisions + cross-pair H1
                     features get margin), horizon end = last entry +
                     HORIZON_S + margin;
  C2 intraweek     — no unexplained gaps beyond MINOR_GAP_TOLERANCE_S
     continuity     (10 min): the mid-basis convention omits zero-tick
                     minutes (single 60s holes are normal) and the NY
                     17:00 ET rollover (18:00-23:59 UTC post/pre-DST)
                     pauses the market for 1-10 minutes daily; longer
                     gaps fail unless they are bounded weekend closures;
                     the daily rollover pause is reported (informational)
  C3 decision grid — every trading hour inside the entry window must
                     contain at least one bar close (map_entry requires
                     an hourly reference no older than
                     MAX_REFERENCE_AGE_S = 3600s before each entry);
  C4 exit horizon  — the horizon tail after the LAST entry is present
                     for every pair (an entry replayed without its exit
                     path silently truncates the trade);
  C5 cross-pair    — the fraction of decision hours where ALL six
     synchrony      pairs have bars (cross-currency features need the
                     same hours); below MIN_SYNC_FRAC the report fails;
  C6 tick coverage — disclosed: the intraminute entry-bar basis is
                     close-only unless tick paths are supplied
                     (review finding 5); reports tick_path_trades = 0
                     unless tick files are provided.

Any C1-C5 failure exits 2 with NOVEMBER_COVERAGE_INSUFFICIENT (the
replay must not run on a partially covered window — the same
philosophy as the COVERAGE_ABORT_FRAC guard).

Usage:
  python3 v2_tm2_november_coverage.py \
      --data-dir /home/z/my-project/data/m1-november-20261130 \
      [--first-entry 2026-11-10T00:00:00Z] \
      [--last-entry  2026-11-30T23:59:59Z] \
      [--out report.json]

Research-only. Never order authority.
"""

from __future__ import annotations

import argparse
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
import pandas as pd

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_tm2_run as tm2  # HORIZON_S, MAX_REFERENCE_AGE_S conventions
import v2_sig_core as core

PAIRS = list(core.SIG_PAIRS)

# Warm-up before the FIRST entry: ATR24h needs 24h of M1; the hourly
# decision grid and cross-pair H1 features get margin on top.
WARMUP_S = 36 * 3600
# Horizon margin after last entry + HORIZON_S (partial hourly grid).
HORIZON_MARGIN_S = 30 * 60
# Weekend closure bounds (UTC hours). Late November 2026 is post-DST:
# NY close 17:00 EST = 22:00 UTC; Dukascopy reopens Sunday 21:00/22:00.
FRIDAY_CLOSE_UTC_HOUR = 22
SUNDAY_OPEN_UTC_HOUR = 22
# A weekend closure longer than this (or a gap straddling the weekend
# bounds incorrectly) is a data hole, not a market closure.
WEEKEND_TOLERANCE_S = 100 * 3600
# Daily rollover: the NY 17:00 ET close/rollover pauses the market for
# 1-10 minutes (22:00 UTC post-DST, 21:00 pre-DST), and the mid-basis
# convention omits isolated zero-tick minutes. Gaps at or below this
# tolerance are market microstructure, not data holes; anything longer
# fails unless it is a bounded weekend closure.
MINOR_GAP_TOLERANCE_S = 600
# Cross-pair synchrony floor for the cross-currency features.
MIN_SYNC_FRAC = 0.90


def parse_ts(v: str) -> int:
    """Epoch seconds from ISO-8601 UTC or epoch-seconds strings."""
    if not v:
        raise ValueError("empty timestamp")
    if v.replace(".", "", 1).isdigit():
        return int(float(v))
    return int(datetime.fromisoformat(v.replace("Z", "+00:00"))
               .astimezone(timezone.utc).timestamp())


def load_pair(data_dir: Path, pair: str) -> pd.DataFrame | None:
    """Load a pair's M1 bars from <PAIR>_*_M1.csv in data_dir."""
    files = sorted(f for f in data_dir.glob(f"{pair}_*_M1.csv"))
    if not files:
        return None
    frames = []
    for fn in files:
        df = pd.read_csv(fn, usecols=["timestamp", "open", "high", "low",
                                      "close", "tick_volume"],
                         dtype={"open": "float32", "high": "float32",
                                "low": "float32", "close": "float32"})
        ts = pd.to_datetime(df.pop("timestamp"), utc=True,
                            format="ISO8601")
        # epoch seconds, unit-independent: pandas 2.x parses to
        # datetime64[ns] but pandas 3.x to datetime64[us] — astype(int64)
        # alone would silently scale by the resolution
        epoch_s = (ts - pd.Timestamp("1970-01-01", tz="UTC")) \
            // pd.Timedelta(seconds=1)
        df["ct"] = (epoch_s + 60).astype("int64")
        frames.append(df)
    m1 = pd.concat(frames, ignore_index=True).sort_values("ct")
    m1 = m1.drop_duplicates(subset="ct", keep="first").reset_index(
        drop=True)
    return m1


def in_weekend(t_epoch: int) -> bool:
    dt = datetime.fromtimestamp(t_epoch, tz=timezone.utc)
    wd = dt.weekday()
    if wd == 5:
        return True
    if wd == 4 and dt.hour >= FRIDAY_CLOSE_UTC_HOUR:
        return True
    if wd == 6 and dt.hour < SUNDAY_OPEN_UTC_HOUR:
        return True
    return False


def hour_key(t_epoch: int) -> int:
    return t_epoch // 3600


def derive_cohort_window(last_bar_by_pair: dict, horizon_s: int,
                         margin_s: int) -> dict:
    """Frozen cohort (Amendment #4, re-review item 5): the last eligible
    entry is derived from the corpus VINTAGE — the earliest corpus end
    across the six pairs minus the full exit horizon and the partial-hour
    margin — so every eligible entry has a COMPLETE exit path in the
    acquired data. Derived before any performance result; never from
    outcomes. A pre-registered completed cohort qualifies on its own: no
    future November/December calendar data is required."""
    last_bar = int(min(int(v) for v in last_bar_by_pair.values()))
    end = last_bar - int(horizon_s) - int(margin_s)
    return {
        "lastBarCloseByPair": {k: int(v) for k, v in last_bar_by_pair.items()},
        "minLastBarClose": last_bar,
        "lastEligibleEntry": end,
        "horizonS": int(horizon_s),
        "marginS": int(margin_s),
        "rule": "lastEligibleEntry = min over pairs(last M1 bar close) - "
                "HORIZON_S - MARGIN_S (every eligible entry has a complete "
                "exit horizon + margin in the acquired corpus)",
    }


def cohort_freeze(report: dict, first_entry: int, data_dir: Path) -> dict:
    """Frozen cohort artifact consumed by the replay (--cohort-freeze)."""
    import hashlib
    vintage = {}
    for f in sorted(Path(data_dir).glob("*_M1.csv")):
        h = hashlib.sha256()
        with open(f, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        vintage[f.name] = h.hexdigest()
    derived = derive_cohort_window(
        {p: v["last_bar"] for p, v in report["per_pair"].items()},
        tm2.HORIZON_S, HORIZON_MARGIN_S)
    return {
        "artifact": "sig-tm2-frozen-cohort",
        "amendment": "docs/research/AI_ENGINE_V2_TM2_AMENDMENT4_20261130.md",
        "start": int(first_entry),
        "end": int(derived["lastEligibleEntry"]),
        "startUtc": datetime.fromtimestamp(int(first_entry), tz=timezone.utc).isoformat(),
        "endUtc": datetime.fromtimestamp(derived["lastEligibleEntry"], tz=timezone.utc).isoformat(),
        "derived": derived,
        "corpusVintage": vintage,
        "coverageChecks": report["checks"],
        "coveragePass": report["pass"],
        "rule": "entries with openedAt in [start, end] form the frozen "
                "cohort; entries outside are excluded and counted against "
                "the full frozen selection; frozen BEFORE any replay result",
        "frozenBeforeReplay": True,
        "generatedAt": datetime.now(tz=timezone.utc).isoformat(),
    }


def coverage_report(data_dir: Path, first_entry: int, last_entry: int):
    """Pure coverage computation — fully unit-tested on synthetic CSVs."""
    warmup_start = first_entry - WARMUP_S
    horizon_end = last_entry + tm2.HORIZON_S + HORIZON_MARGIN_S
    per_pair = {}
    all_hour_sets = {}
    checks = {}
    for pair in PAIRS:
        m1 = load_pair(data_dir, pair)
        if m1 is None or not len(m1):
            per_pair[pair] = {"status": "MISSING"}
            all_hour_sets[pair] = set()
            continue
        ct = m1["ct"].to_numpy()
        first_bar, last_bar = int(ct[0]), int(ct[-1])
        bars = len(ct)
        # C1 span
        span_ok = first_bar <= warmup_start + 60 and last_bar >= \
            horizon_end
        # C2 intraweek continuity: gaps beyond the minor tolerance are
        # data holes unless they are bounded weekend closures; the
        # rollover/zero-tick minor gaps are counted and disclosed
        gaps = np.diff(ct)
        holes = []
        n_minor = 0
        for gap, t0 in zip(gaps, ct[:-1]):
            gap_s = int(gap)
            if gap_s == 60:
                continue
            if gap_s <= MINOR_GAP_TOLERANCE_S:
                n_minor += 1        # zero-tick minute / rollover pause
                continue
            if in_weekend(int(t0)) or in_weekend(int(t0) + gap_s):
                if gap_s <= WEEKEND_TOLERANCE_S:
                    continue        # weekend closure (bounded)
            holes.append({"after": int(t0), "gap_s": gap_s})
        continuity_ok = not holes
        # C3 decision grid: hours in the entry window with >= 1 bar
        hour_set = {hour_key(int(t)) for t in ct}
        all_hour_sets[pair] = hour_set
        need_hours = [h for h in range(hour_key(first_entry),
                                       hour_key(last_entry) + 1)
                      if not in_weekend(h * 3600)]
        missing_dec_hours = [h for h in need_hours if h not in hour_set]
        grid_ok = not missing_dec_hours
        # C4 exit horizon tail: bars must exist through horizon_end
        tail_ok = last_bar >= horizon_end
        per_pair[pair] = {
            "status": "OK" if (span_ok and continuity_ok and grid_ok
                               and tail_ok) else "INSUFFICIENT",
            "bars": bars,
            "first_bar": first_bar, "last_bar": last_bar,
            "span_ok": bool(span_ok),
            "continuity_ok": bool(continuity_ok),
            "intraweek_holes": holes[:50],
            "n_intraweek_holes": len(holes),
            "n_minor_gaps_tolerated": n_minor,
            "decision_grid_ok": bool(grid_ok),
            "missing_decision_hours": missing_dec_hours[:50],
            "n_missing_decision_hours": len(missing_dec_hours),
            "exit_horizon_ok": bool(tail_ok),
        }
    # C5 cross-pair synchrony over the entry-window trading hours
    entry_hours = [h for h in range(hour_key(first_entry),
                                    hour_key(last_entry) + 1)
                   if not in_weekend(h * 3600)]
    if entry_hours:
        common = set(entry_hours)
        for pair in PAIRS:
            common &= all_hour_sets.get(pair, set())
        sync_frac = len(common) / len(entry_hours)
    else:
        sync_frac = 0.0
    sync_ok = sync_frac >= MIN_SYNC_FRAC
    checks["C1_span_warmup_through_horizon"] = all(
        p.get("span_ok") for p in per_pair.values())
    checks["C2_intraweek_continuity"] = all(
        p.get("continuity_ok") for p in per_pair.values())
    checks["C3_hourly_decision_grid"] = all(
        p.get("decision_grid_ok") for p in per_pair.values())
    checks["C4_exit_horizon"] = all(
        p.get("exit_horizon_ok") for p in per_pair.values())
    checks["C5_cross_pair_synchrony"] = sync_ok
    report = {
        "scenario": "SIG_TM2_NOVEMBER_COVERAGE_VALIDATION",
        "data_dir": str(data_dir),
        "required_window": {
            "first_entry": first_entry, "last_entry": last_entry,
            "warmup_start": warmup_start, "horizon_end": horizon_end,
            "warmup_s": WARMUP_S, "horizon_s": tm2.HORIZON_S,
            "horizon_margin_s": HORIZON_MARGIN_S,
        },
        "checks": checks,
        "cross_pair_sync_frac": round(sync_frac, 6),
        "min_sync_frac": MIN_SYNC_FRAC,
        "tick_coverage": {
            "tick_path_trades": 0,
            "note": "intraminute entry bars default to the conservative "
                    "actual_close_only basis (review finding 5); tick "
                    "paths require an explicit tick acquisition pass",
        },
        "per_pair": per_pair,
        "pass": all(checks.values()),
    }
    return report


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", required=True)
    ap.add_argument("--first-entry", default="2026-11-10T00:00:00Z",
                    help="first actual DEMO entry (ISO-8601 UTC or epoch)")
    ap.add_argument("--last-entry", default="2026-11-30T23:59:59Z",
                    help="last actual DEMO entry (ISO-8601 UTC or epoch); "
                         "ignored with --freeze (derived from the corpus)")
    ap.add_argument("--freeze", action="store_true",
                    help="derive the last eligible entry from the corpus "
                         "vintage (Amendment #4) and write cohort-freeze.json")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    data_dir = Path(args.data_dir)
    first_entry = parse_ts(args.first_entry)
    last_entry = parse_ts(args.last_entry)
    if args.freeze:
        # two-pass: the corpus vintage determines the last eligible entry
        pre = coverage_report(data_dir, first_entry, last_entry)
        derived = derive_cohort_window(
            {p: v.get("last_bar", 0) for p, v in pre["per_pair"].items()},
            tm2.HORIZON_S, HORIZON_MARGIN_S)
        last_entry = derived["lastEligibleEntry"]
    report = coverage_report(data_dir, first_entry, last_entry)

    out = args.out or str(data_dir / "coverage-report.json")
    Path(out).write_text(json.dumps(report, indent=1))
    print(json.dumps({k: report[k] for k in
                      ("checks", "cross_pair_sync_frac", "pass")},
                     indent=1))
    print(f"report -> {out}")
    if args.freeze:
        freeze = cohort_freeze(report, first_entry, data_dir)
        freeze_path = str(data_dir / "cohort-freeze.json")
        Path(freeze_path).write_text(json.dumps(freeze, indent=1))
        print(f"cohort freeze -> {freeze_path} "
              f"[{freeze['startUtc']} .. {freeze['endUtc']}] "
              f"coverage_pass={freeze['coveragePass']}")
    if not report["pass"]:
        print("NOVEMBER_COVERAGE_INSUFFICIENT: acquire the missing "
              "months/hours before replaying (the TM2 replay refuses "
              "partially covered windows)")
        return 2
    print("coverage PASS: the replay window is fully covered")
    return 0


if __name__ == "__main__":
    sys.exit(main())
