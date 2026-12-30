#!/usr/bin/env python3
"""IREX-WS4 — admission-challenger replay on the consumed-window corpus.

Investigates the 2026-12-29 USDCAD incident class (doc 30): M1
TREND_CONTINUATION admissions at local micro-rally tops inside a choppy,
low-efficiency grind, admitted despite trained-expert opposition and with
no same-side re-entry guard.

Replay design (doc 30 §7 / doc 32):
  - Corpus: the frozen SPH-001 lifecycle convention (dense per-day 3,
    seed-step 37) on CONSUMED windows only (DEV 2026-10-05..10-31,
    EVAL1 2026-11-02..11-28, EVAL2 2026-11-30..12-24; four pairs).
    The F6B fresh window (2026-12-28+) is NEVER touched.
  - Baseline: policy A (deployed) per-lifecycle exitR from the PINNED
    engine (apg-replay-v2.ts v2.2.0) — identical data, identical costs.
  - Challengers are ADMISSION FILTERS: they skip lifecycles whose
    pre-entry (backward-looking ONLY — no lookahead) features match the
    incident signature. Outcome of a filter = the policy-A outcome of the
    KEPT lifecycles; value of the filter = what the REMOVED set avoided.
  - Features (all computed from candles BEFORE the entry minute):
      eff60    directional efficiency of the last 60 M1 bars
               (|net| / sum of |bar moves|); low = choppy grind
      top10    entry bar's close is the extreme (in entry direction) of
               the trailing 10 closes — the micro-rally-top signature
      ext      (close - mean60) / atr20, signed in entry direction
      recent_same_side  minutes since the previous same-direction
               same-instrument lifecycle entry (re-entry proximity)
  - Challenger grid (calibrate on DEV ONLY, report all cells — no
    cherry-picking; EVAL1/EVAL2 are validation, both consumed windows,
    disclosed):
      CH-HOST(eff, useExt): skip if eff60 < eff AND top10
               [AND ext >= 1.0 when useExt]
      CH-REENTRY(c): skip if recent_same_side <= c minutes
  - Winner preservation is reported for every cell: winners (exitR >= 1R)
    removed by the filter. A filter that removes winners is disqualified
    from selection however negative its avoided-R.

This is EXPLORATORY research on consumed windows. No promotion claim is
made or possible from this study; any production proposal requires a new
pre-registered forward protocol (doc 31 discipline).
"""
from __future__ import annotations

import argparse
import json
import math
from datetime import datetime, timezone
from pathlib import Path

PIP = {'USDJPY': 0.01}


def pip_of(instrument: str) -> float:
    return PIP.get(instrument, 0.0001)


def load_jsonl(path: Path):
    rows = []
    with path.open() as fh:
        for line in fh:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    return rows


def ts(iso: str) -> datetime:
    return datetime.fromisoformat(iso.replace('Z', '+00:00'))


def load_m1_index(data_dir: Path, instrument: str):
    """instrument -> sorted list of (datetime, o, h, l, c) for the window."""
    path = data_dir / f'{instrument}-m1.jsonl'
    bars = []
    for r in load_jsonl(path):
        bars.append((ts(r['openTime']), r['open'], r['high'], r['low'], r['close']))
    bars.sort(key=lambda x: x[0])
    return bars


def features_at(bars, entry_dt, direction):
    """Backward-looking admission features at entry_dt (bars strictly before)."""
    idx = None
    for i, b in enumerate(bars):
        if b[0] >= entry_dt:
            idx = i
            break
    if idx is None or idx < 61:
        return None
    past = bars[idx - 60:idx]  # 60 bars strictly before entry
    closes = [b[4] for b in past]
    entry_close = bars[idx - 1][4]  # the admission decision bar's close
    pip = None  # set below via instrument pip; use absolute moves instead

    # directional efficiency of last 60 bars
    net = closes[-1] - closes[0]
    travel = sum(abs(closes[i] - closes[i - 1]) for i in range(1, len(closes)))
    eff60 = abs(net) / travel if travel > 0 else 0.0

    # micro-rally-top: entry close is the directional extreme of the
    # trailing 10 closes (including itself)
    tail10 = closes[-10:]
    top10 = (entry_close >= max(tail10)) if direction == 'BUY' else (entry_close <= min(tail10))

    # extension vs 60-bar mean in ATR(20) units, signed in entry direction
    mean60 = sum(closes) / len(closes)
    trs = []
    for i in range(len(past) - 20, len(past)):
        h, l = past[i][2], past[i][3]
        pc = past[i - 1][4]
        trs.append(max(h - l, abs(h - pc), abs(l - pc)))
    atr20 = sum(trs) / len(trs) if trs else 0.0
    ext = (entry_close - mean60) / atr20 if atr20 > 0 else 0.0
    if direction == 'SELL':
        ext = -ext

    return {'eff60': eff60, 'top10': bool(top10), 'ext': ext}


