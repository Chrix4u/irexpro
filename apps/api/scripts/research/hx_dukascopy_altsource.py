#!/usr/bin/env python3
"""SIG-B3: Dukascopy alternative-source fetch for provider-defective months.

The 11 months refused by the fail-closed HistData importer (tick-ordering
jumps ~3,600 s; unanchorable/ambiguous label clocks) are fetched from
Dukascopy's public tick datafeed as an INDEPENDENT source, per the
operator directive (alternative sources for defective segments, never
silently modifying the original corpus):

  - hourly .bi5 files (LZMA-ALONE), records '>IIIff' (ms, ask, bid, av, bv);
  - point scale 1/1000 for JPY pairs, 1/100000 otherwise;
  - M1 bars on the MID basis ((ask+bid)/2); volume = tick count;
    spread_points = minute median (ask-bid) in POINTS;
    zero-tick minutes produce no bar (no interpolation);
  - Saturdays and pre-reopen Sunday hours (before 21:00 UTC) skipped;
  - output: m1-altsource-20261130/<PAIR>_<YYYYMM>_M1.csv + manifest.json
    + per-month fetch state for resumable chunked runs; the original
    data/m1 corpus is NEVER written to.

Usage: python3 hx_dukascopy_altsource.py [--max-minutes 8] [--sleep 0.05]
"""
from __future__ import annotations

import argparse
import json
import lzma
import statistics
import struct
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

BASE = "https://datafeed.dukascopy.com/datafeed"
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537.36")
OUT_DIR = Path("/home/z/my-project/data/m1-altsource-20261130")
STATE_DIR = OUT_DIR / ".state"

# The 11 provider-defective months refused by the HistData importer
JOBS = [
    ("EURUSD", "202510"),
    ("GBPUSD", "202410"), ("GBPUSD", "202510"),
    ("USDJPY", "202209"), ("USDJPY", "202410"), ("USDJPY", "202507"),
    ("USDJPY", "202510"), ("USDJPY", "202604"),
    ("AUDUSD", "202210"), ("AUDUSD", "202410"), ("AUDUSD", "202510"),
    ("USDCAD", "202607"),   # provider-defective zip (A-19): alt-source recovery
]
POINT_SCALE = {"USDJPY": 1000.0}  # others: 100000.0
PIPS = {"USDJPY": 0.01}
DAYS_IN_MONTH = {"09": 30, "04": 30, "06": 30, "11": 30, "07": 31}


def scale(pair: str) -> float:
    return POINT_SCALE.get(pair, 100000.0)


def hour_url(pair: str, dt: datetime) -> str:
    return f"{BASE}/{pair}/{dt:%Y}/{dt.month - 1}/{dt:%d}/{dt:%H}h_ticks.bi5"


def month_hours(pair: str, month: str):
    y, m = int(month[:4]), int(month[4:])
    ndays = DAYS_IN_MONTH.get(f"{m:02d}", 31)
    start = datetime(y, m, 1, tzinfo=timezone.utc)
    end = datetime(y, m, ndays, 23, tzinfo=timezone.utc)
    dt = start
    while dt <= end:
        if dt.weekday() == 5 or (dt.weekday() == 6 and dt.hour < 21):
            dt += timedelta(hours=1)
            continue
        yield dt
        dt += timedelta(hours=1)


def fetch_hour(session: requests.Session, pair: str, dt: datetime,
               tries: int = 5):
    for attempt in range(tries):
        try:
            r = session.get(hour_url(pair, dt), timeout=(10, 60),
                            headers={"User-Agent": UA})
            if r.status_code == 200:
                return r.content, "ok"
            if r.status_code == 404:
                return None, "empty"
            time.sleep(min(1.5 ** attempt, 10))
        except requests.RequestException:
            time.sleep(min(1.5 ** attempt, 10))
    return None, "failed"


def minute_bars(dt: datetime, raw: bytes | None, sc: float, digits: int):
    if not raw:
        return []
    try:
        data = lzma.decompress(raw, format=lzma.FORMAT_ALONE)
    except lzma.LZMAError:
        return []
    minutes: dict[datetime, list[tuple[float, float]]] = {}
    for ms, ask, bid, _av, _bv in struct.iter_unpack(">IIIff", data):
        t = dt + timedelta(milliseconds=ms)
        key = t.replace(second=0, microsecond=0)
        minutes.setdefault(key, []).append(((ask + bid) / 2 / sc,
                                            (ask - bid) / sc))
    bars = []
    for key in sorted(minutes):
        ticks = minutes[key]
        mids = [m for m, _s in ticks]
        spreads = sorted(s for _m, s in ticks)
        bars.append([key, round(mids[0], digits), round(max(mids), digits),
                     round(min(mids), digits), round(mids[-1], digits),
                     len(mids), int(round(statistics.median(spreads)))])
    return bars


