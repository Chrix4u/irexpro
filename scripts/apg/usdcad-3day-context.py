#!/usr/bin/env python3
"""WS4 — USDCAD market-context post-mortem, 28-30 Dec 2026 (public BID data).

Extends doc 30's 2026-12-29 method to the full 28-30 Dec window:
  - day-level OHLC summary per day
  - minute-scale hostility to BUYs (favorable/adverse excursion distributions)
  - momentum-BUY minute adversity (3 consecutive up M1 bars -> forward returns)
  - micro-rally-top signature frequency (local high of N-bar window)
  - never-+2-pips clusters (hostile stretches)
Pure market description. NOT an F6B evaluation; no strategy signals; the
F6B fresh-window reservation is unaffected (post-mortem context only, same
disclosure as doc 30 §2).
"""
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE = Path('/home/z/my-project/scripts/sph-data')
POST = BASE / 'usdcad-postmortem'
FORENSIC = BASE / 'usdcad-forensic-20261230'

PIP = 0.0001


def load_rows(path):
    rows = []
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            r = json.loads(line)
            rows.append((r['openTime'], r['open'], r['high'], r['low'], r['close']))
    rows.sort(key=lambda x: x[0])
    return rows


def ts(s):
    return datetime.strptime(s, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)


day_files = {
    '2026-12-28': POST / 'raw/USDCAD/days/20261228.jsonl',
    '2026-12-29': POST / 'hourly-ticks-20261229.jsonl',
    '2026-12-30': FORENSIC / 'usdcad-m1-20261230.jsonl',
}

all_rows = []
for day, path in day_files.items():
    rows = load_rows(path)
    all_rows.extend(rows)
    if not rows:
        print(f'{day}: NO DATA')
        continue
    opens = [r[1] for r in rows]
    highs = [r[2] for r in rows]
    lows = [r[3] for r in rows]
    closes = [r[4] for r in rows]
    print(f'--- {day}: {len(rows)} bars, open {opens[0]:.5f} high {max(highs):.5f} '
          f'low {min(lows):.5f} last {closes[-1]:.5f} | net {(closes[-1]-opens[0])/PIP:+.1f} pips')
    # up-M15 share (proxy: fraction of 15-min windows with net up move)
    up15 = sum(1 for i in range(0, len(rows) - 15, 15) if rows[i + 14][4] > rows[i][1])
    n15 = len(range(0, len(rows) - 15, 15))
    if n15:
        print(f'    up-M15 windows: {up15}/{n15} = {100 * up15 / n15:.0f}%')