def bootstrap_ci(values, iters=10000, seed=12345):
    """Mean + 95% CI via seeded bootstrap (Mulberry32, doc 29 convention)."""
    if not values:
        return float('nan'), float('nan'), float('nan')
    state = seed

    def rnd():
        nonlocal state
        state = (1664525 * state + 1013904223) & 0xFFFFFFFF
        return state / 0xFFFFFFFF

    n = len(values)
    means = []
    for _ in range(iters):
        s = sum(values[int(rnd() * n)] for _ in range(n))
        means.append(s / n)
    means.sort()
    mean = sum(values) / n
    return mean, means[int(0.025 * iters)], means[int(0.975 * iters)]


def evaluate(cohort, lifecycles, outcomes_a, feat, label):
    """Print the challenger grid for one cohort."""
    n_all = len(outcomes_a)
    r_all = [o['exitR'] if o['exitR'] is not None else 0.0 for o in outcomes_a]
    mean_all, lo_all, hi_all = bootstrap_ci(r_all)
    pf_all = pf(r_all)

    def cell(name, keep_mask):
        kept = [r for r, k in zip(r_all, keep_mask) if k]
        removed = [r for r, k in zip(r_all, keep_mask) if not k]
        if not kept or not removed:
            print(f'  {name:28s} kept {len(kept):3d}/{n_all} removed {len(removed):3d} '
                  f'(degenerate)')
            return None
        mean_kept, lo_k, hi_k = bootstrap_ci(kept)
        mean_rem, lo_r, hi_r = bootstrap_ci(removed)
        winners_removed = sum(1 for r in removed if r >= 1.0)
        bigwinners_removed = sum(1 for r in removed if r >= 2.0)
        print(f'  {name:28s} kept {len(kept):3d}/{n_all} '
              f'keptMean {mean_kept:+.4f} [{lo_k:+.4f},{hi_k:+.4f}] '
              f'removedMean {mean_rem:+.4f} [{lo_r:+.4f},{hi_r:+.4f}] '
              f'avoided/removed {sum(removed):+.2f}R '
              f'PF {pf(kept):.3f} W1removed {winners_removed} W2removed {bigwinners_removed}')
        return {
            'cell': name, 'cohort': cohort, 'kept': len(kept), 'total': n_all,
            'keptMeanR': mean_kept, 'keptCI': [lo_k, hi_k],
            'removedMeanR': mean_rem, 'removedCI': [lo_r, hi_r],
            'avoidedTotalR': sum(removed), 'keptPF': pf(kept),
            'winnersRemoved': winners_removed, 'bigWinnersRemoved': bigwinners_removed,
        }

    print(f'\n=== {cohort} ({label}) — policy A baseline: n={n_all} '
          f'meanR {mean_all:+.4f} [{lo_all:+.4f},{hi_all:+.4f}] PF {pf_all:.3f} ===')
    results = []
    ids = [o.get('lifecycleId') for o in outcomes_a]
    keep_all = [True] * n_all

    # CH-HOST grid
    route_by_id = {l['lifecycleId']: l.get('strategyRoute') for l in lifecycles}
    for eff in (0.15, 0.20, 0.25, 0.30):
        for use_ext in (False, True):
            mask = []
            for o in outcomes_a:
                f = feat.get(o.get('lifecycleId'))
                if f is None:
                    mask.append(True)
                    continue
                skip = f['eff60'] < eff and f['top10'] and ((not use_ext) or f['ext'] >= 1.0)
                mask.append(not skip)
            name = f'CH-HOST(eff<{eff:.2f}{",ext>=1" if use_ext else ""})'
            r = cell(name, mask)
            if r:
                results.append(r)

    # PRIMARY pre-specified challenger — the exact 2026-12-29 incident
    # signature, route-conditioned (doc 30 §7a): skip only
    # TREND_CONTINUATION admissions whose entry bar is the directional
    # 10-bar extreme inside a low-efficiency 60-minute grind.
    # CONFIRMED_REVERSAL and all other routes are untouched.
    for eff in (0.20, 0.25):
        mask = []
        for o in outcomes_a:
            f = feat.get(o.get('lifecycleId'))
            route = route_by_id.get(o.get('lifecycleId'))
            if f is None or route != 'TREND_CONTINUATION':
                mask.append(True)
                continue
            skip = f['eff60'] < eff and f['top10']
            mask.append(not skip)
        name = f'CH-INCIDENT(eff<{eff:.2f},TC-only)'
        r = cell(name, mask)
        if r:
            results.append(r)

    # unconditioned rally-top challenger (no efficiency term)
    mask = []
    for o in outcomes_a:
        f = feat.get(o.get('lifecycleId'))
        if f is None:
            mask.append(True)
            continue
        mask.append(not f['top10'])
    r = cell('CH-TOP10(any-eff)', mask)
    if r:
        results.append(r)

    # CH-REENTRY grid
    for c in (30, 60, 120, 240):
        mask = []
        for o in outcomes_a:
            f = feat.get(o.get('lifecycleId'))
            if f is None or f.get('recent_same_side') is None:
                mask.append(True)
                continue
            mask.append(f['recent_same_side'] > c)
        r = cell(f'CH-REENTRY(cool={c}m)', mask)
        if r:
            results.append(r)

    # honest all-kept sanity cell
    cell('NO-FILTER (sanity)', keep_all)
    return results


