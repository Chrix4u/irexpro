#!/usr/bin/env python3
"""IREX-ATI-001 R3 / F6B pre-registration — fetch FRESH-window M1 data.

Generalized version of the proven APG-003/APG-004 fetchers
(apg3-fetch-fresh.py / apg4-fetch-final.py): identical Dukascopy public-
datafeed transport, tick decode and M1 midpoint bucketing — only the window
is parameterized. Used ONLY for pre-registered fresh windows that no study
has touched (doc 19); fetched and FROZEN before any replay of the window.

Usage:
  python3 scripts/apg/ati1-r3-fetch-fresh.py --from 2026-12-28 --to 2027-01-04 \
      [--out-dir /home/z/my-project/scripts/replay-data-fresh-r3] [--pair EURUSD]

Output: <out-dir>/<PAIR>-m1.jsonl rows
  {"openTime": "2026-12-28T00:00:00Z", "open":..,"high":..,"low":..,"close":..}
plus the raw .bi5 hour files under <out-dir>/raw/<PAIR>/ (freeze-manifest input).
"""
from __future__ import annotations

import argparse
import json
import lzma
import struct
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx

BASE = 'https://datafeed.dukascopy.com/datafeed'
PAIRS = {
    'EURUSD': 5, 'GBPUSD': 5, 'USDJPY': 3, 'AUDUSD': 5, 'USDCAD': 5, 'USDCHF': 5,
}
RECORD = struct.Struct('>IIIff')

_client = None


def get_client() -> httpx.Client:
    global _client
    if _client is None:
        _client = httpx.Client(
            timeout=60,
            follow_redirects=True,
            http2=True,
            headers={'User-Agent': 'iRexPro-Research/1.0', 'Accept': '*/*'},
        )
    return _client


def hour_url(pair: str, hour: datetime) -> str:
    return (f'{BASE}/{pair}/{hour.year:04d}/{hour.month - 1:02d}/'
            f'{hour.day:02d}/{hour.hour:02d}h_ticks.bi5')


def fetch_one(pair: str, hour: datetime):
    url = hour_url(pair, hour)
    client = get_client()
    for attempt in range(6):
        try:
            r = client.get(url)
            if r.status_code == 404:
                return hour, 'missing', None
            if r.status_code == 200:
                if not r.content:
                    return hour, 'empty', None
                return hour, 'ok', r.content
            transient = r.status_code == 429 or r.status_code >= 500
            if not transient:
                return hour, 'error', None
        except Exception:
            pass
        time.sleep(min(12.0, 1.0 * (2 ** attempt)))
    return hour, 'error', None


def decode(payload: bytes, hour: datetime, digits: int):
    raw = lzma.decompress(payload)
    if len(raw) % RECORD.size != 0:
        raise ValueError('bad payload')
    scale = 10 ** digits
    ticks = []
    prev_ms = -1
    for off in range(0, len(raw), RECORD.size):
        ms, ask, bid, av, bv = RECORD.unpack_from(raw, off)
        if ms >= 3_600_000 or ms < prev_ms:
            raise ValueError('bad tick order')
        prev_ms = ms
        if ask <= 0 or bid <= 0 or ask < bid:
            raise ValueError('bad geometry')
        ticks.append((ms, ask / scale, bid / scale))
    return ticks


def to_m1(ticks, hour: datetime, digits: int):
    buckets = {}
    for ms, ask, bid in ticks:
        minute = hour + timedelta(milliseconds=(ms // 60000) * 60000)
        mid = (ask + bid) / 2.0
        row = buckets.get(minute)
        if row is None:
            buckets[minute] = {'open': mid, 'high': mid, 'low': mid, 'close': mid, 'n': 1}
        else:
            row['high'] = max(row['high'], mid)
            row['low'] = min(row['low'], mid)
            row['close'] = mid
            row['n'] += 1
    return [
        {
            'openTime': m.strftime('%Y-%m-%dT%H:%M:%SZ'),
            'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close'],
        }
        for m, r in sorted(buckets.items())
    ]


def hours(start: datetime, end: datetime):
    h = start
    while h < end:
        if h.weekday() < 5:  # Mon-Fri only
            yield h
        h += timedelta(hours=1)


def run_pair(pair: str, digits: int, out_dir: Path, raw_dir: Path,
             start: datetime, end: datetime, workers: int = 4):
    raw_pair = raw_dir / pair
    raw_pair.mkdir(parents=True, exist_ok=True)
    rows = []
    fetched = 0
    errors = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch_one, pair, h): h for h in hours(start, end)}
        for fut in as_completed(futures):
            hour = futures[fut]
            try:
                _hour, status, payload = fut.result()
            except Exception:
                status, payload = 'error', None
            if status == 'error':
                errors += 1
                continue
            if status in ('missing', 'empty') or payload is None:
                continue
            cache = raw_pair / f"{hour.strftime('%Y%m%d%H')}.bi5"
            if not cache.exists():
                cache.write_bytes(payload)
            fetched += 1
            try:
                bars = to_m1(decode(payload, hour, digits), hour, digits)
                rows.extend(bars)
            except Exception:
                errors += 1
    rows.sort(key=lambda r: r['openTime'])
    out = out_dir / f'{pair}-m1.jsonl'
    with out.open('w') as f:
        for r in rows:
            f.write(json.dumps(r) + '\n')
    return fetched, errors


def main():
    ap = argparse.ArgumentParser(description='IREX-ATI-001 R3 fresh-window M1 fetcher')
    ap.add_argument('--from', dest='from_date', required=True, help='UTC date YYYY-MM-DD (inclusive)')
    ap.add_argument('--to', dest='to_date', required=True, help='UTC date YYYY-MM-DD (exclusive)')
    ap.add_argument('--out-dir', default='/home/z/my-project/scripts/replay-data-fresh-r3')
    ap.add_argument('--pair', default=None, help='fetch a single pair (default: all 6)')
    args = ap.parse_args()

    start = datetime.fromisoformat(args.from_date).replace(tzinfo=timezone.utc)
    end = datetime.fromisoformat(args.to_date).replace(tzinfo=timezone.utc)
    if end <= start:
        raise SystemExit('--to must be after --from')
    out_dir = Path(args.out_dir)
    raw_dir = out_dir / 'raw'
    out_dir.mkdir(parents=True, exist_ok=True)

    for p, d in PAIRS.items():
        if args.pair and p != args.pair:
            continue
        t0 = time.time()
        fetched, errors = run_pair(p, d, out_dir, raw_dir, start, end)
        out = out_dir / f'{p}-m1.jsonl'
        size = out.stat().st_size if out.exists() else 0
        print(f'{p}: {fetched} hours ok, {errors} errors, {size} bytes, '
              f'{time.time() - t0:.0f}s', flush=True)


if __name__ == '__main__':
    main()
