#!/usr/bin/env python3
"""IREX-APG-006 §6 — ATI market-state discrimination study (RESEARCH ONLY).

Investigates whether decision-time M1 evidence (plus M5 context aggregated
from the same M1 window) can distinguish the seven §6 states:

  genuine continuation / temporary pullback / trend exhaustion /
  false breakout / range-bound / sudden reversal / low-quality entry

Design discipline:
  * State definitions and rule thresholds are a priori ROUND numbers, fixed
    before any run; the battery is the whole search space.
  * Feature computation is strictly causal: every decision feature at
    checkpoint m uses candles with index <= m only (look-ahead prevention;
    the M5 context bars are aggregated from M1 bars that are fully CLOSED
    at the checkpoint).
  * BUY and SELL evaluated independently; per-instrument breakdowns with
    iid bootstrap CIs; small samples are reported AS small samples.
  * H1/H4 context is NOT AVAILABLE on the research corpora (entry-anchored
    240-minute M1 windows carry no pre-entry history); documented as a
    limitation — the APG-006 enriched actual-trade export (M5 history now,
    H1/H4 as a future extension) is the data path for deeper context.
  * No entry or execution authority is changed; this is analysis of what a
    FUTURE shadow classifier could see, not a deployed model.

Usage:
  python3 scripts/apg/apg006-ati-regime-discrimination.py \
    --corpus LABEL=path.jsonl [--corpus LABEL2=path2.jsonl] \
    --out-dir /tmp/apg006-ati
"""
from __future__ import annotations

import argparse
import json
import random
from collections import defaultdict
from pathlib import Path

PIP = {'EURUSD': 0.0001, 'GBPUSD': 0.0001, 'USDJPY': 0.01, 'AUDUSD': 0.0001,
       'USDCAD': 0.0001, 'USDCHF': 0.0001}

# ── a priori state definitions (R multiples over the 240-minute window) ──────
def label_state(mf_r, ma_r, end_r, min_of_peak, n):
    """Classify the lifecycle path into one of the seven §6 states.

    mf_r/ma_r/end_r: max favorable / max adverse / final R multiples.
    min_of_peak: minute index of the lifecycle peak (argmax of favorable R).
    """
    peak_frac = min_of_peak / max(1, n)
    if mf_r >= 0.6 and ma_r <= -0.8:
        return 'SUDDEN_REVERSAL'
    if mf_r < 0.4 and ma_r <= -0.7:
        return 'FALSE_BREAKOUT'
    if mf_r >= 1.0 and end_r >= 0.5:
        return 'GENUINE_CONTINUATION'
    if mf_r >= 0.4 and min_of_peak <= 15 and end_r <= 0.0:
        return 'TREND_EXHAUSTION'
    if mf_r >= 0.7 and end_r >= 0.3:
        return 'PULLBACK_THEN_CONTINUE'
    if mf_r < 0.6 and ma_r > -0.7:
        return 'RANGE_BOUND'
    if end_r <= -0.5:
        return 'LOW_QUALITY_ENTRY'
    return 'RANGE_BOUND'  # residual: weak both ways


# ── strictly causal decision features at checkpoint m ────────────────────────
def features_at(candles, direction, entry, stop_dist, m):
    """All features use candles[0..m] ONLY (closed M1 bars)."""
    up_to = candles[:m + 1]
    sign = 1 if direction == 'BUY' else -1
    cur = up_to[-1]
    current_r = ((cur['c'] - entry) * sign) / stop_dist

    # M1 momentum: closes with the trend over the last 5 bars
    last5 = up_to[-5:]
    with_trend = sum(1 for a, b in zip(last5, last5[1:])
                     if (b['c'] - a['c']) * sign > 0)
    # M1 streak: consecutive closes with the trend ending at m
    streak = 0
    for a, b in zip(reversed(up_to[:-1]), reversed(up_to[1:])):
        pass
    streak = 0
    for i in range(len(up_to) - 1, 0, -1):
        if (up_to[i]['c'] - up_to[i - 1]['c']) * sign > 0:
            streak += 1
        else:
            break

    # M5 context from the last 5 CLOSED M1 bars (aggregate; fully closed at m)
    m5_o, m5_c = up_to[-5]['o'], cur['c']
    m5_h = max(b['h'] for b in last5)
    m5_l = min(b['l'] for b in last5)
    m5_range = max(1e-12, m5_h - m5_l)
    m5_body = abs(m5_c - m5_o) / m5_range          # 0..1 directional conviction
    m5_dir_with = ((m5_c - m5_o) * sign > 0)

    # ATR(15) and its ratio to the stop distance
    w = up_to[-15:]
    atr = sum(b['h'] - b['l'] for b in w) / max(1, len(w))
    atr_frac = atr / max(1e-12, stop_dist)

    # peak so far (R) for exhaustion detection
    peak = max(((b['h'] if direction == 'BUY' else entry - (entry - b['l']))
                - entry) * sign / stop_dist for b in up_to) if direction == 'BUY' else \
        max((entry - b['l']) / stop_dist for b in up_to)
    peak_r = peak if direction == 'BUY' else max((entry - b['l']) / stop_dist for b in up_to)

    return {
        'currentR': current_r, 'm1Momentum5': with_trend, 'm1Streak': streak,
        'm5BodyRatio': m5_body, 'm5DirWith': m5_dir_with, 'atrFrac': atr_frac,
        'peakR': peak_r, 'givebackFrac': (peak_r - current_r) / peak_r if peak_r > 0.2 else 0.0,
    }


