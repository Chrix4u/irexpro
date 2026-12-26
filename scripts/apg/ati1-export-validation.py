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

APG-006 SECURITY-CLOSURE additions (round 2):
 18. pseudonymized identifiers — every lifecycleId is 'actual-' + 64-hex
     HMAC-SHA256(trade_id, salt) and matches the ground truth EXACTLY;
     raw trade/user/connection/intent/allocation/decision uuids (the
     ground-truth identifiersToScrub list) appear NOWHERE in the export file
 19. adversarial scope — the four adversarial trades (another user's
     connection, revoked, expired, soft-deleted) are absent BY PSEUDONYM
 20. scope summary — the stderr summary's scope columns match the ground
     truth (registered/revoked/expired/authorized totals) and the summary's
     trade counts prove the SAME scope restrictions as the export body
     (SC-2: unauthorized trades are not even counted)

Usage:
  python3 scripts/apg/ati1-export-validation.py \
    --export /tmp/ati1-export-test.jsonl \
    --ground-truth /tmp/ati1-ground-truth.json \
    [--summary-log /tmp/ati1-export-test.stderr] \
    [--compare /tmp/ati1-export-test-mode2.jsonl] \
    [--salt ati1-actual-forensics-export] \\   # default; apg4 mode defaults
                                              # to apg4-actual-replay-export
    [--apg4]   # validate an apg4-actual-trade-replay-export.sql output
               # (shared fields + candle windows; ATI-only fields skipped)

Exits 0 when every check passes; prints a PASS/FAIL line per check group.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import json
import re
import sys
from datetime import datetime, timedelta

ISO_RE = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$')
DEFAULT_SALTS = {'ati1': 'ati1-actual-forensics-export',
                 'apg4': 'apg4-actual-replay-export'}
HEX64_RE = re.compile(r'^actual-[0-9a-f]{64}$')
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


def pseudo_lifecycle_id(trade_id: str, salt: str) -> str:
    """The export's pseudonymized lifecycleId (SC-3): HMAC-SHA256(trade_id,
    salt), hex, prefixed. Must match the SQL expression
    'actual-' || encode(hmac(t.id::text, salt, 'sha256'), 'hex')."""
    return 'actual-' + hmac.new(salt.encode(), trade_id.encode(),
                                hashlib.sha256).hexdigest()


