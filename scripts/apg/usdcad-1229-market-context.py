#!/usr/bin/env python3
"""WS3 — USDCAD 2026-12-29 market-context analysis (public Dukascopy BID data).

Characterizes how hostile the session was to BUY entries: direction, M15/H1
context, per-minute BUY adverse/favorable excursions, M1/M5 alignment.
All figures in pips (USDCAD pip = 0.0001). Observation only — no claims
about the actual production entries beyond the architect-reported facts.
"""
import json

PIP = 0.0001
rows = [json.loads(l) for l in open('/home/z/my-project/scripts/sph-data/usdcad-postmortem/hourly-ticks-20261229.jsonl')]
rows.sort(key=lambda r: r['openTime'])
n = len(rows)
o, h, l, c = rows[0]['open'], max(r['high'] for r in rows), min(r['low'] for r in rows), rows[-1]['close']
print(f'bars={n} window={rows[0]["openTime"]}..{rows[-1]["openTime"]}')
print(f'day open={o:.5f} high={h:.5f} low={l:.5f} last={c:.5f}')
print(f'net change={(c-o)/PIP:+.1f} pips  range={(h-l)/PIP:.1f} pips')
print(f'position of close in range: {(c-l)/(h-l)*100:.0f}%')

# M5 aggregation
m5 = {}
for r in rows:
    key = r['openTime'][:15] + '0'
    b = m5.setdefault(key, {'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close']})
    b['high'] = max(b['high'], r['high']); b['low'] = min(b['low'], r['low']); b['close'] = r['close']
m5_keys = sorted(m5)
print(f'\nM5 bars={len(m5_keys)}')

# M15 + H1 aggregation
m15 = {}
for r in rows:
    key = r['openTime'][:13] + f"{int(r['openTime'][14:16])//15*15:02d}:00Z"
    b = m15.setdefault(key, {'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close']})
    b['high'] = max(b['high'], r['high']); b['low'] = min(b['low'], r['low']); b['close'] = r['close']
h1 = {}
for r in rows:
    key = r['openTime'][:13] + '00:00Z'
    b = h1.setdefault(key, {'open': r['open'], 'high': r['high'], 'low': r['low'], 'close': r['close']})
    b['high'] = max(b['high'], r['high']); b['low'] = min(b['low'], r['low']); b['close'] = r['close']

print('\nH1 candles (UTC): open->close change in pips, direction')
for k in sorted(h1):
    b = h1[k]
    print(f'  {k[11:16]} {b["open"]:.5f}->{b["close"]:.5f} {(b["close"]-b["open"])/PIP:+6.1f} pips  '
          f'range={(b["high"]-b["low"])/PIP:5.1f}')

# M15 swing sequence
print('\nM15 closes sequence (pips vs previous):')
seq = []
prev_k = None
for k in sorted(m15):
    seq.append((k[11:16], (m15[k]['close'] - (m15[prev_k]['close'] if prev_k else m15[k]['open'])) / PIP))
    prev_k = k
up = sum(1 for _, d in seq if d > 0)
print(f'  up M15 bars: {up}/{len(seq)} ({up/len(seq)*100:.0f}%)')

# per-minute hypothetical BUY: adverse/favorable excursion (next 15 and 60 min)
def excursion(i, horizon):
    entry = rows[i]['close']
    fav = max((rows[j]['high'] - entry) / PIP for j in range(i, min(i + horizon, n)))
    adv = min((rows[j]['low'] - entry) / PIP for j in range(i, min(i + horizon, n)))
    return fav, adv

stats15 = [excursion(i, 15) for i in range(n - 15)]
stats60 = [excursion(i, 60) for i in range(n - 60)]
fav15 = [s[0] for s in stats15]; adv15 = [s[1] for s in stats15]
fav60 = [s[0] for s in stats60]; adv60 = [s[1] for s in stats60]

import statistics as st
def q(v, p):
    v2 = sorted(v); return v2[int(p * (len(v2) - 1))]
print('\nHypothetical BUY at every minute close (next 15 min / 60 min):')
print(f'  favorable 15m: median={q(fav15,0.5):.1f} p95={q(fav15,0.95):.1f} pips')
print(f'  adverse   15m: median={q(adv15,0.5):.1f} p5={q(adv15,0.05):.1f} pips')
print(f'  favorable 60m: median={q(fav60,0.5):.1f} p95={q(fav60,0.95):.1f} pips')
print(f'  adverse   60m: median={q(adv60,0.5):.1f} p5={q(adv60,0.05):.1f} pips')

# How many minutes did a BUY never see +2 pips (peak <= ~1.7 pips = $0.12 on 0.01 lot)?
never2_15 = sum(1 for f, _ in stats15 if f < 2.0)
never2_60 = sum(1 for f, _ in stats60 if f < 2.0)
print(f'\n  minutes where a BUY never reached +2.0 pips within 15m: {never2_15}/{len(stats15)} ({never2_15/len(stats15)*100:.0f}%)')
print(f'  minutes where a BUY never reached +2.0 pips within 60m: {never2_60}/{len(stats60)} ({never2_60/len(stats60)*100:.0f}%)')
never1_15 = sum(1 for f, _ in stats15 if f < 1.0)
print(f'  minutes where a BUY never reached +1.0 pip within 15m: {never1_15}/{len(stats15)} ({never1_15/len(stats15)*100:.0f}%)')

# minutes where a BUY hit -7 pips within 60m (the observed loss scale)
hit7_60 = sum(1 for _, a in stats60 if a <= -7.0)
print(f'  minutes where a BUY reached -7.0 pips within 60m: {hit7_60}/{len(stats60)} ({hit7_60/len(stats60)*100:.0f}%)')

# M1/M5 alignment for BUY: last 3 M1 bars all up AND M5(EMA12>EMA26)? approximate with slopes
m5_list = [m5[k]['close'] for k in m5_keys]
def ema(vals, span):
    k = 2 / (span + 1); e = vals[0]; out = [e]
    for v in vals[1:]:
        e = v * k + e * (1 - k); out.append(e)
    return out
e12 = ema(m5_list, 12); e26 = ema(m5_list, 26)
aligned_bars = 0; total_bars = 0
for i in range(30, len(m5_keys)):
    total_bars += 1
    m5_up = e12[i] > e26[i]
    # last 3 M1 bars direction within that M5 bucket region
    base_idx = i * 5
    if base_idx + 2 < n:
        m1s = [rows[base_idx + j]['close'] - rows[base_idx + j]['open'] for j in range(3)]
        m1_up = all(d > 0 for d in m1s)
        if m5_up and m1_up:
            aligned_bars += 1
print(f'\nM1+M5 BUY-aligned minutes (M5 EMA12>EMA26 AND 3 consecutive up M1 bars): {aligned_bars}/{total_bars} M5 bars ({aligned_bars/total_bars*100:.0f}%)')

# adverse excursion for BUYs entered at BUY-aligned minutes
adv_at_aligned = []
for i in range(30, len(m5_keys)):
    base_idx = i * 5
    if base_idx + 2 < n and e12[i] > e26[i]:
        for j in range(3):
            m = base_idx + j
            if m < n - 60:
                _, a = excursion(m, 60)
                adv_at_aligned.append(a)
if adv_at_aligned:
    print(f'  adverse 60m at those entries: median={q(adv_at_aligned,0.5):.1f} p5={q(adv_at_aligned,0.05):.1f} pips; '
          f'{sum(1 for a in adv_at_aligned if a <= -7)/len(adv_at_aligned)*100:.0f}% reached -7 pips')
