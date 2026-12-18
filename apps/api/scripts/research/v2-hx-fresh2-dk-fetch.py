#!/usr/bin/env python3
"""Dukascopy USDJPY tick fetch + canonical M1 mid-bar builder (amendment #1).

Resumable across invocations: hour-level state is persisted to STATE_PATH;
completed hours are never re-fetched. Implements the frozen rules of
docs/research/AI_ENGINE_V2_HX_USDJPY_FRESH2_AMENDMENT1_20261129.md:

  - hourly .bi5 files, LZMA-ALONE, records '>IIIff' (ms, ask, bid, av, bv),
    USDJPY point scale 1/1000, UTC tick times;
  - M1 bars on the MID basis ((ask+bid)/2), rounded to 4 decimals;
    volume = tick count; spread_points = minute median (ask-bid) in points;
    zero-tick minutes produce no bar (no interpolation);
  - fetch window UTC 2026-11-01T00:00 .. end-of-archive (Saturdays and
    Sunday pre-reopen hours skipped as known-closed);
  - output: canonical importer-format CSV + fetch log JSON + overlap
    check vs the committed HistData corpus file.

The committed corpus (data/m1) is never written to.
"""
from __future__ import annotations

import json
import lzma
import math
import statistics
import struct
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

BASE = "https://datafeed.dukascopy.com/datafeed/USDJPY"
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
OUT_DIR = Path("/home/z/my-project/data/m1-fresh2")
STATE_PATH = Path("/home/z/my-project/data/hx-dukascopy-usdjpy-state.json")
LOG_PATH = Path("/home/z/my-project/data/hx-dukascopy-usdjpy-20261129.json")
HISTDATA_FILE = Path("/home/z/my-project/data/m1/USDJPY_202611_M1.csv")

START = datetime(2026, 11, 1, tzinfo=timezone.utc)
END = datetime(2026, 11, 29, tzinfo=timezone.utc)  # exclusive (Sunday pre-reopen)


def hour_url(dt: datetime) -> str:
    return f"{BASE}/{dt:%Y}/{dt.month - 1}/{dt:%d}/{dt:%H}h_ticks.bi5"


def hours_to_fetch():
    dt = START
    out = []
    while dt < END:
        if dt.weekday() == 5:  # Saturday closed
            dt += timedelta(hours=1)
            continue
        if dt.weekday() == 6 and dt.hour < 21:  # Sunday pre-reopen
            dt += timedelta(hours=1)
            continue
        out.append(dt)
        dt += timedelta(hours=1)
    return out


def fetch_hour(session: requests.Session, dt: datetime, tries: int = 6):
    for attempt in range(tries):
        try:
            r = session.get(hour_url(dt), timeout=(10, 60),
                             headers={"User-Agent": UA})
            if r.status_code == 200:
                return r.content, "ok"
            if r.status_code == 404:
                return None, "empty"
            time.sleep(min(1.5 ** attempt, 12))
        except requests.RequestException:
            time.sleep(min(1.5 ** attempt, 12))
    return None, "failed"


def minute_bars_from_hour(dt: datetime, raw: bytes | None):
    if not raw:
        return []
    try:
        data = lzma.decompress(raw, format=lzma.FORMAT_ALONE)
    except lzma.LZMAError:
        return []
    minutes: dict[datetime, list[tuple[float, int]]] = {}
    for ms, ask, bid, _av, _bv in struct.iter_unpack(">IIIff", data):
        t = dt + timedelta(milliseconds=ms)
        key = t.replace(second=0, microsecond=0)
        mid = (ask + bid) / 2 / 1000.0
        minutes.setdefault(key, []).append((mid, ask - bid))
    bars = []
    for key in sorted(minutes):
        ticks = minutes[key]
        mids = [m for m, _s in ticks]
        spreads = sorted(s for _m, s in ticks)
        med_spread = int(round(statistics.median(spreads)))
        bars.append([key.isoformat(), round(mids[0], 4), round(max(mids), 4),
                     round(min(mids), 4), round(mids[-1], 4),
                     len(mids), med_spread])
    return bars


def fmt_price(v: float) -> str:
    s = f"{v:.4f}".rstrip("0")
    return s + "0" if s.endswith(".") else s