def fmt_price(v: float, digits: int) -> str:
    s = f"{v:.{digits}f}".rstrip("0")
    return s + "0" if s.endswith(".") else s


def process_month(session, pair, month, sleep, budget_end) -> dict:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    STATE_DIR.mkdir(parents=True, exist_ok=True)
    sc = scale(pair)
    digits = 3 if pair == "USDJPY" else 5
    state_path = STATE_DIR / f"{pair}_{month}.json"
    state = {"hours": {}, "bars": []}
    if state_path.exists():
        state = json.loads(state_path.read_text())
        print(f"[dk {pair} {month}] resuming with {len(state['hours'])} "
              f"hours done", flush=True)
    done = set(state["hours"])
    todo = [h for h in month_hours(pair, month)
            if h.strftime("%Y-%m-%dT%H") not in done]
    fetched = 0
    for dt in todo:
        if time.time() > budget_end:
            state_path.write_text(json.dumps(state))
            return {"status": "budget", "fetched": fetched}
        raw, st = fetch_hour(session, pair, dt)
        if raw:
            bars = minute_bars(dt, raw, sc, digits)
            if bars:
                state["bars"].extend(bars)
        state["hours"][dt.strftime("%Y-%m-%dT%H")] = {
            "status": st, "bytes": len(raw) if raw else 0}
        fetched += 1
        if fetched % 100 == 0:
            state_path.write_text(json.dumps(state))
            print(f"[dk {pair} {month}] {fetched}/{len(todo)} hours, "
                  f"{len(state['bars'])} bars", flush=True)
        time.sleep(sleep)
    state_path.write_text(json.dumps(state))

    bars = state["bars"]
    if not bars:
        return {"status": "empty", "fetched": fetched}
    bars.sort(key=lambda b: b[0])
    prices = [b[4] for b in bars]
    if any(b[0] <= a[0] for a, b in zip(bars, bars[1:])):
        return {"status": "refused", "reason": "non-monotonic", }
    out_csv = OUT_DIR / f"{pair}_{month}_M1.csv"
    with out_csv.open("w", encoding="utf-8") as fh:
        fh.write("timestamp,open,high,low,close,volume,tick_volume,"
                 "spread_points,price_digits,quote_volume\n")
        for key, o, h, l, c, vol, sp in bars:
            fh.write(f"{key:%Y-%m-%dT%H:%M:%S}+00:00,"
                     f"{fmt_price(o, digits)},{fmt_price(h, digits)},"
                     f"{fmt_price(l, digits)},{fmt_price(c, digits)},"
                     f"{float(vol)},{float(vol)},{float(sp)},{digits},0.0\n")
    import hashlib
    man = {
        "source": "dukascopy-public-tick-datafeed (SIG-B3 alternative "
                  "provider for provider-defective HistData months)",
        "instrument": pair, "month": month,
        "bars": len(bars), "price_digits": digits,
        "mid_basis": True, "zero_tick_minutes_omitted": True,
        "first_bar": bars[0][0].isoformat(),
        "last_bar": bars[-1][0].isoformat(),
        "price_min": round(min(prices), 5), "price_max": round(max(prices), 5),
        "hours_fetched": len(state["hours"]),
        "hour_status": {k: v for k, v in
                        list(state["hours"].items())[:0]},
        "csv_sha256": hashlib.sha256(out_csv.read_bytes()).hexdigest(),
        "note": "alternative-source segment; NEVER spliced into data/m1; "
                "separate manifest; usage requires explicit disclosure",
    }
    (OUT_DIR / f"{pair}_{month}_M1.manifest.json").write_text(
        json.dumps(man, indent=1))
    return {"status": "ok", "bars": len(bars), "fetched": fetched,
            "csv": str(out_csv)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--max-minutes", type=float, default=8.0)
    ap.add_argument("--sleep", type=float, default=0.05)
    args = ap.parse_args()
    budget_end = time.time() + args.max_minutes * 60
    session = requests.Session()
    log_path = OUT_DIR / "fetch-log-20261130.json"
    log = {"started_utc": datetime.now(timezone.utc).isoformat(),
           "jobs": []}
    if log_path.exists():
        log = json.loads(log_path.read_text())
    for pair, month in JOBS:
        if (OUT_DIR / f"{pair}_{month}_M1.csv").exists():
            print(f"[dk {pair} {month}] already complete", flush=True)
            continue
        r = process_month(session, pair, month, args.sleep, budget_end)
        log["jobs"].append({"pair": pair, "month": month, **r})
        log_path.write_text(json.dumps(log, indent=1))
        print(f"[dk {pair} {month}] -> {r['status']} "
              f"(bars={r.get('bars')})", flush=True)
        if r["status"] == "budget":
            print("[dk] time budget exhausted; resume by re-running",
                  flush=True)
            return 0
    log["finished_utc"] = datetime.now(timezone.utc).isoformat()
    log_path.write_text(json.dumps(log, indent=1))
    print("[dk] all jobs complete", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
