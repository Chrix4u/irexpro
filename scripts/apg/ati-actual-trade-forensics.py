#!/usr/bin/env python3
"""IREX-ATI-001 (APG-005) §2 — Actual-trade forensic analyzer.

Consumes the APG-004 actual-trade export bridge (lifecycle JSONL) and computes
the full §2 forensic metric set, independently per account type (DEMO / LIVE):

  1.  % of losing trades that were initially profitable after costs.
  2.  Maximum favourable / adverse excursion (MFE / MAE).
  3.  Time to first net profit.
  4.  Time to peak profit.
  5.  Profit surrendered before closure.
  6.  Net profitability of closing after 1/2/3/5/10/15/20/30/60/120 minutes.
  7.  Net profitability of immediate counter-positions (after BOTH cost sets).
  8.  Breakdowns by instrument, session, entry volatility quartile, regime.
  9.  Entry-quality vs exit-management loss attribution.

Cost model: EXACTLY the replay engine v2.2.0 conventions
(apps/api/scripts/apg-replay-v2.ts):
  - spread table (pips): EURUSD 0.6, GBPUSD 0.9, USDJPY 0.7, AUDUSD 0.8,
    USDCAD 1.0, USDCHF 1.1 (unknown instruments -> 1.0)
  - exit slippage 0.2 pips, commission 0.02R
  - every exit pays the exit-leg cost
    exitCostR = max(0.03, (spread/2 + slip)*pip/stopDistance + 0.02R)
  - barrier fills: SL -> exactly -1R - exitCost (close-through), TP -> tpR - exitCost
  - signal/time exits fill at the NEXT bar's open (causality), paying exitCost
  - counter-position entries additionally pay the entry-leg half spread
    (both-sets-of-costs requirement, ATI-001 §6)

Realized (actual) exit source, first that applies:
  a) actualClosePrice/actualClosedAtISO fields (price-based proxy, not settled P&L)
  b) --actual-outcomes policy outcomes JSONL (replay engine --dump-outcomes;
     default policy A = deployed ladder)  [REPLAY-lifecycle mode]
  c) run-to-end of the candle window (censored; flagged)

The analyzer NEVER fabricates records: input is exactly the export it is given,
skipped lifecycles are counted and reported, and the output is stamped with the
input sha256, parameters and the ACTUAL_PRICE_PROXY/REPLAY source label.
Price-proxy R is modeled from prices and assumed costs; complete signed ledger
net P&L is shown separately and is not a settlement certification.

Usage:
  python3 scripts/apg/ati-actual-trade-forensics.py \
    --input /tmp/apg4-actual-lifecycles.jsonl \
    --out-dir /tmp/ati1-forensics \
    [--actual-outcomes /tmp/actual-outcomes.jsonl] [--actual-policy A] \
    [--regimes /tmp/actual-regimes.jsonl] \
    [--limit 500] [--cost-scale 1.0] [--source-label ACTUAL] \
    [--horizons 1,2,3,5,10,15,20,30,60,120] [--counter-horizons 5,15,30,60]

Outputs: forensics-report.json, forensics-report.md, per-lifecycle-forensics.jsonl
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from datetime import datetime, timedelta, timezone

# ── Cost model (mirrors apg-replay-v2.ts exactly) ───────────────────────────

INSTRUMENT_SPREAD_PIPS = {
    'EURUSD': 0.6, 'GBPUSD': 0.9, 'USDJPY': 0.7,
    'AUDUSD': 0.8, 'USDCAD': 1.0, 'USDCHF': 1.1,
}
EXIT_SLIPPAGE_PIPS = 0.2
COMMISSION_R = 0.02
DECISION_COST_FALLBACK_R = 0.08

BOOTSTRAP_SEED = 20261225
BOOTSTRAP_N = 1000


def pip_size(instrument: str) -> float:
    return 0.01 if 'JPY' in instrument else 0.0001


def exit_cost_r(instrument: str, stop_distance: float, cost_scale: float) -> float:
    spread_pips = INSTRUMENT_SPREAD_PIPS.get(instrument, 1.0) * cost_scale
    pip = pip_size(instrument)
    exit_leg_price = (spread_pips / 2 + EXIT_SLIPPAGE_PIPS * cost_scale) * pip
    if stop_distance <= 0:
        return DECISION_COST_FALLBACK_R * cost_scale
    return max(0.03, exit_leg_price / stop_distance + COMMISSION_R * cost_scale)


def entry_cost_r(instrument: str, stop_distance: float, cost_scale: float) -> float:
    """Entry-leg half spread (charged on counter-position entries only)."""
    spread_pips = INSTRUMENT_SPREAD_PIPS.get(instrument, 1.0) * cost_scale
    pip = pip_size(instrument)
    if stop_distance <= 0:
        return DECISION_COST_FALLBACK_R * cost_scale / 2
    return (spread_pips / 2) * pip / stop_distance


# ── Deterministic RNG for bootstrap ─────────────────────────────────────────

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


def bootstrap_ci_mean(values, seed: int, n_resamples: int | None = None):
    if n_resamples is None:
        n_resamples = BOOTSTRAP_N
    """Percentile bootstrap CI95 for the mean (cluster-safe when called with
    cluster means; for trade-level CIs pass the per-trade values)."""
    if not values:
        return None
    vals = list(values)
    if len(vals) < 2:
        m = vals[0]
        return {'mean': m, 'ci95': [m, m], 'n': len(vals)}
    rng = Mulberry32(seed)
    means = []
    ln = len(vals)
    for _ in range(n_resamples):
        s = 0.0
        for _ in range(ln):
            s += vals[rng.below(ln)]
        means.append(s / ln)
    means.sort()
    lo = means[int(0.025 * n_resamples)]
    hi = means[int(0.975 * n_resamples) - 1]
    return {'mean': sum(vals) / ln, 'ci95': [lo, hi], 'n': ln}


# ── Session classification (UTC hours) ──────────────────────────────────────

def session_of(iso: str) -> str:
    hour = datetime.fromisoformat(iso.replace('Z', '+00:00')).hour
    if 0 <= hour < 7:
        return 'ASIA'
    if 7 <= hour < 12:
        return 'LONDON'
    if 12 <= hour < 17:
        return 'LONDON_NY_OVERLAP'
    return 'PACIFIC'


# ── Per-lifecycle forensics ─────────────────────────────────────────────────

def analyze_lifecycle(life: dict, args, actual_outcomes: dict, regime_map: dict):
    """Returns (metrics dict | None, skip_reason | None)."""
    candles = life.get('candles') or []
    if len(candles) < 2:
        return None, 'NO_CANDLES'
    direction = life.get('direction')
    if direction not in ('BUY', 'SELL'):
        return None, 'BAD_DIRECTION'
    entry = float(life.get('entryPrice') or 0.0)
    stop = life.get('stopLoss')
    tp = life.get('takeProfit')
    if stop is None or tp is None:
        return None, 'NO_ORIGINAL_SL_TP'
    stop = float(stop)
    tp = float(tp)
    distance = abs(entry - stop)
    if distance <= 0 or entry <= 0:
        return None, 'NO_ENTRY_PRICE_OR_DISTANCE'

    sign = 1 if direction == 'BUY' else -1
    n = len(candles)
    lid = life.get('lifecycleId') or f"{life.get('instrument')}-{life.get('openedAtISO')}"
    instrument = life.get('instrument') or 'UNKNOWN'
    account_type = life.get('accountType') or 'DEMO'
    exit_cost = exit_cost_r(instrument, distance, args.cost_scale)
    entry_cost = entry_cost_r(instrument, distance, args.cost_scale)
    tp_r = abs(tp - entry) / distance

    def r_of(price: float) -> float:
        return ((price - entry) * sign) / distance

    # A bar is observable only at its end. Preserve the full post-entry
    # window solely for counterfactual holding/counter simulations.
    def timestamp(value):
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            raise ValueError('timestamp must include timezone')
        return parsed

    opened = timestamp(life['openedAtISO'])
    bar_starts = [timestamp(c['t']) for c in candles]
    minute = timedelta(minutes=1)
    if any(t < opened for t in bar_starts) or any(b <= a for a, b in zip(bar_starts, bar_starts[1:])):
        return None, 'INVALID_CANDLE_TIMELINE'
    # A missing bar must never be silently relabelled as the next minute.
    contiguous = all(b - a == minute for a, b in zip(bar_starts, bar_starts[1:]))

    # ── Realized exit (actual / policy / run-to-end) ────────────────────────
    realized_source = None
    realized_exit_min = None
    realized_net_r = None
    realized_gross_r = None
    censored = False
    actual_ledger_pnl = None
    actual_risk = None
    original_exit_time = bar_starts[-1] + minute
    next_entry_index = n
    if 'actualClosePrice' in life or 'actualClosedAtISO' in life:
        if life.get('actualClosePrice') is None or not life.get('actualClosedAtISO'):
            return None, 'MISSING_ACTUAL_EXIT'
        try:
            close_price = float(life['actualClosePrice'])
            closed = timestamp(life['actualClosedAtISO'])
            if closed < opened or not math.isfinite(close_price) or close_price <= 0:
                return None, 'INVALID_ACTUAL_EXIT'
            realized_gross_r = r_of(close_price)
            realized_net_r = realized_gross_r - exit_cost
            original_exit_time = closed
            realized_exit_min = (closed - opened).total_seconds() / 60
            next_entry_index = next((i for i, t in enumerate(bar_starts) if t > closed), n)
            realized_source = 'ACTUAL_PRICE_PROXY'
            censored = closed > bar_starts[-1] + minute
            # Report complete signed ledger fields separately. The export
            # does not certify settlement provenance or initial-risk lineage.
            values = [life.get(k) for k in ('actualRealizedPnl', 'actualCommission', 'actualSwap')]
            if all(v is not None and math.isfinite(float(v)) for v in values):
                actual_ledger_pnl = sum(float(v) for v in values)
            raw_risk = life.get('initialRiskPnl')
            if raw_risk is not None and math.isfinite(float(raw_risk)) and float(raw_risk) > 0:
                actual_risk = float(raw_risk)
        except (ValueError, TypeError, KeyError):
            return None, 'INVALID_ACTUAL_EXIT'
    if realized_net_r is None:
        row = actual_outcomes.get(lid)
        if row is not None and row.get('exited'):
            realized_net_r = float(row.get('exitR'))
            signal = row.get('exitMinute')
            if not isinstance(signal, int) or not 0 <= signal < n:
                return None, 'INVALID_POLICY_EXIT'
            reason = row.get('exitReason') or row.get('reason')
            # An intrabar barrier may have hit before the candle's other
            # extreme. No OHLC ordering proof: exclude the whole exit bar.
            if reason in ('SL', 'TP', 'TIGHTENED_STOP'):
                original_exit_time = bar_starts[signal]
                next_entry_index = signal + 1
            elif signal + 1 < n:
                original_exit_time = bar_starts[signal + 1]
                next_entry_index = signal + 2
            else:
                original_exit_time = bar_starts[signal] + minute
                censored = True
            realized_exit_min = (original_exit_time - opened).total_seconds() / 60
            realized_source = f"POLICY_{args.actual_policy}"
        else:
            last = candles[-1]
            realized_gross_r = r_of(float(last['c']))
            realized_net_r = realized_gross_r - exit_cost
            realized_exit_min = (original_exit_time - opened).total_seconds() / 60
            realized_source = 'RUN_TO_END'
            censored = True

    observed_path = [(c, t) for c, t in zip(candles, bar_starts) if t + minute <= original_exit_time]
    if not observed_path:
        return None, 'NO_COMPLETE_IN_LIFECYCLE_CANDLES'
    # Never include post-close candles, nor the intra-minute close bar when
    # its high/low may have occurred after the original trade had closed.
    net_close_r = [r_of(float(c['c'])) - exit_cost for c, _ in observed_path]
    highs = [float(c['h']) for c, _ in observed_path]
    lows = [float(c['l']) for c, _ in observed_path]
    mfe_r = max(0.0, ((max(highs) - entry) if sign == 1 else (entry - min(lows))) / distance)
    mae_r = max(0.0, ((entry - min(lows)) if sign == 1 else (max(highs) - entry)) / distance)
    elapsed = [(t + minute - opened).total_seconds() / 60 for _, t in observed_path]
    first_net_profit_min = next((elapsed[i] for i, r in enumerate(net_close_r) if r > 0), None)
    peak_net_r = max(net_close_r)
    peak_min = elapsed[net_close_r.index(peak_net_r)]
    ever_net_profitable_intrabar = (mfe_r - exit_cost) > 0

    surrendered_r = max(0.0, peak_net_r - realized_net_r)
    surrendered_share = (surrendered_r / peak_net_r) if peak_net_r > 0 else None
    winner_to_loser = peak_net_r >= 0.25 and realized_net_r < 0

    # ── §2.6 Holding-period grid (barrier-aware, next-open fills) ───────────
    def barrier_exit_within(k_minutes: int):
        """SL/TP checked on candles 0..k-1; SL wins same-bar ties.
        Returns (reason, exit_r_net, exit_min) or None if no barrier."""
        for m in range(min(k_minutes, n)):
            c = candles[m]
            hit_tp = (float(c['h']) >= tp) if sign == 1 else (float(c['l']) <= tp)
            hit_sl = (float(c['l']) <= stop) if sign == 1 else (float(c['h']) >= stop)
            if hit_sl:
                return ('SL', -1.0 - exit_cost, m)
            if hit_tp:
                return ('TP', tp_r - exit_cost, m)
        return None

    holding = {}
    for k in args.horizons:
        target = opened + k * minute
        idx = next((i for i, t in enumerate(bar_starts) if t >= target), n)
        if not contiguous or bar_starts[0] - opened > minute or idx >= n or bar_starts[idx] - target >= minute:
            holding[str(k)] = {'status': 'INSUFFICIENT_TIMED_DATA'}
            continue
        bar = barrier_exit_within(idx)
        if bar is not None:
            reason, r, m = bar
            holding[str(k)] = {'status': 'BARRIER', 'netR': round(r, 4), 'reason': reason,
                               'exitMin': (bar_starts[m] - opened).total_seconds() / 60}
        else:
            fill_price = float(candles[idx]['o'])
            holding[str(k)] = {'status': 'TIME_EXIT', 'netR': round(r_of(fill_price) - exit_cost, 4),
                               'exitMin': (bar_starts[idx] - opened).total_seconds() / 60}
        holding[str(k)]['deltaVsRealized'] = round(holding[str(k)]['netR'] - realized_net_r, 4)

    # ── §2.7 Immediate counter-position grid ────────────────────────────────
    # Counter entry at the open of the candle AFTER the realized exit minute,
    # opposite direction, same stop distance, TP mirrored at the same tpR.
    counter = {}
    e = next_entry_index - 1
    # No counter simulation if the immediate next minute was not observed.
    if not contiguous or e + 1 >= n or bar_starts[e + 1] - original_exit_time > minute:
        for h in args.counter_horizons:
            counter[str(h)] = {'status': 'NO_POST_EXIT_CANDLES'}
    else:
        c_entry = float(candles[e + 1]['o'])
        c_sign = -sign
        c_stop = c_entry - c_sign * distance
        c_tp = c_entry + c_sign * distance * tp_r

        def c_r_of(price: float) -> float:
            return ((price - c_entry) * c_sign) / distance

        # counter costs: entry leg half-spread + exit leg (both sets of costs)
        c_round_cost = entry_cost + exit_cost

        for h in args.counter_horizons:
            if e + 1 + h > n:
                counter[str(h)] = {'status': 'INSUFFICIENT_DATA'}
                continue
            out = None
            for m in range(e + 1, min(e + 1 + h, n)):
                c = candles[m]
                hit_tp = (float(c['h']) >= c_tp) if c_sign == 1 else (float(c['l']) <= c_tp)
                hit_sl = (float(c['l']) <= c_stop) if c_sign == 1 else (float(c['h']) >= c_stop)
                if hit_sl:
                    out = ('SL', -1.0 - c_round_cost, m)
                    break
                if hit_tp:
                    out = ('TP', tp_r - c_round_cost, m)
                    break
            if out is None:
                fill_idx = e + 1 + h
                if fill_idx < n:
                    out = ('TIME_EXIT', c_r_of(float(candles[fill_idx]['o'])) - c_round_cost, fill_idx)
                else:
                    out = ('TIME_EXIT_CENSORED', c_r_of(float(candles[-1]['c'])) - c_round_cost, n - 1)
            reason, r, m = out
            counter[str(h)] = {
                'status': reason, 'netR': round(r, 4), 'exitMin': (bar_starts[m] - opened).total_seconds() / 60,
                'sequenceNetR': round(realized_net_r + r, 4),
            }

        # C15-trail counter variant (k=1.5, ATR window 15, activation bar 14 —
        # exact replay-engine semantics, applied on the counter direction).
        peak_price = -math.inf if c_sign == 1 else math.inf
        exited = False
        exit_r = None
        for m in range(e + 1, n):
            c = candles[m]
            win = candles[max(e + 1, m - 14): m + 1]
            atr = sum(float(w['h']) - float(w['l']) for w in win) / len(win)
            peak_price = max(peak_price, float(c['h'])) if c_sign == 1 else min(peak_price, float(c['l']))
            stop_price = peak_price - 1.5 * atr if c_sign == 1 else peak_price + 1.5 * atr
            close_r_now = c_r_of(float(c['c']))
            hit_sl = (float(c['l']) <= c_stop) if c_sign == 1 else (float(c['h']) >= c_stop)
            hit_tp = (float(c['h']) >= c_tp) if c_sign == 1 else (float(c['l']) <= c_tp)
            if close_r_now <= -1 or hit_sl:
                exit_r = -1.0 - c_round_cost
                exited = True
                break
            if hit_tp:
                exit_r = tp_r - c_round_cost
                exited = True
                break
            if m - (e + 1) >= 14 and ((c_sign == 1 and float(c['c']) <= stop_price) or
                                      (c_sign == -1 and float(c['c']) >= stop_price)):
                exit_r = ((stop_price - c_entry) * c_sign) / distance - c_round_cost
                exited = True
                break
        if exited and exit_r is not None:
            counter['C15_TRAIL'] = {'status': 'ATR_TRAIL_1.5', 'netR': round(exit_r, 4),
                                    'sequenceNetR': round(realized_net_r + exit_r, 4)}
        else:
            last_r = c_r_of(float(candles[-1]['c'])) - c_round_cost
            counter['C15_TRAIL'] = {'status': 'RUN_TO_END_CENSORED', 'netR': round(last_r, 4),
                                    'sequenceNetR': round(realized_net_r + last_r, 4)}

    # Entry volatility proxy: mean range of the first 5 candles / stop distance.
    first5 = candles[:5]
    vol_proxy = (sum(float(c['h']) - float(c['l']) for c in first5) / len(first5)) / distance if first5 else None

    regime_row = regime_map.get(lid)
    regime = (regime_row or {}).get('regime') or 'UNLABELED'

    return {
        'lifecycleId': lid,
        'instrument': instrument,
        'direction': direction,
        'accountType': account_type,
        'openedAtISO': life.get('openedAtISO'),
        'session': session_of(life.get('openedAtISO') or '1970-01-01T00:00:00Z'),
        'strategyRoute': life.get('strategyRoute'),
        'candles': n,
        'exitCostR': round(exit_cost, 4),
        'entryCostR': round(entry_cost, 4),
        'mfeR': round(mfe_r, 4),
        'maeR': round(mae_r, 4),
        'firstNetProfitMinute': first_net_profit_min,
        'everNetProfitableAfterCosts': bool(ever_net_profitable_intrabar),
        'peakNetR': round(peak_net_r, 4),
        'peakMinute': peak_min,
        'realizedNetR': round(realized_net_r, 4),
        'realizedSource': realized_source,
        'actualLedgerNetPnl': actual_ledger_pnl,
        'actualLedgerCurrency': life.get('accountCurrency') if actual_ledger_pnl is not None else None,
        'reportedInitialRiskPnlUnverified': actual_risk,
        'actualLedgerNetRUnverified': round(actual_ledger_pnl / actual_risk, 4) if actual_ledger_pnl is not None and actual_risk else None,
        'pathCandlesBeforeExit': len(observed_path),
        'continuousCandleWindow': contiguous,
        'realizedExitMinute': realized_exit_min,
        'censored': censored,
        'surrenderedR': round(surrendered_r, 4),
        'surrenderedShare': round(surrendered_share, 4) if surrendered_share is not None else None,
        'winnerToLoser': winner_to_loser,
        'isWinner': realized_net_r > 0,
        'initiallyProfitableLoser': realized_net_r <= 0 and ever_net_profitable_intrabar,
        'volProxy': round(vol_proxy, 4) if vol_proxy is not None else None,
        'regime': regime,
        'holdingGrid': holding,
        'counterGrid': counter,
    }, None


# ── Aggregation ─────────────────────────────────────────────────────────────

def agg_breakdown(rows, key_fn):
    out = {}
    for r in rows:
        k = key_fn(r)
        out.setdefault(k, []).append(r)
    return out


def profit_factor(rs):
    gains = sum(r for r in rs if r > 0)
    losses = -sum(r for r in rs if r < 0)
    return round(gains / losses, 4) if losses > 0 else None


def summarize_rows(rows, horizons, counter_horizons):
    if not rows:
        return {'n': 0}
    realized = [r['realizedNetR'] for r in rows]
    losers = [r for r in rows if r['realizedNetR'] <= 0]
    winners = [r for r in rows if r['realizedNetR'] > 0]
    init_profitable_losers = [r for r in losers if r['everNetProfitableAfterCosts']]
    surrendered = [r['surrenderedR'] for r in rows]
    peak = [r['peakNetR'] for r in rows]
    ftp = [r['firstNetProfitMinute'] for r in rows if r['firstNetProfitMinute'] is not None]
    ttp = [r['peakMinute'] for r in rows if r['peakNetR'] > 0]

    def med(v):
        s = sorted(v)
        return s[len(s) // 2] if s else None

    s = {
        'n': len(rows),
        'winRate': round(len(winners) / len(rows), 4),
        'meanRealizedNetR': round(sum(realized) / len(realized), 4),
        'totalRealizedNetR': round(sum(realized), 2),
        'profitFactor': profit_factor(realized),
        'losers': {
            'n': len(losers),
            'initiallyProfitableAfterCosts': {
                'count': len(init_profitable_losers),
                'share': round(len(init_profitable_losers) / len(losers), 4) if losers else None,
            },
            'medianMfeR': round(med([r['mfeR'] for r in losers]), 4) if losers else None,
        },
        'winners': {
            'n': len(winners),
            'meanRealizedNetR': round(sum(r['realizedNetR'] for r in winners) / len(winners), 4) if winners else None,
            'meanSurrenderedR': round(sum(r['surrenderedR'] for r in winners) / len(winners), 4) if winners else None,
        },
        'mfeR': {'median': round(med([r['mfeR'] for r in rows]), 4),
                 'p75': round(sorted([r['mfeR'] for r in rows])[int(0.75 * len(rows))], 4)},
        'maeR': {'median': round(med([r['maeR'] for r in rows]), 4),
                 'p75': round(sorted([r['maeR'] for r in rows])[int(0.75 * len(rows))], 4)},
        'timeToFirstNetProfitMin': {'median': med(ftp), 'nProfitable': len(ftp)} if ftp else None,
        'timeToPeakProfitMin': {'median': med(ttp), 'nPeakPositive': len(ttp)} if ttp else None,
        'surrenderedR': bootstrap_ci_mean(surrendered, BOOTSTRAP_SEED + 1),
        'winnerToLoserCount': sum(1 for r in rows if r['winnerToLoser']),
        'censoredCount': sum(1 for r in rows if r['censored']),
        'realizedSourceCounts': {},
        'holdingGrid': {},
        'counterGrid': {},
    }
    for r in rows:
        s['realizedSourceCounts'][r['realizedSource']] = s['realizedSourceCounts'].get(r['realizedSource'], 0) + 1
    for k in horizons:
        vals, deltas = [], []
        barrier = 0
        for r in rows:
            cell = r['holdingGrid'].get(str(k))
            if not cell or 'netR' not in cell:
                continue
            vals.append(cell['netR'])
            deltas.append(cell['deltaVsRealized'])
            if cell['status'] == 'BARRIER':
                barrier += 1
        if vals:
            s['holdingGrid'][str(k)] = {
                'n': len(vals), 'meanNetR': round(sum(vals) / len(vals), 4),
                'totalNetR': round(sum(vals), 2),
                'winRate': round(sum(1 for v in vals if v > 0) / len(vals), 4),
                'profitFactor': profit_factor(vals),
                'barrierExits': barrier,
                'deltaVsRealized': bootstrap_ci_mean(deltas, BOOTSTRAP_SEED + 100 + k),
            }
    for h in counter_horizons + ['C15_TRAIL']:
        vals, seqs = [], []
        for r in rows:
            cell = r['counterGrid'].get(str(h)) or r['counterGrid'].get(h)
            if not cell or 'netR' not in cell or cell.get('status') == 'NO_POST_EXIT_CANDLES':
                continue
            vals.append(cell['netR'])
            if 'sequenceNetR' in cell:
                seqs.append(cell['sequenceNetR'])
        if vals:
            s['counterGrid'][str(h)] = {
                'n': len(vals), 'meanNetR': round(sum(vals) / len(vals), 4),
                'totalNetR': round(sum(vals), 2),
                'winRate': round(sum(1 for v in vals if v > 0) / len(vals), 4),
                'profitFactor': profit_factor(vals),
                'meanSequenceNetR': round(sum(seqs) / len(seqs), 4) if seqs else None,
                'sequencePositiveShare': round(sum(1 for v in seqs if v > 0) / len(seqs), 4) if seqs else None,
            }
    return s


def attribution(rows):
    """§2.9 entry-quality vs exit-management loss attribution."""
    if not rows:
        return {'n': 0}
    total_loss = -sum(min(0.0, r['realizedNetR']) for r in rows)
    entry_mass = -sum(min(0.0, r['realizedNetR']) for r in rows if not r['everNetProfitableAfterCosts'])
    exit_mass = sum(r['surrenderedR'] for r in rows)
    peak_total = sum(max(0.0, r['peakNetR']) for r in rows)
    realized_total = sum(r['realizedNetR'] for r in rows)
    never = sum(1 for r in rows if not r['everNetProfitableAfterCosts'])
    return {
        'n': len(rows),
        'totalLossMassR': round(total_loss, 2),
        'entryAttributableLossMassR': round(entry_mass, 2),
        'entryAttributableShare': round(entry_mass / total_loss, 4) if total_loss > 0 else None,
        'neverNetProfitableTrades': never,
        'neverNetProfitableShare': round(never / len(rows), 4),
        'exitManagementOpportunityMassR': round(exit_mass, 2),
        'exitOpportunityVsRealizedGrossUpR': round(exit_mass + realized_total, 2),
        'oracleExitAtPeakTotalNetR': round(peak_total, 2),
        'realizedTotalNetR': round(realized_total, 2),
        'oracleUpperBoundGainR': round(peak_total - realized_total, 2),
        'interpretation': (
            'Entry-attributable mass = losses of trades never net-profitable after costs '
            '(avoiding those entries is the only way to recover them). Exit-management mass = '
            'sum of surrendered profit (peak net minus realized net, floored at 0) — an upper '
            'bound on what perfect exit management could add. The oracle column is the '
            'hindsight exit-at-peak bound; mechanical improvements sit strictly below it.'
        ),
    }


# ── Main ────────────────────────────────────────────────────────────────────

def main():
    ap = argparse.ArgumentParser(description='IREX-ATI-001 §2 actual-trade forensics')
    ap.add_argument('--input', required=True)
    ap.add_argument('--out-dir', required=True)
    ap.add_argument('--actual-outcomes', default=None,
                    help='replay engine --dump-outcomes JSONL; selects --actual-policy rows as realized baseline')
    ap.add_argument('--actual-policy', default='A')
    ap.add_argument('--regimes', default=None, help='replay engine --dump-regimes JSONL (join by lifecycleId)')
    ap.add_argument('--limit', type=int, default=500, help='analyze the most recent N trades (default 500)')
    ap.add_argument('--cost-scale', type=float, default=1.0)
    ap.add_argument('--source-label', default=None,
                    help="Legacy label request (reported source is inferred from evidence, never overridden)")
    ap.add_argument('--horizons', default='1,2,3,5,10,15,20,30,60,120')
    ap.add_argument('--counter-horizons', default='5,15,30,60')
    ap.add_argument('--bootstrap-n', type=int, default=BOOTSTRAP_N)
    args = ap.parse_args()
    args.horizons = [int(x) for x in args.horizons.split(',') if x.strip()]
    args.counter_horizons = [int(x) for x in args.counter_horizons.split(',') if x.strip()]


    with open(args.input, 'rb') as f:
        input_sha = hashlib.sha256(f.read()).hexdigest()

    actual_outcomes = {}
    if args.actual_outcomes:
        with open(args.actual_outcomes) as f:
            for line in f:
                if not line.strip():
                    continue
                row = json.loads(line)
                if row.get('policy') == args.actual_policy:
                    actual_outcomes[row.get('lifecycleId')] = row

    regime_map = {}
    if args.regimes:
        with open(args.regimes) as f:
            for line in f:
                if not line.strip():
                    continue
                row = json.loads(line)
                regime_map[row.get('lifecycleId')] = row

    lifecycles = []
    with open(args.input) as f:
        for line in f:
            if line.strip():
                lifecycles.append(json.loads(line))
    lifecycles.sort(key=lambda l: l.get('openedAtISO') or '', reverse=True)
    if args.limit and len(lifecycles) > args.limit:
        lifecycles = lifecycles[:args.limit]
        limited = True
    else:
        limited = False

    rows = []
    skips = {}
    for life in lifecycles:
        try:
            row, skip = analyze_lifecycle(life, args, actual_outcomes, regime_map)
        except Exception as exc:  # never fabricate; count and move on
            row, skip = None, f'ANALYZER_ERROR:{type(exc).__name__}'
        if skip:
            skips[skip] = skips.get(skip, 0) + 1
        else:
            rows.append(row)

    # Entry-volatility quartiles (within analyzed cohort).
    vols = sorted(r['volProxy'] for r in rows if r['volProxy'] is not None)
    def vol_band(v):
        if v is None or not vols:
            return 'UNKNOWN'
        q = vols.index(min(vols, key=lambda x: abs(x - v))) / max(1, len(vols))
        pos = sum(1 for x in vols if x < v) / len(vols)
        return 'Q1_LOW' if pos < 0.25 else 'Q2_MED' if pos < 0.5 else 'Q3_HIGH' if pos < 0.75 else 'Q4_EXTREME'
    for r in rows:
        r['volBand'] = vol_band(r['volProxy'])

    sources = {r['realizedSource'] for r in rows}
    has_price_proxy = 'ACTUAL_PRICE_PROXY' in sources
    # A caller-provided label must not convert modeled exits into broker-settled evidence.
    if has_price_proxy and len(sources) > 1:
        raise SystemExit('Mixed actual-price-proxy and replay baselines: run separate cohorts')
    source_label = 'ACTUAL_PRICE_PROXY' if has_price_proxy else 'REPLAY'

    def cohort(name, sel):
        sub = [r for r in rows if sel(r)]
        if not sub:
            return {'n': 0}
        out = summarize_rows(sub, args.horizons, args.counter_horizons)
        out['attribution'] = attribution(sub)
        for dim, key_fn in (
            ('byInstrument', lambda r: r['instrument']),
            ('bySession', lambda r: r['session']),
            ('byVolBand', lambda r: r['volBand']),
            ('byRegime', lambda r: r['regime']),
            ('byRoute', lambda r: r['strategyRoute'] or 'UNKNOWN'),
        ):
            bd = agg_breakdown(sub, key_fn)
            out[dim] = {k: summarize_rows(v, args.horizons, args.counter_horizons)
                        for k, v in sorted(bd.items())}
        return out

    report = {
        'study': 'IREX-ATI-001 §2 actual-trade forensic analysis',
        'generatedAt': datetime.now(timezone.utc).isoformat(),
        'sourceLabel': source_label,
        'inputs': {
            'lifecycles': os.path.abspath(args.input),
            'lifecyclesSha256': input_sha,
            'actualOutcomes': os.path.abspath(args.actual_outcomes) if args.actual_outcomes else None,
            'actualPolicy': args.actual_policy if args.actual_outcomes else None,
            'regimes': os.path.abspath(args.regimes) if args.regimes else None,
        },
        'parameters': {
            'limit': args.limit, 'limited': limited,
            'costScale': args.cost_scale,
            'horizons': args.horizons,
            'counterHorizons': args.counter_horizons,
            'bootstrapN': args.bootstrap_n,
            'bootstrapSeed': BOOTSTRAP_SEED,
        },
        'costModel': {
            'spreadPips': INSTRUMENT_SPREAD_PIPS,
            'exitSlippagePips': EXIT_SLIPPAGE_PIPS,
            'commissionR': COMMISSION_R,
            'exitLegFormula': 'max(0.03, (spread/2 + slip)*pip/stopDistance + 0.02R)',
            'counterEntryLeg': 'half-spread entry leg charged on counter entries (both cost sets)',
            'note': 'mirrors apps/api/scripts/apg-replay-v2.ts v2.2.0 exactly',
        },
        'cohort': {
            'inputLifecycles': len(lifecycles),
            'analyzed': len(rows),
            'skipped': skips,
            'dateRange': [
                min((r['openedAtISO'] for r in rows), default=None),
                max((r['openedAtISO'] for r in rows), default=None),
            ],
        },
        'DEMO': cohort('DEMO', lambda r: r['accountType'] == 'DEMO'),
        'LIVE': cohort('LIVE', lambda r: r['accountType'] == 'LIVE'),
        'POOLED': cohort('POOLED', lambda r: True),
        'disclosure': (
            'REPLAY sourceLabel means the input lifecycles are constructed/replay lifecycles '
            '(synthetic entries on real M1), NOT production trading records — results are '
            'harness-validation and indicative research only. ACTUAL_PRICE_PROXY uses the operator-run '
            'read-only export (scripts/apg/apg4-actual-trade-replay-export.sql or the ATI-001 '
            'extended export). Price-proxy returns and unverified ledger fields are not independently settled broker evidence. No production qualification is claimed.'
        ),
    }

    os.makedirs(args.out_dir, exist_ok=True)
    with open(os.path.join(args.out_dir, 'per-lifecycle-forensics.jsonl'), 'w') as f:
        for r in rows:
            f.write(json.dumps(r) + '\n')
    with open(os.path.join(args.out_dir, 'forensics-report.json'), 'w') as f:
        json.dump(report, f, indent=2)

    # Human summary (markdown).
    md = [f"# IREX-ATI-001 §2 — Actual-trade forensic analysis ({source_label})", '',
          f"Generated: {report['generatedAt']}  ·  input sha256: `{input_sha[:16]}…`", '',
          f"Cohort: {len(rows)} analyzed / {len(lifecycles)} input  ·  skips: {skips}",
          'Research only: all headline R values use modeled price-based returns; ledger P&L fields are separate and unverified.',
          f"Date range: {report['cohort']['dateRange']}", '']
    for name in ('DEMO', 'LIVE', 'POOLED'):
        c = report[name]
        if c.get('n', 0) == 0:
            md.append(f"## {name}\n\n(n=0 — no lifecycles with this account type)\n")
            continue
        md.append(f"## {name} (n={c['n']})")
        md.append(f"- Win rate {c['winRate']} · mean realized {c['meanRealizedNetR']}R · "
                  f"total {c['totalRealizedNetR']}R · PF {c['profitFactor']}")
        lz = c['losers']
        if lz['n']:
            md.append(f"- **Losers initially profitable after costs: "
                      f"{lz['initiallyProfitableAfterCosts']['count']}/{lz['n']} "
                      f"({lz['initiallyProfitableAfterCosts']['share']})** · "
                      f"loser median MFE {lz['medianMfeR']}R")
        md.append(f"- MFE median {c['mfeR']['median']}R (p75 {c['mfeR']['p75']}) · "
                  f"MAE median {c['maeR']['median']}R (p75 {c['maeR']['p75']})")
        if c.get('timeToFirstNetProfitMin'):
            md.append(f"- Time to first net profit (median): {c['timeToFirstNetProfitMin']['median']} min "
                      f"({c['timeToFirstNetProfitMin']['nProfitable']} trades ever net-profitable)")
        if c.get('timeToPeakProfitMin'):
            md.append(f"- Time to peak (median, profitable trades): {c['timeToPeakProfitMin']['median']} min")
        sr = c['surrenderedR']
        if sr:
            md.append(f"- Surrendered profit: mean {sr['mean']:.3f}R "
                      f"(CI95 [{sr['ci95'][0]:.3f}, {sr['ci95'][1]:.3f}]) · "
                      f"winner→loser conversions: {c['winnerToLoserCount']}")
        md.append('- Holding-period grid (mean netR / win rate / Δ vs realized):')
        for k in args.horizons:
            h = c['holdingGrid'].get(str(k))
            if h:
                dv = h['deltaVsRealized']
                md.append(f"  - {k:>3} min: {h['meanNetR']:+.3f}R / {h['winRate']:.0%} / "
                          f"Δ {dv['mean']:+.3f}R (CI95 [{dv['ci95'][0]:.3f}, {dv['ci95'][1]:.3f}]) · n={h['n']}")
        md.append('- Immediate counter-position grid (net after both cost sets):')
        for hkey in [str(h) for h in args.counter_horizons] + ['C15_TRAIL']:
            h = c['counterGrid'].get(hkey)
            if h:
                md.append(f"  - {hkey:>9}: mean {h['meanNetR']:+.3f}R · win {h['winRate']:.0%} · "
                          f"PF {h['profitFactor']} · sequence mean {h['meanSequenceNetR']:+.3f}R · n={h['n']}")
        a = c['attribution']
        md.append(f"- Attribution: entry-attributable loss mass {a['entryAttributableLossMassR']}R "
                  f"({a['entryAttributableShare']:.0%} of losses; {a['neverNetProfitableTrades']}/{a['n']} "
                  f"never net-profitable) vs exit-management opportunity mass "
                  f"{a['exitManagementOpportunityMassR']}R · oracle bound +{a['oracleUpperBoundGainR']}R")
        md.append('')
    md.append('## Disclosure')
    md.append('')
    md.append(report['disclosure'])
    with open(os.path.join(args.out_dir, 'forensics-report.md'), 'w') as f:
        f.write('\n'.join(md) + '\n')

    print(f"analyzed={len(rows)} skipped={skips} -> {args.out_dir}")
    print(f"sourceLabel={source_label} DEMO={report['DEMO'].get('n',0)} LIVE={report['LIVE'].get('n',0)}")


if __name__ == '__main__':
    main()
