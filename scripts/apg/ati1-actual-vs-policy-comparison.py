#!/usr/bin/env python3
"""IREX-ATI-001 R3 §4 — ACTUAL-vs-policy counterfactual comparison.

Joins the ACTUAL realized outcome of every exported lifecycle (from
ati-actual-trade-forensics.py per-lifecycle output, realizedSource=ACTUAL_SETTLEMENT_CERTIFIED)
with the counterfactual outcomes of replay policies run on the SAME lifecycles
(apg-replay-v2 --dump-outcomes), and answers the review question directly:

    "would C15, F6B or alternative exit strategies have improved realized
     net returns?"

For each policy (default A, C15, F6B — extend via --policies):
  * paired Δ per lifecycle = policyExitR − actualRealizedR (both net of the
    same per-trade exit-leg cost model)
  * mean Δ with seeded trade-level bootstrap CI95 (n=2000) and day-clustered
    bootstrap CI95 (correlated observations within a trading day)
  * shift matrix: rescued (actual loser → policy winner), sacrificed (actual
    winner → policy loser), unchanged
  * per-account-type split (DEMO / LIVE independently)
  * a conservative summary that never claims causality beyond the harness
    semantics (policy exits fill at next-bar open; barriers at the barrier;
    identical cost model — doc 17/disclosures)

Usage:
  python3 scripts/apg/ati1-actual-vs-policy-comparison.py \
    --per-lifecycle /tmp/forensics/per-lifecycle-forensics.jsonl \
    --policy-outcomes /tmp/apg4-replay-outcomes.jsonl \
    --out-md /tmp/actual-vs-policy.md --out-json /tmp/actual-vs-policy.json \
    [--policies A,C15,F6B]
"""
from __future__ import annotations

import argparse
import json
from collections import defaultdict

BOOTSTRAP_SEED = 20261226
BOOTSTRAP_N = 2000


class Mulberry32:
    def __init__(self, seed: int):
        self.state = seed & 0xFFFFFFFF

    def next_u32(self) -> int:
        self.state = (self.state + 0x6D2B79F5) & 0xFFFFFFFF
        t = self.state
        t = ((t ^ (t >> 15)) * t) & 0xFFFFFFFF
        t = ((t ^ (t >> 7)) * (t | 0x6D2B79F5)) & 0xFFFFFFFF
        return (t ^ (t >> 13)) & 0xFFFFFFFF

    def below(self, n: int) -> int:
        return self.next_u32() % n


def bootstrap(values, seed, cluster=None):
    """Trade-level and (optionally) day-clustered percentile bootstrap CI95."""
    if not values:
        return None, None
    rng = Mulberry32(seed)
    ln = len(values)
    means = []
    for _ in range(BOOTSTRAP_N):
        s = 0.0
        for _ in range(ln):
            s += values[rng.below(ln)]
        means.append(s / ln)
    means.sort()
    trade_ci = [means[int(0.025 * BOOTSTRAP_N)], means[int(0.975 * BOOTSTRAP_N) - 1]]

    day_ci = None
    if cluster:
        # day-clustered: resample days, keep all trades within a day
        rng2 = Mulberry32(seed + 7)
        by_day = defaultdict(list)
        for v, d in zip(values, cluster):
            by_day[d].append(v)
        days = list(by_day.values())
        k = len(days)
        if k >= 2:
            dmeans = []
            for _ in range(BOOTSTRAP_N):
                idx = [rng2.below(k) for _ in range(k)]
                pooled = [v for i in idx for v in days[i]]
                dmeans.append(sum(pooled) / len(pooled))
            dmeans.sort()
            day_ci = [dmeans[int(0.025 * BOOTSTRAP_N)], dmeans[int(0.975 * BOOTSTRAP_N) - 1]]
    return trade_ci, day_ci