def validate(export_path: str, gt_path: str, summary_log: str | None,
             compare_path: str | None, apg4_mode: bool = False,
             salt: str | None = None) -> Result:
    r = Result()
    if salt is None:
        salt = DEFAULT_SALTS['apg4' if apg4_mode else 'ati1']
    gt = json.load(open(gt_path))
    expected = gt['expected']
    trades_by_key = {t['tradeKey']: t for t in gt['trades'].values()}
    # SC-3: ground-truth trades keyed by the EXPECTED PSEUDONYM (computed
    # with the same salt the export used), not by raw lifecycleId.
    exported_gt = {pseudo_lifecycle_id(tid, salt): t
                   for tid, t in gt['trades'].items() if t['exported']}
    all_pseudonyms = {pseudo_lifecycle_id(tid, salt): (tid, t)
                      for tid, t in gt['trades'].items()}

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

    # 18. pseudonymized identifiers (SC-3) -----------------------------------
    raw_export_text = open(export_path, 'rb').read().decode()
    for row in rows:
        r.check(bool(HEX64_RE.match(row['lifecycleId'])), 'pseudonyms',
                f"lifecycleId {row['lifecycleId']!r} is not 'actual-' + 64 hex")
    leaks = [i for i in gt.get('identifiersToScrub', [])
             if i in raw_export_text]
    r.check(not leaks, 'pseudonyms',
            f'{len(leaks)} RAW identifier(s) leaked into the export file: '
            f'{leaks[:5]}')

    # 19. adversarial scope (SC-1/SC-2) ---------------------------------------
    adversarial_keys = expected.get('adversarialTradeKeys', [])
    adversarial_pseudonyms = {
        pseudo_lifecycle_id(tid, salt): t['tradeKey']
        for tid, t in gt['trades'].items()
        if t.get('skipReason') == 'OUT_OF_SCOPE'}
    leaked_adv = [k for k in adversarial_pseudonyms if k in raw_export_text]
    r.check(not leaked_adv, 'adversarial-scope',
            f'{len(leaked_adv)} adversarial (out-of-scope) trade(s) leaked by '
            f'pseudonym: {[adversarial_pseudonyms[k] for k in leaked_adv]}')
    r.check(len(adversarial_pseudonyms) == len(adversarial_keys),
            'adversarial-scope',
            f'ground truth lists {len(adversarial_keys)} adversarial trades '
            f'but {len(adversarial_pseudonyms)} are keyed OUT_OF_SCOPE')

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
        r.check(pseudo_lifecycle_id(tid, salt) not in set(ids), 'trade-counts',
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
        # name-based parsing (robust to the security-closure scope columns and
        # to the ati1/apg4 column differences): zip the header row with the
        # ATI1/APG4-EXPORT-SUMMARY value row.
        header = None
        values = None
        for line in text.splitlines():
            if 'section' in line and 'window_from' in line and '|' in line:
                header = [c.strip() for c in line.split('|')]
            if re.match(r'\s*(ATI1|APG4)-EXPORT-SUMMARY \|', line):
                values = [c.strip() for c in line.split('|')]
        if not header or not values or len(header) != len(values):
            r.check(False, 'summary',
                    f'could not parse the EXPORT-SUMMARY row from stderr log '
                    f'(header={header is not None}, values={values is not None})')
        else:
            cols = dict(zip(header, values))

            def num(col: str, default: int | None = None) -> int:
                if col not in cols:
                    if default is not None:
                        return default
                    r.check(False, 'summary', f'missing column {col!r}')
                    return -1
                return int(cols[col])

            r.check(num('closed_trades_in_window') == expected['closedTradesInWindow'],
                    'summary',
                    f"closed_in_window {num('closed_trades_in_window')} != "
                    f"{expected['closedTradesInWindow']} (unauthorized trades must "
                    f'not even be COUNTED — identical scope restrictions on the '
                    f'summary)')
            r.check(num('exported') == expected['exported'], 'summary', 'exported count')
            r.check(num('exported_demo') == expected['exportedDemo'], 'summary', 'exported_demo')
            r.check(num('exported_live') == expected['exportedLive'], 'summary', 'exported_live')
            r.check(num('skipped') == expected['skipped'], 'summary', 'skipped count')
            # apg4-mode semantics: the APG-004 replay export does not require
            # a confirmed close, so trades the ATI-001 export classifies
            # NO_CONFIRMED_CLOSE classify as NO_POST_ENTRY_CANDLES there.
            want_skips = dict(expected['skipCounts'])
            if apg4_mode:
                want_skips['NO_POST_ENTRY_CANDLES'] = (
                    want_skips.get('NO_POST_ENTRY_CANDLES', 0)
                    + want_skips.pop('NO_CONFIRMED_CLOSE', 0))
                want_skips['NO_CONFIRMED_CLOSE'] = 0
            for reason, col in (('NO_ORIGINAL_SL', 'skip_no_original_sl'),
                                ('NO_CONFIRMED_CLOSE', 'skip_no_confirmed_close'),
                                ('NO_ENTRY_PRICE', 'skip_no_entry_price'),
                                ('NO_POST_ENTRY_CANDLES', 'skip_no_post_entry_candles')):
                if col not in cols:
                    continue
                want = want_skips.get(reason, 0)
                r.check(num(col) == want, 'summary',
                        f'skip {reason} {num(col)} != {want}')
            # APG-006 §3: M5 + shadow coverage columns (ati1 only)
            if not apg4_mode:
                m5_counts = sorted(t['m5CandleCount'] for t in exported_gt.values())
                n = len(m5_counts)
                want_median = (m5_counts[n // 2] if n % 2 else
                               (m5_counts[n // 2 - 1] + m5_counts[n // 2]) / 2)
                r.check(num('median_m5', 0) == round(want_median), 'summary',
                        f"median_m5 {num('median_m5', 0)} != {round(want_median)}")
                want_apg = sum(1 for t in exported_gt.values() if t.get('apgShadowCount'))
                want_ati = sum(1 for t in exported_gt.values() if t.get('atiShadowCount'))
                r.check(num('trades_with_apg_shadow', 0) == want_apg, 'summary',
                        f"trades_with_apg_shadow {num('trades_with_apg_shadow', 0)} != {want_apg}")
                r.check(num('trades_with_ati_shadow', 0) == want_ati, 'summary',
                        f"trades_with_ati_shadow {num('trades_with_ati_shadow', 0)} != {want_ati}")
            # APG-006 security closure: scope columns (SC-2) — the summary
            # documents its own authorization state and it must match the
            # ground truth
            scope = expected.get('scope')
            if scope:
                for col, want in (('scope_registered_total', scope['registeredTotal']),
                                  ('scope_revoked_total', scope['revokedTotal']),
                                  ('scope_expired_total', scope['expiredTotal']),
                                  ('scope_connections', scope['authorizedConnections']),
                                  ('scope_demo', scope['authorizedDemo']),
                                  ('scope_live', scope['authorizedLive'])):
                    r.check(num(col, -1) == want, 'scope-summary',
                            f'{col} {num(col, -1)} != {want}')
            r.check('ATI1-EXPORT-DONE' in text or 'APG4-EXPORT-DONE' in text,
                    'summary', 'completion marker missing')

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
    ap.add_argument('--salt', default=None,
                    help='pseudonym salt (default: ati1-actual-forensics-export; '
                         'apg4 mode: apg4-actual-replay-export)')
    ap.add_argument('--apg4', action='store_true',
                    help='validate an APG-004 replay export (shared fields + windows)')
    args = ap.parse_args()

    r = validate(args.export, args.ground_truth, args.summary_log, args.compare,
                 apg4_mode=args.apg4, salt=args.salt)

    groups = ['json-integrity', 'trade-counts', 'timestamps', 'schema', 'fields',
              'realized-pnl', 'commissions', 'candles', 'window',
              'window-boundary', 'window-gap', 'spread', 'm5-history',
              'slippage', 'shadow-decisions', 'demo-live',
              'rc4-escaping', 'pseudonyms', 'adversarial-scope',
              'scope-summary', 'summary', 'cross-mode']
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