# --- minute-scale hostility, pooled and per-day ---
def hostility(rows, label):
    n = len(rows)
    fav15, adv15, fav60, adv60 = [], [], [], []
    never2_15 = never2_60 = 0
    hit7_60 = 0
    for i in range(n):
        close = rows[i][4]
        f15 = a15 = f60 = a60 = 0.0
        seen_f15 = seen_f60 = False
        for j in range(i + 1, min(n, i + 61)):
            hi, lo = rows[j][2], rows[j][3]
            if j - i <= 15:
                f15 = max(f15, (hi - close) / PIP)
                a15 = min(a15, (lo - close) / PIP)
                if (hi - close) / PIP >= 2.0:
                    seen_f15 = True
            f60 = max(f60, (hi - close) / PIP)
            a60 = min(a60, (lo - close) / PIP)
            if (hi - close) / PIP >= 2.0:
                seen_f60 = True
        if i + 15 < n:
            fav15.append(f15)
            adv15.append(a15)
            if not seen_f15:
                never2_15 += 1
        if i + 60 < n:
            fav60.append(f60)
            adv60.append(a60)
            if not seen_f60:
                never2_60 += 1
            if a60 <= -7.0:
                hit7_60 += 1

    def med(x):
        s = sorted(x)
        return s[len(s) // 2] if s else float('nan')

    def pct(x, p):
        s = sorted(x)
        return s[min(len(s) - 1, int(p * len(s)))] if s else float('nan')

    print(f'  [{label}] BUY-at-minute-close, n={len(fav15)} (15m) / {len(fav60)} (60m)')
    print(f'    15m: median fav {med(fav15):+.1f} pips (p95 {pct(fav15, .95):+.1f}), '
          f'median adv {med(adv15):+.1f} (p5 {pct(adv15, .05):+.1f})')
    print(f'    60m: median fav {med(fav60):+.1f}, median adv {med(adv60):+.1f} '
          f'(p5 {pct(adv60, .05):+.1f})')
    print(f'    never +2.0 pips within 15m: {never2_15} ({100 * never2_15 / max(1, len(fav15)):.0f}%) | '
          f'within 60m: {never2_60} ({100 * never2_60 / max(1, len(fav60)):.0f}%)')
    print(f'    reached -7.0 pips within 60m: {hit7_60} ({100 * hit7_60 / max(1, len(fav60)):.0f}%)')


per_day = {}
for day, path in day_files.items():
    per_day[day] = load_rows(path)

print('\n=== Minute-scale BUY hostility per day ===')
for day, rows in per_day.items():
    print(f'--- {day}')
    hostility(rows, day)

# --- momentum-BUY minutes (3 consecutive up M1 bars) and their adversity ---
print('\n=== Momentum-BUY minutes (3 consecutive up M1 closes) ===')
for day, rows in per_day.items():
    n = len(rows)
    mom = []
    for i in range(3, n):
        if (rows[i - 2][4] > rows[i - 3][4] and rows[i - 1][4] > rows[i - 2][4]
                and rows[i][4] > rows[i - 1][4]):
            mom.append(i)
    adv = []
    hit7 = 0
    for i in mom:
        close = rows[i][4]
        a = 0.0
        for j in range(i + 1, min(n, i + 61)):
            a = min(a, (rows[j][3] - close) / PIP)
        adv.append(a)
        if a <= -7.0:
            hit7 += 1
    if adv:
        s = sorted(adv)
        print(f'  {day}: {len(mom)} momentum minutes | median 60m adverse {s[len(s)//2]:+.1f} pips | '
              f'p25 {s[len(s)//4]:+.1f} | hit -7 pips: {hit7} ({100*hit7/len(adv):.0f}%)')

# --- micro-rally-top signature: close is the max of the trailing 10 bars ---
print('\n=== Micro-rally-top signature (close = max of trailing 10-bar closes) ===')
for day, rows in per_day.items():
    n = len(rows)
    tops = []
    for i in range(10, n):
        window = [rows[k][4] for k in range(i - 10, i + 1)]
        if rows[i][4] == max(window) and rows[i][4] > window[0]:
            tops.append(i)
    adv = []
    for i in tops:
        close = rows[i][4]
        a = 0.0
        for j in range(i + 1, min(n, i + 61)):
            a = min(a, (rows[j][3] - close) / PIP)
        adv.append(a)
    if adv:
        s = sorted(adv)
        med = s[len(s) // 2]
        print(f'  {day}: {len(tops)} rally-top closes | median 60m adverse {med:+.1f} pips | '
              f'p25 {s[len(s)//4]:+.1f} | share reaching -7: '
              f'{100 * sum(1 for a in adv if a <= -7) / len(adv):.0f}%')

# --- hostile stretches (never +2 pips in 60m, 3+ consecutive minutes) ---
print('\n=== Hostile stretches (>=5 consecutive never-+2-in-60m minutes) ===')
for day, rows in per_day.items():
    n = len(rows)
    flags = []
    for i in range(n):
        close = rows[i][4]
        seen = False
        for j in range(i + 1, min(n, i + 61)):
            if (rows[j][2] - close) / PIP >= 2.0:
                seen = True
                break
        flags.append(not seen)
    runs = []
    start = None
    for i, f in enumerate(flags):
        if f and start is None:
            start = i
        elif not f and start is not None:
            runs.append((start, i - start))
            start = None
    if start is not None:
        runs.append((start, len(flags) - start))
    runs = [(s, l) for s, l in runs if l >= 5]
    if runs:
        spans = ', '.join(f'{rows[s][0][11:16]}({l}m)' for s, l in runs[:12])
        print(f'  {day}: {len(runs)} stretches >=5m — {spans}')
    else:
        print(f'  {day}: none')