RULES = {
    # a priori round-number decision rules (the whole search space)
    'CONT_MOMENTUM': lambda f: f['m1Momentum5'] >= 3 and f['m5DirWith'] and f['currentR'] > 0,
    'EXH_PEAK_FADE': lambda f: f['peakR'] >= 0.3 and f['givebackFrac'] >= 0.5 and f['m1Streak'] == 0,
    'RANGE_LOW_VOL': lambda f: f['atrFrac'] < 0.10 and f['m5BodyRatio'] < 0.40,
    'CONT_TREND_M5': lambda f: f['m5BodyRatio'] >= 0.60 and f['m5DirWith'],
    'ADVERSE_STACK': lambda f: f['currentR'] < -0.2 and not f['m5DirWith'] and f['m1Momentum5'] <= 1,
}


def boot_rate_ci(hits, n, iters=10000, seed=20261226):
    if n == 0:
        return (0.0, 0.0, 0.0)
    rng = random.Random(seed)
    rates = []
    for _ in range(iters):
        k = sum(hits[rng.randrange(n)] for _ in range(n))
        rates.append(k / n)
    rates.sort()
    return rates[int(iters * 0.025)], rates[int(iters * 0.975)], sum(hits) / n


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--corpus', action='append', required=True,
                    help='LABEL=path.jsonl (repeatable)')
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--checkpoint', type=int, default=15)
    args = ap.parse_args()

    out = Path(args.out_dir)
    out.mkdir(parents=True, exist_ok=True)
    m = args.checkpoint

    rows = []
    skipped = 0
    for spec in args.corpus:
        label, path = spec.split('=', 1)
        for line in open(path):
            if not line.strip():
                continue
            life = json.loads(line)
            candles = life['candles']
            dist = abs(life['entryPrice'] - life['stopLoss'])
            if not candles or dist <= 0:
                skipped += 1
                continue
            sign = 1 if life['direction'] == 'BUY' else -1
            entry = life['entryPrice']
            n = len(candles)
            fav = [((b['h'] - entry) * sign) / dist if life['direction'] == 'BUY'
                   else ((entry - b['l'])) / dist for b in candles]
            mf_r = max(fav)
            adv = [((entry - b['l']) * sign) / dist if life['direction'] == 'BUY'
                   else ((b['h'] - entry)) / dist for b in candles]
            ma_r = min(adv)
            end_r = ((candles[-1]['c'] - entry) * sign) / dist
            peak_min = fav.index(mf_r)
            state = label_state(mf_r, ma_r, end_r, peak_min, n)
            feats = features_at(candles, life['direction'], entry, dist, m)
            rows.append({
                'corpus': label, 'lifecycleId': life.get('lifecycleId'),
                'instrument': life['instrument'], 'direction': life['direction'],
                'state': state, 'mfR': round(mf_r, 3), 'maR': round(ma_r, 3),
                'endR': round(end_r, 3), 'peakMin': peak_min, 'n': n,
                **{k: round(v, 4) if isinstance(v, float) else v for k, v in feats.items()},
            })

    # ── state distribution: per side, per pair ──────────────────────────────
    def dist_table(keyfn):
        t = defaultdict(lambda: defaultdict(int))
        for r in rows:
            t[keyfn(r)][r['state']] += 1
        return {k: dict(sorted(v.items())) for k, v in sorted(t.items())}

    overall = dist_table(lambda r: 'ALL')
    by_side = dist_table(lambda r: r['direction'])
    by_pair = dist_table(lambda r: r['instrument'])
    by_pair_side = dist_table(lambda r: f"{r['instrument']}:{r['direction']}")

    # ── rule hit rates: what each a priori rule predicts and how often right ─
    rule_eval = {}
    for rule, fn in RULES.items():
        fires = [r for r in rows if fn({k: r[k] for k in
                                        ('currentR', 'm1Momentum5', 'm1Streak', 'm5BodyRatio',
                                         'm5DirWith', 'atrFrac', 'peakR', 'givebackFrac')})]
        # outcome the rule is judged against (a priori target per rule)
        if rule.startswith('CONT'):
            target = lambda r: r['mfR'] >= 0.6  # noqa: E731
        elif rule.startswith('EXH'):
            target = lambda r: r['endR'] <= 0.0  # noqa: E731
        elif rule.startswith('RANGE'):
            target = lambda r: r['mfR'] < 0.6 and r['maR'] > -0.7  # noqa: E731
        else:  # ADVERSE_STACK -> predicts the position never recovers to +0.4R
            target = lambda r: r['mfR'] < 0.4  # noqa: E731
        hits = [1 if target(r) else 0 for r in fires]
        lo, hi, rate = boot_rate_ci(hits, len(hits))
        # per-side hit rates
        per_side = {}
        for side in ('BUY', 'SELL'):
            f_side = [r for r in fires if r['direction'] == side]
            h_side = [1 if target(r) else 0 for r in f_side]
            slo, shi, srate = boot_rate_ci(h_side, len(h_side), seed=20261226 + (side == 'SELL'))
            per_side[side] = {'n': len(f_side), 'hitRate': round(srate, 3),
                              'ci95': [round(slo, 3), round(shi, 3)]}
        rule_eval[rule] = {
            'firesOn': len(fires), 'ofTotal': len(rows),
            'hitRate': round(rate, 3), 'ci95': [round(lo, 3), round(hi, 3)],
            'perSide': per_side,
            'firesPerPair': dict(sorted(defaultdict(
                lambda: 0,
                {p: sum(1 for r in fires if r['instrument'] == p)
                 for p in {r['instrument'] for r in rows}}).items())),
        }

    result = {
        'study': 'IREX-APG-006 §6 ATI market-state discrimination (research only)',
        'checkpointMinute': m,
        'lifecycles': len(rows), 'skippedNoSL': skipped,
        'causality': 'features at minute m use candles[0..m] only; M5 aggregated from closed M1 bars',
        'unavailableContext': ['H1', 'H4'],
        'unavailableReason': 'research corpora are entry-anchored 240-minute M1 windows with no pre-entry history; the APG-006 enriched export carries M5 now and can be extended with H1/H4 for actual-trade analysis',
        'stateDefinitions': {
            'GENUINE_CONTINUATION': 'mf>=1.0R and end>=+0.5R',
            'PULLBACK_THEN_CONTINUE': 'mf>=0.7R and end>=+0.3R (not continuation)',
            'TREND_EXHAUSTION': 'peak>=+0.4R within 15min and end<=0',
            'FALSE_BREAKOUT': 'mf<0.4R and ma<=-0.7R',
            'SUDDEN_REVERSAL': 'mf>=0.6R and ma<=-0.8R',
            'RANGE_BOUND': 'mf<0.6R and ma>-0.7R',
            'LOW_QUALITY_ENTRY': 'end<=-0.5R residual',
        },
        'stateDistribution': {'overall': overall['ALL'], 'bySide': by_side,
                              'byPair': by_pair, 'byPairSide': by_pair_side},
        'ruleEvaluation': rule_eval,
    }

    (out / 'ati-regime-discrimination.json').write_text(json.dumps(result, indent=2))
    (out / 'ati-regime-rows.jsonl').write_text(
        '\n'.join(json.dumps(r) for r in rows) + '\n')

    print(f"lifecycles: {len(rows)} (checkpoint m={m}, skipped {skipped} no-SL)")
    print('\nstate distribution (overall):')
    for st, c in sorted(overall['ALL'].items(), key=lambda kv: -kv[1]):
        print(f'  {st:24s} {c:3d}  ({c / len(rows) * 100:.1f}%)')
    print('\nrule evaluation:')
    for rule, ev in rule_eval.items():
        print(f"  {rule:16s} fires {ev['firesOn']:3d}/{len(rows)}  hit {ev['hitRate']:.1%} "
              f"CI95 [{ev['ci95'][0]:.0%},{ev['ci95'][1]:.0%}]  "
              f"BUY {ev['perSide']['BUY']['hitRate']:.0%}(n={ev['perSide']['BUY']['n']}) "
              f"SELL {ev['perSide']['SELL']['hitRate']:.0%}(n={ev['perSide']['SELL']['n']})")
    print(f'\nwritten: {out}/ati-regime-discrimination.json')


if __name__ == '__main__':
    main()
