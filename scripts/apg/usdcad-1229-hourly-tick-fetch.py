#!/usr/bin/env python3
"""Hourly USDCAD BID-tick fetch -> M1 for the WS3 post-mortem (2026-12-29).

The Dukascopy DAY file for 2026-12-29 is not published until the UTC day
completes, so this uses the frozen protocol's per-hour tick endpoint
(services/ai-engine collect_dukascopy: {HH}h_ticks.bi5, record >IIIff =
ms_offset, ask, bid, ask_vol, bid_vol) and aggregates BID prices to M1
OHLC — the same bid-based shape as scripts/apg/sph001-fetch-m1.py.
Patient backoff on 429; recent-hour publication lag is expected.
"""
import json
import lzma
import struct
import time
from datetime import datetime, timedelta, timezone

import httpx

RECORD = struct.Struct('>IIIff')
BASE = 'https://datafeed.dukascopy.com/datafeed'
DIGITS = 5
OUT = '/home/z/my-project/scripts/sph-data/usdcad-postmortem/hourly-ticks-20261229.jsonl'

client = httpx.Client(
    timeout=60, follow_redirects=True, http2=True,
    headers={'User-Agent': 'iRexPro-Research/1.0', 'Accept': '*/*'})

rows = []
now = datetime.now(timezone.utc)
for hour in range(24):
    hour_start = datetime(2026, 12, 29, hour, 0, tzinfo=timezone.utc)
    if hour_start + timedelta(hours=1) > now:
        print(f'hour {hour:02d}: not yet complete', flush=True)
        continue
    url = f'{BASE}/USDCAD/2026/11/29/{hour:02d}h_ticks.bi5'
    got = None
    for attempt in range(8):
        try:
            resp = client.get(url)
            if resp.status_code == 200 and resp.content[:1] != b'{':
                got = resp.content
                break
            if resp.status_code in (404, 204):
                got = b'__MISSING__'
                break
            time.sleep(min(45.0, 3.0 * (2 ** attempt)))
        except Exception:
            time.sleep(min(45.0, 3.0 * (2 ** attempt)))
    if got is None:
        print(f'hour {hour:02d}: FAILED after retries', flush=True)
        continue
    if got == b'__MISSING__':
        print(f'hour {hour:02d}: missing', flush=True)
        continue
    if not got:
        print(f'hour {hour:02d}: empty', flush=True)
        continue
    raw = lzma.decompress(got)
    scale = 10 ** DIGITS
    minute_bars = {}
    for offset in range(0, len(raw) - RECORD.size + 1, RECORD.size):
        ms, ask_raw, bid_raw, _av, _bv = RECORD.unpack_from(raw, offset)
        minute = ms // 60_000
        if minute >= 60:
            continue
        bid = bid_raw / scale
        if bid <= 0:
            continue
        bar = minute_bars.setdefault(minute, [bid, bid, bid, bid])
        bar[1] = max(bar[1], bid)
        bar[2] = min(bar[2], bid)
        bar[3] = bid
    for minute, (o, h, l, c) in sorted(minute_bars.items()):
        rows.append({
            'openTime': f'2026-12-29T{hour:02d}:{minute:02d}:00Z',
            'open': o, 'high': h, 'low': l, 'close': c,
        })
    print(f'hour {hour:02d}: {len(minute_bars)} M1 bars', flush=True)
    time.sleep(2.5)

with open(OUT, 'w') as f:
    for r in rows:
        f.write(json.dumps(r) + '\n')
print(f'TOTAL {len(rows)} rows -> {OUT}')