def day_of(iso: str) -> str:
    return (iso or '')[:10]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--per-lifecycle', required=True,
                    help='per-lifecycle-forensics.jsonl (analyzer output)')
    ap.add_argument('--policy-outcomes', required=True,
                    help='apg-replay-v2 --dump-outcomes JSONL on the SAME lifecycles')
    ap.add_argument('--out-md', required=True)
    ap.add_argument('--out-json', required=True)
    ap.add_argument('--policies', default='A,C15,F6B')
    args = ap.parse_args()
    policies = [p.strip().upper() for p in args.policies.split(',') if p.strip()]

    actual = {}
    account = {}
    with open(args.per_lifecycle) as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            actual[r['lifecycleId']] = r
            account[r['lifecycleId']] = r.get('accountType', 'DEMO')

    pol_rows = defaultdict(dict)
    with open(args.policy_outcomes) as f:
        for line in f:
            if not line.strip():
                continue
            r = json.loads(line)
            if r.get('policy') in policies and r.get('exitR') is not None:
                pol_rows[r['policy']][r['lifecycleId']] = r

    report = {'policies': {}, 'notes': {
        'semantics': ('policy exits fill at next-bar open; barriers at the barrier; '
                      'identical cost model as the analyzer (exit leg on every exit)'),
        'seed': BOOTSTRAP_SEED, 'bootstrapN': BOOTSTRAP_N}}
    md = ['# IREX-ATI-001 — Settlement-certified ACTUAL vs counterfactual exit policies',
          '',
          f'Input lifecycles: {len(actual)} (per-lifecycle forensics, ACTUAL realized) · '
          f'policies: {", ".join(policies)}',
          '']

    for pol in policies:
        rows = pol_rows.get(pol, {})
        pairs_all, days_all = [], []
        rescued = sacrificed = unchanged = 0
        per_acct = {'DEMO': [], 'LIVE': []}
        for lid, a in actual.items():
            if lid not in rows:
                continue
            p = rows[lid]
            a_r = a.get('realizedNetR')
            if a_r is None or a.get('realizedSource') != 'ACTUAL_SETTLEMENT_CERTIFIED':
                continue
            delta = p['exitR'] - a_r
            pairs_all.append(delta)
            days_all.append(day_of(a.get('openedAtISO') or ''))
            per_acct[account[lid]].append(delta)
            if a_r <= 0 and p['exitR'] > 0:
                rescued += 1
            elif a_r > 0 and p['exitR'] <= 0:
                sacrificed += 1
            else:
                unchanged += 1

        if not pairs_all:
            md.append(f'## {pol}\n\n(no independently settlement-certified comparable rows)\n')
            continue
        trade_ci, day_ci = bootstrap(pairs_all, BOOTSTRAP_SEED + hash(pol) % 100000, days_all)
        mean = sum(pairs_all) / len(pairs_all)
        entry = {
            'n': len(pairs_all), 'meanDeltaR': round(mean, 4),
            'tradeCi95': [round(x, 4) for x in trade_ci],
            'dayClusteredCi95': [round(x, 4) for x in day_ci] if day_ci else None,
            'rescuedActualLosers': rescued, 'sacrificedActualWinners': sacrificed,
            'unchanged': unchanged,
            'byAccountType': {k: {'n': len(v), 'meanDeltaR': round(sum(v) / len(v), 4)}
                              for k, v in per_acct.items() if v},
        }
        report['policies'][pol] = entry
        md += [f'## {pol}', '',
               f'- n = {entry["n"]} paired lifecycles',
               f'- **mean Δ vs ACTUAL = {mean:+.3f}R/trade** '
               f'(trade CI95 [{trade_ci[0]:+.3f}, {trade_ci[1]:+.3f}]'
               + (f'; day-clustered CI95 [{day_ci[0]:+.3f}, {day_ci[1]:+.3f}]' if day_ci else '') + ')',
               f'- shift matrix: rescued {rescued} actual losers → policy winners · '
               f'sacrificed {sacrificed} actual winners → policy losers · unchanged {unchanged}',
               f'- DEMO Δ {entry["byAccountType"].get("DEMO", {}).get("meanDeltaR", "—")} · '
               f'LIVE Δ {entry["byAccountType"].get("LIVE", {}).get("meanDeltaR", "—")}',
               '']

    md += ['## Interpretation rules', '',
           '* A positive mean Δ with BOTH CIs excluding zero = the policy would have '
           'improved realized net returns ON THIS COHORT under harness semantics.',
           '* CIs crossing zero = no demonstrable improvement; do not promote on point '
           'estimates.',
           '* These are counterfactual exit comparisons on the exported window only — '
           'they inform the pre-registered qualification protocols and NEVER activate '
           'anything by themselves (SHADOW discipline).']
    report['comparisonStatus'] = 'RESEARCH_COMPARISON' if report['policies'] else 'BLOCKED_NO_CERTIFIED_SETTLEMENT'
    report['interpretationRules'] = [line[2:] for line in md[-6:-1]]

    with open(args.out_md, 'w') as f:
        f.write('\n'.join(md) + '\n')
    with open(args.out_json, 'w') as f:
        json.dump(report, f, indent=2)
    print(f'wrote {args.out_md} and {args.out_json}')
    for pol, e in report['policies'].items():
        print(f'  {pol}: n={e["n"]} meanDelta={e["meanDeltaR"]:+.4f} '
              f'tradeCI=[{e["tradeCi95"][0]:+.3f},{e["tradeCi95"][1]:+.3f}]')


if __name__ == '__main__':
    main()