def main() -> int:
    session = requests.Session()
    state = {"hours_done": {}, "bars": []}
    if STATE_PATH.exists():
        loaded = json.loads(STATE_PATH.read_text())
        state = loaded
        print(f"[dk] resuming: {len(state['hours_done'])} hours already done, "
              f"{len(state['bars'])} bars", file=sys.stderr)
    done: set[str] = set(state["hours_done"])
    all_bars: list[list] = state["bars"]

    todo = [h for h in hours_to_fetch() if h.strftime("%Y-%m-%dT%H") not in done]
    print(f"[dk] {len(todo)} hours to fetch this invocation", file=sys.stderr)
    fetched_this_run = 0
    for i, dt in enumerate(todo):
        raw, status = fetch_hour(session, dt)
        if raw:
            bars = minute_bars_from_hour(dt, raw)
            if bars:
                all_bars.extend(bars)
        state["hours_done"][dt.strftime("%Y-%m-%dT%H")] = {
            "status": status, "bytes": len(raw) if raw else 0}
        fetched_this_run += 1
        # Persist state every 40 hours processed (crash-safe resume).
        if fetched_this_run % 40 == 0:
            STATE_PATH.write_text(json.dumps(state), encoding="utf-8")
            print(f"[dk] {fetched_this_run}/{len(todo)} hours, "
                  f"{len(all_bars)} bars (through {dt:%Y-%m-%dT%H})",
                  file=sys.stderr, flush=True)
        time.sleep(0.1)

    STATE_PATH.write_text(json.dumps(state), encoding="utf-8")
    print(f"[dk] invocation complete: +{fetched_this_run} hours, "
          f"{len(all_bars)} total bars", file=sys.stderr)

    if not all_bars:
        print("[dk] no bars yet", file=sys.stderr)
        return 0

    # Rebuild bar tuples with datetime keys for checks/CSV.
    bars = [(datetime.fromisoformat(b[0]), b[1], b[2], b[3], b[4], b[5], b[6])
            for b in all_bars]
    bars.sort(key=lambda x: x[0])

    prices = [b[4] for b in bars]
    lo, hi = min(prices), max(prices)
    if not (140.0 < lo < hi < 190.0):
        print(f"[dk] REFUSED: implausible price range {lo}..{hi}", file=sys.stderr)
        return 2
    if any((b[0] - a[0]).total_seconds() <= 0 for a, b in zip(bars, bars[1:])):
        print("[dk] REFUSED: non-monotonic bars", file=sys.stderr)
        return 2

    out_csv = OUT_DIR / "USDJPY_202611_M1.csv"
    with out_csv.open("w", encoding="utf-8") as fh:
        fh.write("timestamp,open,high,low,close,volume,tick_volume,"
                 "spread_points,price_digits,quote_volume\n")
        for key, o, h, l, c, vol, sp in bars:
            fh.write(f"{key:%Y-%m-%dT%H:%M:%S}+00:00,"
                     f"{fmt_price(o)},{fmt_price(h)},{fmt_price(l)},{fmt_price(c)},"
                     f"{float(vol)},{float(vol)},{float(sp)},3,0.0\n")

    # Overlap check vs committed HistData corpus (disclosure only).
    hd = {}
    with HISTDATA_FILE.open(encoding="utf-8") as fh:
        fh.readline()
        for line in fh:
            parts = line.split(",")
            hd[datetime.fromisoformat(parts[0].replace("+00:00", ""))] = float(parts[4])
    dk_close = {b[0]: b[4] for b in bars}
    diffs = [(dk_close[k] - hd[k]) * 100 for k in dk_close if k in hd]
    overlap = {"minutes_compared": len(diffs)}
    if len(diffs) > 3:
        q = sorted(diffs)
        overlap.update({
            "close_diff_points_median": round(statistics.median(diffs), 3),
            "close_diff_points_iqr": round(q[int(len(q) * 0.75)] - q[int(len(q) * 0.25)], 3),
        })
        keys = sorted(k for k in dk_close if k in hd)
        rh = [hd[b] / hd[a] - 1 for a, b in zip(keys, keys[1:])]
        rd = [dk_close[b] / dk_close[a] - 1 for a, b in zip(keys, keys[1:])]
        n = len(rh)
        mx, my = sum(rh) / n, sum(rd) / n
        cov = sum((a - mx) * (b - my) for a, b in zip(rh, rd))
        vx = sum((a - mx) ** 2 for a in rh)
        vy = sum((b - my) ** 2 for b in rd)
        overlap["minute_return_correlation"] = (
            round(cov / math.sqrt(vx * vy), 6) if vx > 0 and vy > 0 else None)

    statuses = {}
    for v in state["hours_done"].values():
        statuses[v["status"]] = statuses.get(v["status"], 0) + 1
    log = {
        "source": "dukascopy-public-tick-datafeed",
        "instrument": "USDJPY",
        "window_utc": [START.isoformat(), END.isoformat()],
        "fetched_utc": datetime.now(timezone.utc).isoformat(),
        "notes": "mid-basis M1; zero-tick minutes omitted; Sat + Sun-morning skipped",
        "summary": {
            "bars": len(bars),
            "first_bar": bars[0][0].isoformat(),
            "last_bar": bars[-1][0].isoformat(),
            "price_min": round(lo, 3),
            "price_max": round(hi, 3),
            "hour_status_counts": statuses,
            "overlap_vs_histdata": overlap,
            "median_spread_pips": round(
                statistics.median([b[6] for b in bars]) / 10, 2),
        },
    }
    LOG_PATH.write_text(json.dumps(log, indent=1), encoding="utf-8")
    print(json.dumps(log["summary"], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
