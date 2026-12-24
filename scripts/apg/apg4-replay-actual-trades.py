#!/usr/bin/env python3
"""IREX-APG-004 §2 — actual-trade replay wrapper (OPERATOR-SIDE, after the
read-only export runs on the production VPS).

Takes the actual-lifecycles JSONL produced by
scripts/apg/apg4-actual-trade-replay-export.sql, replays the APG-004
mechanism set over the REAL trade paths (DEMO and LIVE split separately),
and reports how much additional net profit each protection mechanism could
realistically have preserved vs the production exits — in R and in account
currency (allocation-authoritative initial risk).

Usage:
  python3 scripts/apg/apg4-replay-actual-trades.py \\
    --input /tmp/apg4-actual-lifecycles.jsonl \\
    --out-dir /tmp/apg4-actual-results \\
    --repo /path/to/irexpro

No production access happens here: this script only reads the exported file.
"""
from __future__ import annotations

import argparse
import json
import math
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

MECHANISMS = ['A', 'C15', 'C15R', 'F1C', 'F2A', 'F3A', 'F6B']
MECHANISM_NAMES = {
    'A': 'Existing production exits (deployed profit-lock ladder)',
    'C15': 'C15 fixed 1.5×ATR trailing protection',
    'C15R': 'Adaptive trailing protection (regime-adaptive k)',
    'F1C': 'Break-even protection adjusted for execution costs',
    'F2A': 'Hybrid momentum and ATR protection',
    'F3A': 'Peak-profit retention protection',
    'F6B': 'C15 with 3-bar pullback confirmation (APG-004 post-hoc challenger)',
}


def run_engine(input_path: Path, summary_path: Path, outcomes_path: Path, repo: Path) -> None:
    api = repo / 'apps/api'
    cmd = [
        'npx', 'ts-node', '--transpile-only', '-O', '{"module":"commonjs"}',
        'scripts/apg-replay-v2.ts',
        '--input', str(input_path),
        '--summary', str(summary_path),
        '--dump-outcomes', str(outcomes_path),
        '--policies', ','.join(MECHANISMS),
        '--c15r-map', str(repo / 'artifacts/apg/models/c15r/frozen-k-map.json'),
    ]
    print(f'$ {" ".join(cmd)}', file=sys.stderr)
    proc = subprocess.run(cmd, cwd=api, capture_output=True, text=True, timeout=3600)
    if proc.returncode != 0:
        print(proc.stdout[-4000:], file=sys.stderr)
        print(proc.stderr[-4000:], file=sys.stderr)
        raise SystemExit('replay engine failed')


def analyse(outcomes_path: Path, lifecycles: list[dict], label: str) -> dict:
    by_policy: dict[str, dict[str, dict]] = defaultdict(dict)
    with outcomes_path.open() as fh:
        for line in fh:
            row = json.loads(line)
            by_policy[row['policy']][row['lifecycleId']] = row
    risk_by_id = {lc['lifecycleId']: lc.get('initialRiskPnl') for lc in lifecycles}
    base = by_policy['A']
    result = {'accountType': label, 'n': len(lifecycles), 'mechanisms': {}}
    for pol in MECHANISMS:
        rows = list(by_policy[pol].values())
        rs = [r['exitR'] or 0.0 for r in rows]
        m = {
            'name': MECHANISM_NAMES[pol],
            'meanR': round(sum(rs) / len(rs), 4) if rs else None,
            'netR': round(sum(rs), 2),
        }
        # Currency: sum over lifecycles of exitR * initialRisk (skip unknowns)
        net_ccy = sum((r['exitR'] or 0.0) * (risk_by_id.get(r['lifecycleId']) or 0.0) for r in rows
                      if risk_by_id.get(r['lifecycleId']))
        m['netAccountCurrency'] = round(net_ccy, 2)
        m['lifecyclesWithKnownRisk'] = sum(1 for r in rows if risk_by_id.get(r['lifecycleId']))
        if pol != 'A':
            benefits_r, benefits_ccy = [], []
            rescued = sacrificed = 0
            for lid, arow in base.items():
                prow = by_policy[pol].get(lid)
                if not prow:
                    continue
                b = (prow['exitR'] or 0.0) - (arow['exitR'] or 0.0)
                benefits_r.append(b)
                if b > 1e-9:
                    rescued += 1
                elif b < -1e-9:
                    sacrificed += 1
                risk = risk_by_id.get(lid)
                if risk:
                    benefits_ccy.append(b * risk)
            m['netBenefitVsProductionR'] = round(sum(benefits_r), 2)
            m['meanBenefitVsProductionR'] = round(sum(benefits_r) / len(benefits_r), 4) if benefits_r else None
            m['netBenefitVsProductionAccountCurrency'] = round(sum(benefits_ccy), 2)
            m['rescued'] = rescued
            m['sacrificed'] = sacrificed
        result['mechanisms'][pol] = m
    return result


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument('--input', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--repo', default='.')
    args = ap.parse_args()

    src = Path(args.input)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    repo = Path(args.repo).resolve()

    lifecycles = [json.loads(l) for l in src.open() if l.strip()]
    if not lifecycles:
        print('export file is empty — run the SQL export first', file=sys.stderr)
        return 1

    by_account: dict[str, list[dict]] = defaultdict(list)
    for lc in lifecycles:
        by_account[lc.get('accountType', 'DEMO')].append(lc)

    report: dict = {
        'irex': 'IREX-APG-004 §2 — actual iRexPro trade replay',
        'source': str(src),
        'sourceSha256': None,
        'engineVersion': 'apg-replay-v2 >= 2.2.0',
        'note': 'R = allocation-authoritative initial risk; account-currency figures sum only trades with provable initial risk; execution costs use the engine research cost model — replace with broker-actual costs when replaying for final acceptance',
    }
    import hashlib
    h = hashlib.sha256(src.read_bytes()).hexdigest()
    report['sourceSha256'] = h

    for account_type, lcs in sorted(by_account.items()):
        part = out_dir / f'actual-{account_type.lower()}-lifecycles.jsonl'
        with part.open('w') as fh:
            for lc in lcs:
                fh.write(json.dumps(lc) + '\n')
        summary = out_dir / f'actual-{account_type.lower()}-summary.json'
        outcomes = out_dir / f'actual-{account_type.lower()}-outcomes.jsonl'
        run_engine(part, summary, outcomes, repo)
        report[account_type] = analyse(outcomes, lcs, account_type)

    out = out_dir / 'actual-trade-replay-report.json'
    out.write_text(json.dumps(report, indent=2) + '\n')
    print(json.dumps({k: v for k, v in report.items() if k in ('DEMO', 'LIVE')}, indent=2))
    print(f'\nreport -> {out}')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
