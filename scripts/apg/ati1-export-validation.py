#!/usr/bin/env python3
"""IREX-ATI-001 R3 — Actual-trade export validation harness (TEST TOOLING).

Validates the JSONL produced by ati1-actual-trade-forensics-export.sql (and,
with --summary-log, the stderr summary of the same run) against the ground
truth emitted by ati1-export-fixture.py. Checks EXACTLY the review's
validation axes:

  1. trade counts        — exported/skipped totals, per-reason skips,
                           per-account-type counts, window count
  2. timestamps          — strict UTC format, closed >= opened, ASC ordering,
                           post-entry candle timestamps only
  3. realized P&L        — actualRealizedPnl passthrough per lifecycle
  4. commissions         — actualCommission / actualSwap passthrough (incl. NULLs)
  5. candle coverage     — count (incl. LIMIT 240 cap and source filtering for
                           non-contiguous minutes), ordering, OHLC sanity
  6. missing data        — the four skip reasons, out-of-window, non-CLOSED,
                           non-ctrader exclusions; NULL fields where designed
  7. DEMO vs LIVE        — accountType present and correct on EVERY row,
                           cohorts distinguishable in the analyzer sense
  8. JSON integrity      — every line parses; the odd-route regression case
                           (quotes + backslashes in a route value) round-trips
                           byte-exact — the RC-4 COPY-escaping regression guard

APG-006 §2 additions (lifecycle-window regression battery):
  9. window consistency  — EVERY candle (M1 and M5) of EVERY exported row is
                           strictly after opened_at and at or before
                           opened_at+240min (aggregation window == eligibility
                           window, proven from the output itself)
 10. non-empty lifecycle — every exported row has >= 1 M1 candle (an
                           out-of-window quote can never qualify an otherwise
                           empty lifecycle)
 11. boundary timestamps — the +240-minute minute is INSIDE the window
                           (b-incl240: exactly 240 candles, last at +240min);
                           a candle AT opened_at never qualifies a lifecycle
                           and never leaks into an array (b-atopen skipped)
 12. gap handling        — b-gap: mid-window 60-minute data gap preserved
                           (non-contiguous but complete and ordered) and the
                           +300-minute decoy candle is absent
 13. empty lifecycle     — b-empty (zero candle rows) is skipped cleanly as
                           NO_POST_ENTRY_CANDLES

APG-006 §3 additions (enrichment field passthrough):
 14. per-candle bid/ask/spread passthrough where the fixture recorded them
 15. M5 history: count, ordering, window bounds, spread passthrough
 16. entry slippage: requested/fill/signed-slippage passthrough
 17. APG/ATI shadow decision arrays: counts, structure, chronological order

Usage:
  python3 scripts/apg/ati1-export-validation.py \
    --export /tmp/ati1-export-test.jsonl \
    --ground-truth /tmp/ati1-ground-truth.json \
    [--summary-log /tmp/ati1-export-test.stderr] \
    [--compare /tmp/ati1-export-test-mode2.jsonl] \
    [--apg4]   # validate an apg4-actual-trade-replay-export.sql output
               # (shared fields + candle windows; ATI-only fields skipped)

Exits 0 when every check passes; prints a PASS/FAIL line per check group.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from datetime import datetime, timedelta

ISO_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$')
REQUIRED_KEYS = [
    'lifecycleId', 'instrument', 'direction', 'entryPrice', 'stopLoss',
    'takeProfit', 'openedAtISO', 'initialRiskPnl', 'strategyRoute',
    'accountType', 'accountCurrency', 'actualClosePrice', 'actualClosedAtISO',
    'actualRealizedPnl', 'actualCommission', 'actualSwap', 'actualLotSize',
    'closeReason', 'telemetryMfePnl', 'telemetryMaePnl', 'telemetryGiveback',
    'candles',
]
# APG-006 §3 enrichment keys (absent from the APG-004 replay export)
REQUIRED_KEYS_APG006 = REQUIRED_KEYS + [
    'entryRequestedPrice', 'entryFillPrice', 'entrySlippageSigned',
    'candlesM5', 'apgShadowDecisions', 'atiShadowDecisions',
]
# fields present in the APG-004 replay export (subset)
REQUIRED_KEYS_APG4 = [
    'lifecycleId', 'instrument', 'direction', 'entryPrice', 'stopLoss',
    'takeProfit', 'openedAtISO', 'initialRiskPnl', 'strategyRoute',
    'accountType', 'accountCurrency', 'candles',
]


def parse_iso(s: str) -> datetime:
    return datetime.strptime(s, '%Y-%m-%dT%H:%M:%SZ')


def close(a, b, tol=1e-9):
    if a is None or b is None:
        return a is None and b is None
    return abs(float(a) - float(b)) <= tol


class Result:
    def __init__(self):
        self.failures = []
        self.checks = 0

    def check(self, ok: bool, label: str, detail: str = ''):
        self.checks += 1
        if not ok:
            self.failures.append(f'{label}: {detail}')
        return ok

    @property
    def ok(self):
        return not self.failures


def validate(export_path: str, gt_path: str, summary_log: str | None,
             compare_path: str | None, apg4_mode: bool = False) -> Result:
    r = Result()
    gt = json.load(open(gt_path))
    expected = gt['expected']
    trades_by_key = {t['tradeKey']: t for t in gt['trades'].values()}
    exported_gt = {t['lifecycleId']: t for t in gt['trades'].values() if t['exported']}

    rows = []
    with open(export_path) as f:
        for ln, line in enumerate(f, 1):
            if not line.strip():
                continue
            try:
                rows.append(json.loads(line))
            except json.JSONDecodeError as e:
                r.check(False, 'json-integrity', f'line {ln} does not parse: {e}')
    if r.failures:
        return r
    r.check(True, 'json-integrity', f'{len(rows)} lines parse as JSON')

    # 1. trade counts ---------------------------------------------------------
    r.check(len(rows) == expected['exported'], 'trade-counts',
            f'exported {len(rows)} != expected {expected["exported"]}')
    ids = [row['lifecycleId'] for row in rows]
    r.check(len(set(ids)) == len(ids), 'trade-counts', 'duplicate lifecycleIds')
    r.check(set(ids) == set(exported_gt.keys()), 'trade-counts',
            'exported set != ground-truth exportable set '
            f'(missing {set(exported_gt) - set(ids)}, extra {set(ids) - set(exported_gt)})')
    n_demo = sum(1 for row in rows if row['accountType'] == 'DEMO')
    n_live = sum(1 for row in rows if row['accountType'] == 'LIVE')
    r.check(n_demo == expected['exportedDemo'], 'trade-counts',
            f'DEMO {n_demo} != {expected["exportedDemo"]}')
    r.check(n_live == expected['exportedLive'], 'trade-counts',
            f'LIVE {n_live} != {expected["exportedLive"]}')
    for tid, t in gt['trades'].items():
        if t['exported']:
            continue
        r.check(t['lifecycleId'] not in set(ids), 'trade-counts',
                f"excluded trade {t['tradeKey']} ({t['skipReason']}) leaked into export")

    # 2. timestamps + ordering ------------------------------------------------
    opened_list = []
    for row in rows:
        lid = row['lifecycleId']
        t = exported_gt[lid]
        ts_keys = ('openedAtISO',) if apg4_mode else ('openedAtISO', 'actualClosedAtISO')
        for k in ts_keys:
            r.check(bool(ISO_RE.match(row[k])), 'timestamps',
                    f'{lid}: bad ISO format {k}={row[k]!r}')
        o = parse_iso(row['openedAtISO'])
        if not apg4_mode:
            c = parse_iso(row['actualClosedAtISO'])
            r.check(c >= o, 'timestamps', f'{lid}: closed before opened')
            r.check(row['actualClosedAtISO'] == t['closedAtISO'], 'timestamps',
                    f'{lid}: closedAtISO mismatch')
        r.check(row['openedAtISO'] == t['openedAtISO'], 'timestamps',
                f'{lid}: openedAtISO {row["openedAtISO"]} != {t["openedAtISO"]}')
        opened_list.append(o)
    r.check(opened_list == sorted(opened_list), 'timestamps',
            'rows not ordered by openedAt ASC')

    # 3-6. per-row field passthrough + candles --------------------------------
    for row in rows:
        lid = row['lifecycleId']
        t = exported_gt[lid]
        required = REQUIRED_KEYS_APG4 if apg4_mode else REQUIRED_KEYS_APG006
        for k in required:
            r.check(k in row, 'schema', f'{lid}: missing key {k}')
        r.check(row['instrument'] == t['instrument'], 'fields', f'{lid}: instrument')
        r.check(row['direction'] == t['direction'], 'fields', f'{lid}: direction')
        r.check(close(row['entryPrice'], t['entry']), 'fields', f'{lid}: entryPrice')
        r.check(close(row['stopLoss'], t['stop']), 'fields', f'{lid}: stopLoss')
        r.check(close(row['takeProfit'], t['tp']), 'fields', f'{lid}: takeProfit')
        if t['tp'] is None:
            r.check(row['takeProfit'] is None, 'fields', f'{lid}: takeProfit should be null')
        if not apg4_mode:
            r.check(close(row['actualClosePrice'], t['exitPrice']), 'realized-pnl',
                    f'{lid}: actualClosePrice')
            r.check(close(row['actualRealizedPnl'], t['realized']), 'realized-pnl',
                    f'{lid}: actualRealizedPnl')
            r.check(close(row['actualCommission'], t['commission']), 'commissions',
                    f'{lid}: actualCommission')
            r.check(close(row['actualSwap'], t['swap']), 'commissions', f'{lid}: actualSwap')
            r.check(close(row['actualLotSize'], t['lot']), 'fields', f'{lid}: actualLotSize')
            r.check(row['closeReason'] == t['closeReason'], 'fields', f'{lid}: closeReason')
            r.check(row['accountCurrency'] == t['accountCurrency'], 'fields',
                    f'{lid}: accountCurrency')
        r.check(close(row['initialRiskPnl'], t['initialRisk']), 'fields',
                f'{lid}: initialRiskPnl {row["initialRiskPnl"]} != {t["initialRisk"]}')
        r.check(row['strategyRoute'] == t['strategyRoute'], 'fields',
                f'{lid}: strategyRoute {row["strategyRoute"]!r} != {t["strategyRoute"]!r}')

        # 7. DEMO/LIVE distinguishability on every row
        r.check(row['accountType'] in ('DEMO', 'LIVE'), 'demo-live',
                f'{lid}: accountType {row["accountType"]!r} not in DEMO/LIVE')
        r.check(row['accountType'] == t['accountType'], 'demo-live', f'{lid}: accountType')

        # 5. candle coverage
        candles = row['candles'] or []
        r.check(len(candles) == t['candleCount'], 'candles',
                f'{lid}: {len(candles)} candles != expected {t["candleCount"]}'
                f'{" (LIMIT-240 cap case)" if t["candlesRaw"] > 240 else ""}'
                f'{" (mixed-source case)" if t.get("mixedSource") else ""}')
        times = [parse_iso(c['t']) for c in candles]
        r.check(times == sorted(times), 'candles', f'{lid}: candle order not ASC')
        opened = parse_iso(t['openedAtISO'])
        r.check(all(x > opened for x in times), 'candles',
                f'{lid}: candle at/before opened_at')
        # APG-006 §2-9: aggregation window == eligibility window, from output
        r.check(all(x <= opened + timedelta(minutes=240) for x in times), 'window',
                f'{lid}: candle beyond opened_at+240min leaked into the array')
        # APG-006 §2-10: an exported lifecycle is NEVER empty
        r.check(len(candles) >= 1, 'window',
                f'{lid}: exported with an EMPTY candle array — an out-of-window '
                f'quote must not qualify an empty lifecycle')
        for i, c in enumerate(candles):
            o, h, l, cl = c['o'], c['h'], c['l'], c['c']
            r.check(h >= max(o, cl) and l <= min(o, cl) and h >= l, 'candles',
                    f'{lid}[{i}]: OHLC sanity o={o} h={h} l={l} c={cl}')
            # APG-006 §3-14: spread passthrough where the fixture recorded it
            if t.get('candleSpread') is not None:
                r.check(close(c.get('spread'), t['candleSpread'], 1e-9), 'spread',
                        f'{lid}[{i}]: candle spread {c.get("spread")} != '
                        f'{t["candleSpread"]}')
        if candles and not t.get('mixedSource') and not t.get('gapCase'):
            # first candle is exactly opened+1min for contiguous fixtures
            r.check(times[0] == opened + timedelta(minutes=1), 'candles',
                    f'{lid}: first candle not at opened+1min')

        # APG-006 §2-11: inclusive +240-minute boundary (b-incl240)
        if t.get('boundaryCase') == 'inclusive240':
            r.check(len(candles) == 240, 'window-boundary',
                    f'{lid}: boundary case must export exactly 240 candles, '
                    f'got {len(candles)}')
            r.check(times[-1] == opened + timedelta(minutes=240),
                    'window-boundary',
                    f'{lid}: last candle {times[-1]} != opened+240min '
                    f'(the boundary minute is IN-window)')

        # APG-006 §2-12: mid-window gap preserved + far-future decoy absent
        if t.get('gapCase'):
            deltas = [(b - a).total_seconds() / 60 for a, b in zip(times, times[1:])]
            r.check(any(d > 1 for d in deltas), 'window-gap',
                    f'{lid}: expected a non-contiguous gap, array is contiguous')
            r.check(max(deltas) == 61.0, 'window-gap',
                    f'{lid}: gap must be exactly 61 minutes (+30 → +91), '
                    f'got {max(deltas)}')
            r.check(all(x <= opened + timedelta(minutes=240) for x in times),
                    'window-gap', f'{lid}: +300min decoy candle leaked')

        # APG-006 §3-15: M5 history
        if not apg4_mode:
            m5 = row.get('candlesM5') or []
            r.check(len(m5) == t.get('m5CandleCount', 0), 'm5-history',
                    f'{lid}: {len(m5)} M5 candles != expected '
                    f'{t.get("m5CandleCount", 0)}')
            m5_times = [parse_iso(c['t']) for c in m5]
            r.check(m5_times == sorted(m5_times), 'm5-history',
                    f'{lid}: M5 candle order not ASC')
            r.check(all(opened < x <= opened + timedelta(minutes=240)
                        for x in m5_times), 'm5-history',
                    f'{lid}: M5 candle outside (opened, opened+240min]')
            for i, c in enumerate(m5):
                r.check(c['h'] >= max(c['o'], c['c']) and c['l'] <= min(c['o'], c['c']),
                        'm5-history', f'{lid}[{i}]: M5 OHLC sanity')
                if t.get('candleSpread') is not None:
                    r.check(close(c.get('spread'), t['candleSpread'], 1e-9),
                            'm5-history', f'{lid}[{i}]: M5 spread passthrough')

            # APG-006 §3-16: entry slippage passthrough
            r.check(close(row.get('entryRequestedPrice'), t.get('requestedEntry')),
                    'slippage', f'{lid}: entryRequestedPrice')
            r.check(close(row.get('entryFillPrice'), t.get('fillPrice')),
                    'slippage', f'{lid}: entryFillPrice')
            r.check(close(row.get('entrySlippageSigned'), t.get('slippageSigned')),
                    'slippage',
                    f'{lid}: entrySlippageSigned {row.get("entrySlippageSigned")} '
                    f'!= {t.get("slippageSigned")}')

            # APG-006 §3-17: APG/ATI shadow decision arrays
            apg_sh = row.get('apgShadowDecisions')
            ati_sh = row.get('atiShadowDecisions')
            r.check(isinstance(apg_sh, list) and isinstance(ati_sh, list),
                    'shadow-decisions', f'{lid}: shadow arrays must be lists')
            if isinstance(apg_sh, list):
                r.check(len(apg_sh) == t.get('apgShadowCount', 0),
                        'shadow-decisions',
                        f'{lid}: {len(apg_sh)} APG decisions != '
                        f'{t.get("apgShadowCount", 0)}')
                ticks = [parse_iso(d['tickObservedAtISO']) for d in apg_sh
                         if d.get('tickObservedAtISO')]
                r.check(ticks == sorted(ticks), 'shadow-decisions',
                        f'{lid}: APG decisions not chronological')
                for d in apg_sh:
                    r.check('situationClass' in d and 'selectedAction' in d,
                            'shadow-decisions', f'{lid}: APG decision structure')
            if isinstance(ati_sh, list):
                r.check(len(ati_sh) == t.get('atiShadowCount', 0),
                        'shadow-decisions',
                        f'{lid}: {len(ati_sh)} ATI decisions != '
                        f'{t.get("atiShadowCount", 0)}')
                ticks = [parse_iso(d['tickObservedAtISO']) for d in ati_sh
                         if d.get('tickObservedAtISO')]
                r.check(ticks == sorted(ticks), 'shadow-decisions',
                        f'{lid}: ATI decisions not chronological')
                for d in ati_sh:
                    r.check('family' in d and 'action' in d and 'reason' in d,
                            'shadow-decisions', f'{lid}: ATI decision structure')

    # RC-4 regression guard: odd route value round-trips byte-exact
    odd = expected['oddRouteValue']
    odd_rows = [row for row in rows if row['strategyRoute'] == odd]
    r.check(len(odd_rows) == 1, 'rc4-escaping',
            f'odd-route row count {len(odd_rows)} != 1 (value {odd!r})')

    # summary log -------------------------------------------------------------
    if summary_log:
        text = open(summary_log).read()
        m = re.search(
            r'ATI1-EXPORT-SUMMARY \| '
            r'([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| '
            r'([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| '
            r'([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| '
            r'([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| ([^|\n]+) \| '
            r'([^|\n]+) \| ([^|\n]+)[ \t]*$', text, re.M)
        if not m:
            r.check(False, 'summary', 'could not parse ATI1-EXPORT-SUMMARY row from stderr log')
        else:
            def num(idx):
                return int(m.group(idx).strip())
            r.check(num(3) == expected['closedTradesInWindow'], 'summary',
                    f'closed_in_window {num(3)} != {expected["closedTradesInWindow"]}')
            r.check(num(4) == expected['exported'], 'summary', 'exported count')
            r.check(num(5) == expected['exportedDemo'], 'summary', 'exported_demo')
            r.check(num(6) == expected['exportedLive'], 'summary', 'exported_live')
            r.check(num(7) == expected['skipped'], 'summary', 'skipped count')
            reason_cols = {'NO_ORIGINAL_SL': 8, 'NO_CONFIRMED_CLOSE': 9,
                           'NO_ENTRY_PRICE': 10, 'NO_POST_ENTRY_CANDLES': 11}
            for reason, idx in reason_cols.items():
                want = expected['skipCounts'].get(reason, 0)
                r.check(num(idx) == want, 'summary', f'skip {reason} {num(idx)} != {want}')
            # APG-006: M5 coverage + shadow-evidence coverage columns
            if not apg4_mode:
                m5_counts = sorted(t['m5CandleCount'] for t in exported_gt.values())
                n = len(m5_counts)
                want_median = (m5_counts[n // 2] if n % 2 else
                               (m5_counts[n // 2 - 1] + m5_counts[n // 2]) / 2)
                r.check(num(15) == round(want_median), 'summary',
                        f'median_m5 {num(15)} != {round(want_median)}')
                want_apg = sum(1 for t in exported_gt.values() if t.get('apgShadowCount'))
                want_ati = sum(1 for t in exported_gt.values() if t.get('atiShadowCount'))
                r.check(num(17) == want_apg, 'summary',
                        f'trades_with_apg_shadow {num(17)} != {want_apg}')
                r.check(num(18) == want_ati, 'summary',
                        f'trades_with_ati_shadow {num(18)} != {want_ati}')
            r.check('ATI1-EXPORT-DONE' in text, 'summary', 'completion marker missing')

    # cross-mode byte identity -------------------------------------------------
    if compare_path:
        import hashlib
        h1 = hashlib.sha256(open(export_path, 'rb').read()).hexdigest()
        h2 = hashlib.sha256(open(compare_path, 'rb').read()).hexdigest()
        r.check(h1 == h2, 'cross-mode', f'mode-1/mode-2 outputs differ: {h1[:12]} vs {h2[:12]}')

    return r


def main():
    ap = argparse.ArgumentParser(description='ATI-001 R3 export validation harness')
    ap.add_argument('--export', required=True)
    ap.add_argument('--ground-truth', required=True)
    ap.add_argument('--summary-log')
    ap.add_argument('--compare')
    ap.add_argument('--apg4', action='store_true',
                    help='validate an APG-004 replay export (shared fields + windows)')
    args = ap.parse_args()

    r = validate(args.export, args.ground_truth, args.summary_log, args.compare,
                 apg4_mode=args.apg4)

    groups = ['json-integrity', 'trade-counts', 'timestamps', 'schema', 'fields',
              'realized-pnl', 'commissions', 'candles', 'window',
              'window-boundary', 'window-gap', 'spread', 'm5-history',
              'slippage', 'shadow-decisions', 'demo-live',
              'rc4-escaping', 'summary', 'cross-mode']
    print(f'ATI1-EXPORT-VALIDATION: {r.checks} checks, '
          f'{len(r.failures)} failures')
    seen = set()
    for g in groups:
        fails = [f for f in r.failures if f.startswith(g + ':')]
        total = 1 if g in ('json-integrity', 'rc4-escaping', 'cross-mode') else \
            max(1, len([f for f in r.failures if f.startswith(g + ':')]))
        status = 'PASS' if not fails else 'FAIL'
        if fails:
            print(f'  [{status}] {g}: {len(fails)} failure(s)')
            for f in fails[:10]:
                print(f'      - {f}')
        else:
            print(f'  [{status}] {g}')
        seen.add(g)
    leftover = [f for f in r.failures if f.split(':')[0] not in seen]
    for f in leftover:
        print(f'      - {f}')
    sys.exit(0 if r.ok else 1)


if __name__ == '__main__':
    main()