def pf(rs):
    wins = [r for r in rs if r > 0]
    losses = [r for r in rs if r <= 0]
    gw = sum(wins)
    gl = abs(sum(losses))
    return (gw / gl) if gl > 0 else float('inf')


def main():
    ap = argparse.ArgumentParser(description='WS4 admission-challenger replay')
    ap.add_argument('--cohort', required=True)
    ap.add_argument('--lifecycles', required=True)
    ap.add_argument('--outcomes', required=True, help='engine dump-outcomes JSONL (policy A rows filtered here)')
    ap.add_argument('--data-dir', required=True, help='corpus dir with {PAIR}-m1.jsonl')
    ap.add_argument('--out-json', default=None)
    args = ap.parse_args()

    lifecycles = load_jsonl(Path(args.lifecycles))
    outcomes = [o for o in load_jsonl(Path(args.outcomes)) if o.get('policy') == 'A']

    m1 = {}
    for instrument in sorted({l['instrument'] for l in lifecycles}):
        m1[instrument] = load_m1_index(Path(args.data_dir), instrument)

    # re-entry proximity: minutes since previous same-direction entry (same instrument)
    entries = {}
    for l in lifecycles:
        entries.setdefault((l['instrument'], l['direction']), []).append(ts(l['openedAtISO']))
    for k in entries:
        entries[k].sort()

    feat = {}
    for l in lifecycles:
        lid = l['lifecycleId']
        f = features_at(m1[l['instrument']], ts(l['openedAtISO']), l['direction'])
        if f is None:
            continue
        # same-side re-entry proximity (binary search on sorted entries)
        same = entries.get((l['instrument'], l['direction']), [])
        et = ts(l['openedAtISO'])
        prev = None
        for t in same:
            if t >= et:
                break
            prev = t
        f['recent_same_side'] = ((et - prev).total_seconds() / 60.0) if prev else None
        feat[lid] = f

    matched = sum(1 for o in outcomes if o.get('lifecycleId') in feat)
    print(f'{args.cohort}: {len(lifecycles)} lifecycles, {len(outcomes)} policy-A outcomes, '
          f'{matched} feature-matched')
    results = evaluate(args.cohort, lifecycles, outcomes, feat, args.cohort)
    if args.out_json:
        Path(args.out_json).write_text(json.dumps({
            'cohort': args.cohort,
            'baseline': {'n': len(outcomes)},
            'cells': results,
        }, indent=1))


if __name__ == '__main__':
    main()
