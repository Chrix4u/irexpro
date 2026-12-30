#!/usr/bin/env python3
"""IREX-SPH-001 — fetch CONSUMED-window M1 candle data (fast day files).

The SPH-001 study runs on CONSUMED research windows ONLY (2026-10-05 ..
2026-12-24; every prior APG/ATI study window is labeled consumed in the
window inventory). The F6B fresh window (2026-12-28+) is NEVER touched.

Transport: Dukascopy public datafeed DAY-level M1 candle files
(BID_candles_min_1.bi5, one LZMA request per pair-day instead of 24 hourly
tick files) — the same public source as the frozen fetcher
(ati1-r3-fetch-fresh.py), at day granularity. Records decode as
big-endian (u32 seconds-from-day-start, u32 open, u32 close, u32 low,
u32 high at 10^digits scaling, f32 volume) — Dukascopy's documented candle
record layout. Output rows are identical to the frozen fetcher's
{"openTime": ISO, "open", "high", "low", "close"} JSONL so
build-replay-lifecycles.py consumes them unchanged.

Differences vs the frozen fetcher (documented for doc 29): the frozen
protocol decodes hourly BID tick files to M1 (doc 19 §2); this script reads
the source's native BID M1 candles for already-consumed windows. Prices are
bid-based in both; the candle file rounds to 1e5/1e3 scaling. Nothing here
is used for, or compares against, the frozen F6B qualification.

Resume support: fetched day fragments persist under <out>/raw/<PAIR>/days/
and are reused as-is after any interruption (sandbox recycle, network drop)
— an interrupted window continues instead of restarting.

Usage:
  python3 scripts/apg/sph001-fetch-m1.py --from 2026-10-05 --to 2026-10-31 \
      --out-dir /home/z/my-project/scripts/sph-data/dev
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
RECORD = struct.Struct('>IIIIIf')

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


def day_url(pair: str, day: datetime) -> str:
    return (f'{BASE}/{pair}/{day.year:04d}/{day.month - 1:02d}/'
            f'{day.day:02d}/BID_candles_min_1.bi5')


def fetch_day(pair: str, day: datetime, digits: int):
    """Returns (day, status, rows) where rows are M1 OHLC dicts."""
    url = day_url(pair, day)
    client = get_client()
    for attempt in range(6):
        try:
            resp = client.get(url)
            if resp.status_code == 200 and resp.content[:1] != b'{':
                rows = []
                payload = resp.content
                if not payload:
                    return day, 'empty', []
                data = lzma.decompress(payload)
                scale = 10 ** digits
                for off in range(0, len(data) - RECORD.size + 1, RECORD.size):
                    secs, o, c, l, h, _v = RECORD.unpack_from(data, off)
                    minute = secs // 60
                    if minute >= 1440:
                        continue
                    if o == 0 or h == 0 or l == 0:
                        continue  # no-trading minute (weekend edge)
                    rows.append({
                        'openTime': f"{day.strftime('%Y-%m-%dT')}{minute // 60:02d}:{minute % 60:02d}:00Z",
                        'open': o / scale,
                        'high': h / scale,
                        'low': l / scale,
                        'close': c / scale,
                    })
                return day, 'ok', rows
            if resp.status_code in (404, 204):
                return day, 'missing', []
            if resp.status_code == 429 or resp.content[:1] == b'{':
                time.sleep(min(30.0, 2.0 * (2 ** attempt)))
                continue
            time.sleep(min(10.0, 1.0 * (2 ** attempt)))
        except Exception:
            time.sleep(min(12.0, 1.0 * (2 ** attempt)))
    return day, 'error', []


def run_pair(pair: str, digits: int, out_dir: Path, start: datetime, end: datetime,
             workers: int = 3):
    days_dir = out_dir / 'raw' / pair / 'days'
    days_dir.mkdir(parents=True, exist_ok=True)
    rows = []
    errors = 0
    days = []
    d = start
    while d < end:
        days.append(d)
        d += timedelta(days=1)

    def fragment(day: datetime) -> Path:
        return days_dir / f"{day.strftime('%Y%m%d')}.jsonl"

    # Resume: previously fetched day fragments are reused as-is.
    todo = []
    for day in days:
        frag = fragment(day)
        if frag.exists():
            with frag.open('r', encoding='utf-8') as fh:
                for line in fh:
                    line = line.strip()
                    if line:
                        rows.append(json.loads(line))
        else:
            todo.append(day)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {pool.submit(fetch_day, pair, day, digits): day for day in todo}
        for fut in as_completed(futures):
            day, status, day_rows = fut.result()
            if status == 'error':
                errors += 1
                continue
            if status == 'missing' or not day_rows:
                fragment(day).write_text('')  # do not refetch a missing day
                continue
            with fragment(day).open('w', encoding='utf-8') as fh:
                for r in day_rows:
                    fh.write(json.dumps(r) + '\n')
            rows.extend(day_rows)
    rows.sort(key=lambda r: r['openTime'])
    out = out_dir / f'{pair}-m1.jsonl'
    with out.open('w') as fh:
        for r in rows:
            fh.write(json.dumps(r) + '\n')
    return len(rows), errors


def main():
    ap = argparse.ArgumentParser(description='SPH-001 consumed-window M1 day-file fetcher')
    ap.add_argument('--from', dest='from_date', required=True)
    ap.add_argument('--to', dest='to_date', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--pair', default=None)
    args = ap.parse_args()

    start = datetime.fromisoformat(args.from_date).replace(tzinfo=timezone.utc)
    end = datetime.fromisoformat(args.to_date).replace(tzinfo=timezone.utc)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    pairs = {args.pair: PAIRS[args.pair]} if args.pair else PAIRS
    for pair, digits in pairs.items():
        t0 = time.time()
        n, errors = run_pair(pair, digits, out_dir, start, end)
        print(f'{pair}: {n} M1 rows ({errors} day errors) in {time.time() - t0:.0f}s',
              flush=True)


if __name__ == '__main__':
    main()
