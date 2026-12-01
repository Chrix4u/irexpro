#!/usr/bin/env python3
"""SIG-TM2 — November 2026 market-data acquisition for the actual-DEMO
replay (review finding 6, 2026-11-30).

The V1 Champion's actual Pepperstone cTrader DEMO trades span
2026-11-10 .. 2026-11-30 UTC. The replay of those entries requires, per
pair, an M1 path covering:

  - the entry window 2026-11-10 .. 2026-11-30 (all actual entries),
  - a feature warm-up margin BEFORE the first entry (ATR24h needs 24h
    of M1; the hourly decision grid needs >= 1h; cross-currency H1
    features need the other pairs over the same hours),
  - the exit horizon AFTER the last entry (240 min per TM2 HORIZON_S;
    the last possible entry is 2026-11-30T23:59Z, so coverage must run
    into 2026-12-01 ~04:00Z).

This script ACQUIRES that window for the six SIG pairs from Dukascopy's
public tick datafeed using the exact conventions of the SIG-B3
alternative-source fetcher (hx_dukascopy_altsource.py):

  - hourly .bi5 files (LZMA-ALONE), records '>IIIff' (ms, ask, bid,
    av, bv); point scale 1/1000 for JPY pairs, 1/100000 otherwise;
  - M1 bars on the MID basis ((ask+bid)/2); volume = tick count;
    spread_points = minute median (ask-bid) in POINTS;
  - zero-tick minutes produce NO bar (no interpolation);
  - Saturdays and pre-reopen Sunday hours (before 21:00 UTC) skipped;
  - resumable per-hour state; sha256 manifest per pair;
  - output dir is SEPARATE from data/m1 and data/m1-beyondwin — the
    frozen corpora are never written to.

Usage:
  python3 v2_tm2_november_fetch.py [--dry-run] [--max-minutes 8]
      [--sleep 0.05] [--workers 4] [--start 2026-11-01] [--end 2026-12-01]
      [--out-dir /home/z/my-project/data/m1-november-20261130]

--dry-run plans the hourly fetch schedule without network access
(CI-safe). Research-only. Never order authority.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import lzma
import statistics
import struct
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path

import requests

BASE = "https://datafeed.dukascopy.com/datafeed"
UA = ("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/124.0 Safari/537")
DEFAULT_OUT_DIR = Path("/home/z/my-project/data/m1-november-20261130")

# The six SIG pairs (v2_sig_core.SIG_PAIRS).
PAIRS = ("EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF")

# Default acquisition window: the whole of November 2026 plus the first
# six hours of December (exit horizon: last entry 2026-11-30T23:59Z +
# 240 min -> 2026-12-01T03:59Z; +buffer for the hourly grid).
DEFAULT_START = "20261101T000000Z"
DEFAULT_END = "20261201T055959Z"

POINT_SCALE = {"USDJPY": 1000.0}   # others: 100000.0
DIGITS = {"USDJPY": 3}             # others: 5


def scale(pair: str) -> float:
    return POINT_SCALE.get(pair, 100000.0)


def digits(pair: str) -> int:
    return DIGITS.get(pair, 5)


def hour_url(pair: str, dt: datetime) -> str:
    return f"{BASE}/{pair}/{dt:%Y}/{dt.month - 1}/{dt:%d}/{dt:%H}h_ticks.bi5"


def parse_utc(s: str) -> datetime:
    return datetime.strptime(s, "%Y%m%dT%H%M%SZ").replace(
        tzinfo=timezone.utc)


def fetch_hours(start: datetime, end: datetime):
    """Hourly schedule: skip Saturdays and pre-reopen Sunday hours
    (before 21:00 UTC — the same rule as the SIG-B3 fetcher)."""
    dt = start.replace(minute=0, second=0, microsecond=0)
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


def minute_bars(dt: datetime, raw: bytes | None, sc: float, dg: int):
    """M1 mid-basis bars for one hour (zero-tick minutes omitted)."""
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
        # timestamps stored as ISO strings: the resumable .state JSON
        # must stay serializable (datetime objects are not)
        bars.append([key.isoformat(), round(mids[0], dg),
                     round(max(mids), dg), round(min(mids), dg),
                     round(mids[-1], dg), len(mids),
                     int(round(statistics.median(spreads)))])
    return bars


def fmt_price(v: float, dg: int) -> str:
    s = f"{v:.{dg}f}".rstrip("0")
    return s + "0" if s.endswith(".") else s


def process_pair(session, pair: str, start: datetime, end: datetime,
                 out_dir: Path, state_dir: Path, sleep: float,
                 budget_end: float, dry_run: bool,
                 workers: int = 4, retry_failed: bool = False) -> dict:
    dg = digits(pair)
    tag = f"{start:%Y%m%d}-{end:%Y%m%d}"
    state_path = state_dir / f"{pair}_{tag}.json"
    state = {"hours": {}, "bars": []}
    if state_path.exists():
        state = json.loads(state_path.read_text())
        print(f"[nov {pair}] resuming with {len(state['hours'])} hours "
              f"done", flush=True)
    plan = list(fetch_hours(start, end))
    if dry_run:
        return {"status": "planned", "pair": pair,
                "hours": len(plan),
                "first": plan[0].isoformat() if plan else None,
                "last": plan[-1].isoformat() if plan else None}
    if retry_failed and state_path.exists():
        # drop FAILED hours from the resume state so they are re-fetched
        # (a failed hour contributes no bars and must not be silently
        # skipped)
        before = len(state["hours"])
        state["hours"] = {k: v for k, v in state["hours"].items()
                          if v.get("status") != "failed"}
        dropped = before - len(state["hours"])
        if dropped:
            print(f"[nov {pair}] retrying {dropped} failed hours",
                  flush=True)
    done = set(state["hours"])
    todo = [h for h in plan if h.strftime("%Y-%m-%dT%H") not in done]
    fetched = 0
    sc = scale(pair)

    def fetch_one(dt):
        time.sleep(sleep)
        raw, st = fetch_hour(session, pair, dt)
        return dt, raw, st

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        for dt, raw, st in pool.map(fetch_one, todo):
            if time.time() > budget_end:
                # drain in-flight results, persist, and stop cleanly
                state_path.write_text(json.dumps(state))
                return {"status": "budget", "pair": pair,
                        "fetched": fetched}
            if raw:
                bars = minute_bars(dt, raw, sc, dg)
                if bars:
                    state["bars"].extend(bars)
            state["hours"][dt.strftime("%Y-%m-%dT%H")] = {
                "status": st, "bytes": len(raw) if raw else 0}
            fetched += 1
            if fetched % 100 == 0:
                state_path.write_text(json.dumps(state))
                print(f"[nov {pair}] {fetched}/{len(todo)} hours, "
                      f"{len(state['bars'])} bars", flush=True)
    state_path.write_text(json.dumps(state))

    bars = state["bars"]
    if not bars:
        return {"status": "empty", "pair": pair, "fetched": fetched}
    bars.sort(key=lambda b: b[0])          # ISO strings sort chronologically
    prices = [b[4] for b in bars]
    if any(b[0] <= a[0] for a, b in zip(bars, bars[1:])):
        return {"status": "refused", "pair": pair,
                "reason": "non-monotonic"}
    out_csv = out_dir / f"{pair}_{tag}_M1.csv"
    with out_csv.open("w", encoding="utf-8") as fh:
        fh.write("timestamp,open,high,low,close,volume,tick_volume,"
                 "spread_points,price_digits,quote_volume\n")
        for key_iso, o, h, l, c, vol, sp in bars:
            key = datetime.fromisoformat(key_iso)
            fh.write(f"{key:%Y-%m-%dT%H:%M:%S}+00:00,"
                     f"{fmt_price(o, dg)},{fmt_price(h, dg)},"
                     f"{fmt_price(l, dg)},{fmt_price(c, dg)},"
                     f"{float(vol)},{float(vol)},{float(sp)},{dg},0.0\n")
    man = {
        "source": "dukascopy-public-tick-datafeed",
        "purpose": "SIG-TM2 November 2026 acquisition: actual V1 DEMO "
                   "entry window + warm-up + exit horizon (review "
                   "finding 6)",
        "instrument": pair, "window_utc": [start.isoformat(),
                                           end.isoformat()],
        "bars": len(bars), "price_digits": dg,
        "mid_basis": True, "zero_tick_minutes_omitted": True,
        "first_bar": bars[0][0],
        "last_bar": bars[-1][0],
        "price_min": round(min(prices), 5),
        "price_max": round(max(prices), 5),
        "hours_fetched": len(state["hours"]),
        "csv_sha256": hashlib.sha256(out_csv.read_bytes()).hexdigest(),
        "note": "November replay segment; NEVER spliced into data/m1 "
                "or data/m1-beyondwin; separate directory and manifest; "
                "usage requires the coverage validator to pass",
    }
    (out_dir / f"{pair}_{tag}_M1.manifest.json").write_text(
        json.dumps(man, indent=1))
    return {"status": "ok", "pair": pair, "bars": len(bars),
            "fetched": fetched, "csv": str(out_csv),
            "first_bar": bars[0][0], "last_bar": bars[-1][0]}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--max-minutes", type=float, default=8.0)
    ap.add_argument("--sleep", type=float, default=0.05)
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--retry-failed", action="store_true",
                    help="re-fetch hours whose 5 retry attempts failed")
    ap.add_argument("--start", default=DEFAULT_START)
    ap.add_argument("--end", default=DEFAULT_END)
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR))
    args = ap.parse_args()

    start, end = parse_utc(args.start), parse_utc(args.end)
    out_dir = Path(args.out_dir)
    state_dir = out_dir / ".state"
    if not args.dry_run:
        out_dir.mkdir(parents=True, exist_ok=True)
        state_dir.mkdir(parents=True, exist_ok=True)

    log_path = out_dir / "fetch-log.json"
    log = {"started_utc": datetime.now(timezone.utc).isoformat(),
           "window_utc": [start.isoformat(), end.isoformat()],
           "dry_run": args.dry_run, "jobs": []}
    if log_path.exists():
        log = json.loads(log_path.read_text())

    session = requests.Session()
    budget_end = time.time() + args.max_minutes * 60
    rc = 0
    for pair in PAIRS:
        res = process_pair(session, pair, start, end, out_dir,
                           state_dir, args.sleep, budget_end,
                           args.dry_run, workers=args.workers,
                           retry_failed=args.retry_failed)
        log["jobs"].append(res)
        print(f"[nov {pair}] {res['status']}"
              + (f" bars={res.get('bars')}" if res.get("bars") else ""),
              flush=True)
        if res["status"] in ("failed", "refused", "empty"):
            rc = 2
    log["finished_utc"] = datetime.now(timezone.utc).isoformat()
    if not args.dry_run:
        log_path.write_text(json.dumps(log, indent=1))
        print(f"log -> {log_path}")
    print("next: python3 v2_tm2_november_coverage.py "
          f"--data-dir {out_dir}")
    return rc


if __name__ == "__main__":
    sys.exit(main())
