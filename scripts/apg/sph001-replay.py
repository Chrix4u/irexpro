#!/usr/bin/env python3
"""IREX-SPH-001 — Smart Profit Harvester replay, comparison and qualification.

SHADOW research only. This script NEVER touches production, places no orders,
and modifies no settings. It complements — never replaces — the PINNED replay
engine (apps/api/scripts/apg-replay-v2.ts v2.2.0, sha256-pinned by the frozen
doc-19 protocol). Baseline policies (A, C15, C15R, F6B, F3B, E1) are
evaluated by the pinned engine itself and consumed here as outcome rows, so
baseline numbers carry ZERO porting drift. This script adds:

  1. SPH replay — a faithful Python port of the TS SHADOW policy
     (apps/api/src/modules/trading/sph/sph-shadow-policy.ts) under the
     engine's exact fill semantics: broker barriers first (SL touch fills at
     -1R; TP touch fills at its R multiple; SL wins a same-bar double touch;
     a close-based -1R also exits at -1R); every policy exit decided on a
     bar's close fills at the NEXT bar's open (or the last bar's close when
     no next bar exists); every exit pays the identical exit-leg cost
     (half-spread + slippage + commission, --cost-scale aware).
  2. ATI_MPH_PROXY — the ATI-001 MPH family (production config defaults,
     ati-settings.ts) under the same fill semantics. The momentum branch
     requires the MHPE forecast model, which does not exist in replay; it is
     inert here exactly as the runtime degrades with no forecast.
  3. Combinations + SINGLE-EXIT ARBITRATION: independently evaluated
     policies are composed by "first signal wins" (earliest signal minute;
     same-minute ties resolved by the higher protected exit R, then a fixed
     priority rank) — one exit per position, no duplicates, no contradictory
     double execution.
  4. The architect two-trade observation replay (USD mode) from the
     committed, architect-verified incident evidence file.
  5. Qualification statistics: paired deltas vs the deployed baseline A with
     seeded trade-level AND day-clustered bootstrap CI95 (Mulberry32, the
     project's established generator), plus the pre-registered 1-SE grid
     selection (doc 28 §5 — frozen before any EVAL run).

Windows used here are CONSUMED research windows ONLY (2026-10-05..2026-12-24,
all labeled consumed in the window inventory). The F6B fresh window
(2026-12-28+) is NEVER touched by this script.

Usage:
  python3 scripts/apg/sph001-replay.py --lifecycles L.jsonl \
      --baseline-outcomes engine-outcomes.jsonl --out-dir results/ --label dev \
      [--config '{"actR":0.4,...}' | --grid] [--cost-scale 2] [--extra-latency-min 1]
  python3 scripts/apg/sph001-replay.py --incidents artifacts/sph001/incident-evidence-20261229.json
"""
from __future__ import annotations

import argparse
import json
import os
from collections import defaultdict

BOOTSTRAP_SEED = 20261229
BOOTSTRAP_N = 2000
EPS = 1e-12

# ── Cost model (identical constants to the pinned engine / TS policy) ───────

INSTRUMENT_SPREAD_PIPS = {
    'EURUSD': 0.6, 'GBPUSD': 0.9, 'USDJPY': 0.7,
    'AUDUSD': 0.8, 'USDCAD': 1.0, 'USDCHF': 1.1,
}
EXIT_SLIPPAGE_PIPS = 0.2
COMMISSION_R = 0.02
DECISION_COST_FALLBACK_R = 0.08


def pip_size(instrument: str) -> float:
    return 0.01 if 'JPY' in instrument.upper() else 0.0001


def exit_cost_r(instrument: str, stop_distance: float, cost_scale: float = 1.0) -> float:
    spread = INSTRUMENT_SPREAD_PIPS.get(instrument.upper(), 1.0) * cost_scale
    leg = (spread / 2 + EXIT_SLIPPAGE_PIPS * cost_scale) * pip_size(instrument)
    if stop_distance <= 0:
        return DECISION_COST_FALLBACK_R * cost_scale
    return max(0.03, leg / stop_distance + COMMISSION_R * cost_scale)


# ── SPH configuration (mirrors clampSphConfig ranges) ──────────────────────

SPH_DEFAULTS = {
    'actR': 0.4, 'ret0': 0.65, 'volMult': 0.25, 'volCapR': 0.15,
    'momentumAware': True, 'reversalAdj': 0.15, 'continuationAdj': 0.15,
    'costMultiple': 1.6, 'beEnabled': True,
}
SPH_RANGES = {
    'actR': (0.1, 1.5), 'ret0': (0.4, 0.9), 'volMult': (0.0, 1.0),
    'volCapR': (0.05, 0.5), 'reversalAdj': (0.0, 0.3),
    'continuationAdj': (0.0, 0.3), 'costMultiple': (1.0, 4.0),
}


def clamp_config(raw: dict) -> dict:
    cfg = dict(SPH_DEFAULTS)
    for key, value in (raw or {}).items():
        if key in ('momentumAware', 'beEnabled'):
            cfg[key] = bool(value)
        elif key in SPH_RANGES:
            lo, hi = SPH_RANGES[key]
            try:
                cfg[key] = min(hi, max(lo, float(value)))
            except (TypeError, ValueError):
                pass
    return cfg


# ── Lifecycle / outcome loading ─────────────────────────────────────────────

def load_lifecycles(path: str) -> list:
    out = []
    with open(path, 'r', encoding='utf-8') as fh:
        for line in fh:
            line = line.strip()
            if line:
                out.append(json.loads(line))
    return out


def load_outcomes(path: str) -> dict:
    """engine outcomes: policy -> lifecycleId -> outcome row.
    Normalized to the common shape used everywhere in this script:
    {exited, signalMinute, exitR, reason}. Engine rows use exitMinute /
    exitReason; RUN_TO_END rows carry exitR=null and are priced by
    price_run_to_end() from the lifecycle's last close."""
    by_policy = defaultdict(dict)
    with open(path, 'r', encoding='utf-8') as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            by_policy[row['policy']][row['lifecycleId']] = {
                'policy': row['policy'],
                'lifecycleId': row['lifecycleId'],
                'exited': bool(row.get('exited')),
                'signalMinute': row.get('exitMinute', row.get('signalMinute')),
                'exitR': row.get('exitR'),
                'reason': row.get('exitReason', row.get('reason')),
            }
    return by_policy


def price_run_to_end(engine: dict, lifecycles: list, cost_scale: float) -> dict:
    """Fill exitR for engine RUN_TO_END rows from the lifecycle's last close
    minus the same exit-leg cost (the engine's own mark convention for an
    unexited window); required so paired deltas and metrics include
    never-exited positions."""
    life_by_id = {
        life.get('lifecycleId') or f"{life['instrument']}-{life['openedAtISO']}": life
        for life in lifecycles
    }
    for rows in engine.values():
        for lid, row in rows.items():
            if row['exitR'] is not None:
                continue
            life = life_by_id.get(lid)
            if not life or not life.get('candles'):
                row['exitR'] = 0.0
                continue
            entry = float(life['entryPrice'])
            stop = float(life['stopLoss'])
            distance = abs(entry - stop)
            sign = 1 if life['direction'] == 'BUY' else -1
            last = life['candles'][-1]
            cost = exit_cost_r(life['instrument'], distance, cost_scale)
            row['exitR'] = round(((last['c'] - entry) * sign) / max(EPS, distance) - cost, 4)
    return engine


# ── SPH replay (faithful port of sph-shadow-policy.ts + engine fills) ───────

def replay_sph(life: dict, cfg: dict, cost_scale: float = 1.0,
               extra_latency_min: int = 0):
    instrument = life['instrument']
    direction = life['direction']
    buy = direction == 'BUY'
    sign = 1 if buy else -1
    entry = float(life['entryPrice'])
    stop = float(life['stopLoss'])
    target = float(life['takeProfit'])
    distance = abs(entry - stop)
    if distance <= 0:
        return None
    candles = life['candles']
    n = len(candles)
    cost_r = exit_cost_r(instrument, distance, cost_scale)
    tp_r = abs(target - entry) / max(EPS, distance)

    def r_of(price: float) -> float:
        return ((price - entry) * sign) / max(EPS, distance)

    state = {
        'gross_hwm_r': 0.0, 'net_hwm_r': 0.0, 'atr': 0.0,
        'adverse_closes': 0, 'favorable_closes': 0, 'momentum': 0.0,
        'activated': False, 'be_recommended': False,
    }
    ranges: list[float] = []
    closes: list[float] = []
    partial_feasible = False
    activation_minute = None

    def fill(signal_minute: int, reason: str, fill_idx: int, barrier_r=None,
             latency: int = 0) -> dict:
        if barrier_r is not None:
            r = barrier_r
        else:
            idx = min(fill_idx + 1 + latency, n - 1)
            ref = candles[idx]
            r = r_of(ref['o'] if idx > fill_idx else ref['c'])
        return {
            'policy': 'SPH', 'lifecycleId': life.get('lifecycleId'),
            'exited': True, 'signalMinute': signal_minute,
            'exitR': round(r - cost_r, 4), 'reason': reason,
        }

    for m in range(n):
        raw = candles[m]
        # ── Broker barriers first (engine semantics) ──────────────────────
        close_r = r_of(raw['c'])
        hit_sl = raw['l'] <= stop if buy else raw['h'] >= stop
        hit_tp = raw['h'] >= target if buy else raw['l'] <= target
        if close_r <= -1 or hit_sl:
            return fill(m, 'STOP', m, barrier_r=-1.0)
        if hit_tp:
            return fill(m, 'TP', m, barrier_r=tp_r)

        # ── State update (the TS policy's earliest-trigger scan) ──────────
        extreme = raw['h'] if buy else raw['l']
        gross = r_of(extreme)
        state['gross_hwm_r'] = max(state['gross_hwm_r'], gross)
        ranges.append(raw['h'] - raw['l'])
        if len(ranges) > 15:
            ranges.pop(0)
        state['atr'] = sum(ranges) / len(ranges)
        if closes:
            move = sign * (raw['c'] - closes[-1])
            if move < 0:
                state['adverse_closes'] += 1
                state['favorable_closes'] = 0
            elif move > 0:
                state['favorable_closes'] += 1
                state['adverse_closes'] = 0
        closes.append(raw['c'])
        if len(closes) >= 4:
            state['momentum'] = sign * (raw['c'] - closes[-4])

        state['net_hwm_r'] = max(0.0, state['gross_hwm_r'] - cost_r)
        net_now_r = close_r - cost_r

        if (not state['activated'] and state['net_hwm_r'] >= cfg['actR']
                and state['net_hwm_r'] >= cfg['costMultiple'] * cost_r):
            state['activated'] = True
            activation_minute = m
        if not state['activated']:
            continue

        # Adaptive retention floor at this bar.
        ret = cfg['ret0']
        reversal = (cfg['momentumAware'] and state['adverse_closes'] >= 3
                    and state['momentum'] < 0 and state['net_hwm_r'] > 0)
        continuation = (cfg['momentumAware'] and
                        (state['favorable_closes'] >= 3 or
                         (state['momentum'] > 0 and close_r >= state['net_hwm_r'] * 0.9)))
        if reversal:
            ret += cfg['reversalAdj']
        if continuation:
            ret -= cfg['continuationAdj']
        ret = min(0.9, max(0.4, ret))
        vol_allowance = min(cfg['volCapR'], cfg['volMult'] * state['atr'] / distance)
        floor_r = max(0.0, ret * state['net_hwm_r'] - vol_allowance)

        # Break-even / partial feasibility records (feasibility only).
        if cfg['beEnabled'] and not state['be_recommended']:
            be_stop = entry + sign * cost_r * distance
            if abs(raw['c'] - be_stop) >= 1e-4:
                state['be_recommended'] = True
        if state['net_hwm_r'] >= 2 * cfg['actR']:
            partial_feasible = True

        if net_now_r <= floor_r:
            out = fill(m, 'HARVEST_RETENTION_FLOOR', m, latency=extra_latency_min)
            out['activationMinute'] = activation_minute
            out['beRecommended'] = state['be_recommended']
            out['partialFeasible'] = partial_feasible
            return out
        if (cfg['momentumAware'] and state['adverse_closes'] >= 4
                and net_now_r <= 0.5 * state['net_hwm_r']):
            out = fill(m, 'HARVEST_CRITICAL_REVERSAL', m, latency=extra_latency_min)
            out['activationMinute'] = activation_minute
            out['beRecommended'] = state['be_recommended']
            out['partialFeasible'] = partial_feasible
            return out

    last = candles[n - 1]
    return {
        'policy': 'SPH', 'lifecycleId': life.get('lifecycleId'),
        'exited': False, 'signalMinute': None,
        'exitR': round(r_of(last['c']) - cost_r, 4), 'reason': 'RUN_TO_END',
        'activationMinute': activation_minute,
        'beRecommended': state['be_recommended'],
        'partialFeasible': partial_feasible,
    }


# ── ATI MPH proxy (production config; momentum branch inert without MHPE) ──

MPH_CFG = {
    'minNetHarvestR': 0.05, 'targetCostMultiple': 1.6, 'maxTargetR': 0.35,
    'earlyCutAdverseR': 0.55, 'earlyWindowMin': 5,
    'trailActivationR': 0.08, 'trailAtrFraction': 0.9,
}


def replay_mph_proxy(life: dict, cost_scale: float = 1.0) -> dict:
    instrument = life['instrument']
    buy = life['direction'] == 'BUY'
    sign = 1 if buy else -1
    entry = float(life['entryPrice'])
    stop = float(life['stopLoss'])
    target = float(life['takeProfit'])
    distance = abs(entry - stop)
    if distance <= 0:
        return None
    candles = life['candles']
    n = len(candles)
    cost_r = exit_cost_r(instrument, distance, cost_scale)
    tp_r = abs(target - entry) / max(EPS, distance)

    def r_of(price: float) -> float:
        return ((price - entry) * sign) / max(EPS, distance)

    def fill(m: int, reason: str, barrier_r=None) -> dict:
        if barrier_r is not None:
            r = barrier_r
        elif m + 1 < n:
            r = r_of(candles[m + 1]['o'])
        else:
            r = r_of(candles[n - 1]['c'])
        return {'policy': 'ATI_MPH_PROXY', 'lifecycleId': life.get('lifecycleId'),
                'exited': True, 'signalMinute': m,
                'exitR': round(r - cost_r, 4), 'reason': reason}

    tightened = None
    peak_price = entry
    adverse_worst = 0.0
    for m in range(n):
        raw = candles[m]
        close_r = r_of(raw['c'])
        hit_sl = raw['l'] <= stop if buy else raw['h'] >= stop
        hit_tp = raw['h'] >= target if buy else raw['l'] <= target
        if close_r <= -1 or hit_sl:
            return fill(m, 'STOP', barrier_r=-1.0)
        if hit_tp:
            return fill(m, 'TP', barrier_r=tp_r)

        fav = raw['h'] if buy else raw['l']
        if (buy and fav > peak_price) or (not buy and fav < peak_price):
            peak_price = fav
        adv = raw['l'] if buy else raw['h']
        adverse_worst = max(adverse_worst, ((entry - adv) * sign) / max(EPS, distance))

        window = candles[max(0, m - 14):m + 1]
        atr15 = sum(c['h'] - c['l'] for c in window) / len(window)

        # 1) Early unsuccessful-entry cut.
        if m + 1 <= MPH_CFG['earlyWindowMin'] and adverse_worst >= MPH_CFG['earlyCutAdverseR']:
            return fill(m, 'MPH_EARLY_CUT')
        # 2) Cost-adjusted, volatility-aware dynamic target.
        cost_target = cost_r * MPH_CFG['targetCostMultiple'] + MPH_CFG['minNetHarvestR']
        vol_floor = 0.12 * (atr15 / max(EPS, distance))
        target_r = min(MPH_CFG['maxTargetR'],
                       max(cost_target, vol_floor, MPH_CFG['minNetHarvestR'] + cost_r))
        if close_r >= target_r:
            return fill(m, 'MPH_TARGET_REACHED')
        # 3) Momentum branch requires the MHPE forecast — inert in replay
        #    (agreement 0), matching the runtime no-forecast degradation.
        # 4) Small-profit trailing (tightened-stop touch fills at the stop).
        if close_r >= MPH_CFG['trailActivationR'] + cost_r and atr15 > 0:
            trail = (peak_price - MPH_CFG['trailAtrFraction'] * atr15 if buy
                     else peak_price + MPH_CFG['trailAtrFraction'] * atr15)
            trail_r = r_of(trail)
            if trail_r >= cost_r:
                tightened = trail
        if tightened is not None:
            hit = raw['l'] <= tightened if buy else raw['h'] >= tightened
            if hit and r_of(tightened) >= cost_r:
                return fill(m, 'MPH_TRAIL', barrier_r=r_of(tightened))

    return {'policy': 'ATI_MPH_PROXY', 'lifecycleId': life.get('lifecycleId'),
            'exited': False, 'signalMinute': None,
            'exitR': round(r_of(candles[n - 1]['c']) - cost_r, 4), 'reason': 'RUN_TO_END'}


# ── Single-exit arbitration (first signal wins; deterministic ties) ─────────

PRIORITY_RANK = ['SPH', 'A', 'ATI_MPH_PROXY', 'F6B', 'C15', 'C15R', 'F3B', 'F1A', 'E1']


def arbitrate(outcomes: list) -> dict:
    """outcomes: independent per-policy outcome rows for ONE lifecycle.
    Emits at most ONE arbitrated exit — never two, never contradictory."""
    exits = [o for o in outcomes if o and o.get('exited')]
    if not exits:
        base = [o for o in outcomes if o][0]
        return {**base, 'policy': 'ARBITRATED', 'reason': 'RUN_TO_END',
                'exited': False, 'arbitratedBy': None}
    earliest = min(o['signalMinute'] for o in exits)
    same_minute = [o for o in exits if o['signalMinute'] == earliest]
    same_minute.sort(key=lambda o: (-o['exitR'], PRIORITY_RANK.index(o['policy'])
                                    if o['policy'] in PRIORITY_RANK else 99))
    winner = same_minute[0]
    return {**winner, 'policy': 'ARBITRATED',
            'reason': f"ARB_{winner['policy']}_{winner['reason']}",
            'arbitratedBy': winner['policy'],
            'suppressed': sorted(o['policy'] for o in same_minute[1:])}


# ── Metrics ─────────────────────────────────────────────────────────────────

def metrics(rows: list, lifecycles: list) -> dict:
    by_id = {life.get('lifecycleId') or f"{life['instrument']}-{life['openedAtISO']}": life
             for life in lifecycles}
    n = len(rows)
    if n == 0:
        return {'n': 0}
    rs = [r['exitR'] for r in rows]
    wins = [r for r in rs if r > 0]
    losses = [r for r in rs if r < 0]
    gross_win = sum(wins)
    gross_loss = abs(sum(losses))
    ordered = sorted(rows, key=lambda r: (by_id.get(r['lifecycleId'], {}).get('openedAtISO', ''),
                                          r['lifecycleId']))
    cum = 0.0
    peak = 0.0
    mdd = 0.0
    for r in ordered:
        cum += r['exitR']
        peak = max(peak, cum)
        mdd = max(mdd, peak - cum)
    # Path references (NOT visible to decisions; reporting only).
    peak_gross = {}
    peak_minute = {}
    for life in lifecycles:
        lid = life.get('lifecycleId') or f"{life['instrument']}-{life['openedAtISO']}"
        buy = life['direction'] == 'BUY'
        sign = 1 if buy else -1
        entry = float(life['entryPrice'])
        distance = abs(entry - float(life['stopLoss']))
        best = -1e9
        best_m = None
        for i, c in enumerate(life['candles']):
            fav = c['h'] if buy else c['l']
            g = ((fav - entry) * sign) / max(EPS, distance)
            if g > best:
                best = g
                best_m = i
        peak_gross[lid] = best
        peak_minute[lid] = best_m
    capture_vals, surrendered, early, missed = [], 0, 0, []
    for r in rows:
        pg = peak_gross.get(r['lifecycleId'], 0.0)
        if pg >= 0.2:
            capture_vals.append(r['exitR'] / pg)
        if pg >= 0.3 and r['exitR'] < 0:
            surrendered += 1
        if r.get('signalMinute') is not None and peak_minute.get(r['lifecycleId']) is not None:
            if r['signalMinute'] < peak_minute[r['lifecycleId']]:
                early += 1
        missed.append(max(0.0, pg - r['exitR']))
    return {
        'n': n,
        'meanR': round(sum(rs) / n, 4),
        'winRate': round(len(wins) / n, 4),
        'profitFactor': round(gross_win / gross_loss, 4) if gross_loss > 0 else None,
        'maxDrawdownR': round(mdd, 4),
        'meanExitMinute': round(
            sum(r['signalMinute'] for r in rows if r.get('signalMinute') is not None)
            / max(1, sum(1 for r in rows if r.get('signalMinute') is not None)), 2),
        'exitedShare': round(sum(1 for r in rows if r.get('exited')) / n, 4),
        'peakCaptureMean': round(sum(capture_vals) / len(capture_vals), 4) if capture_vals else None,
        'surrenderedTrades': surrendered,
        'earlyExitShare': round(early / n, 4),
        'missedContinuationMeanR': round(sum(missed) / n, 4),
    }


# ── Bootstrap (Mulberry32, project generator) ──────────────────────────────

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


def bootstrap_ci(values, seed=BOOTSTRAP_SEED, clusters=None):
    if not values:
        return None, None
    rng = Mulberry32(seed)
    means = []
    if clusters is not None:
        cluster_map = defaultdict(list)
        for v, c in zip(values, clusters):
            cluster_map[c].append(v)
        cluster_list = list(cluster_map.values())
        for _ in range(BOOTSTRAP_N):
            sample = []
            for _ in range(len(cluster_list)):
                sample.extend(cluster_list[rng.below(len(cluster_list))])
            means.append(sum(sample) / len(sample))
    else:
        for _ in range(BOOTSTRAP_N):
            s = sum(values[rng.below(len(values))] for _ in values)
            means.append(s / len(values))
    means.sort()
    return means[int(0.025 * len(means))], means[int(0.975 * len(means))]


def day_of(lifecycle: dict) -> str:
    return lifecycle.get('openedAtISO', '')[:10]


def paired_delta_study(policy_rows: list, base_rows: list, lifecycles: list,
                       policy_name: str, base_name: str = 'A') -> dict:
    by_id = {life.get('lifecycleId') or f"{life['instrument']}-{life['openedAtISO']}": life
             for life in lifecycles}
    pol = {r['lifecycleId']: r for r in policy_rows}
    base = {r['lifecycleId']: r for r in base_rows}
    common = [k for k in pol if k in base]
    deltas = [pol[k]['exitR'] - base[k]['exitR'] for k in common]
    days = [day_of(by_id[k]) for k in common]
    lo_t, hi_t = bootstrap_ci(deltas)
    lo_c, hi_c = bootstrap_ci(deltas, seed=BOOTSTRAP_SEED + 1, clusters=days)
    return {
        'policy': policy_name, 'baseline': base_name, 'n': len(deltas),
        'meanDeltaR': round(sum(deltas) / len(deltas), 4) if deltas else None,
        'tradeLevelCI95': [round(lo_t, 4), round(hi_t, 4)] if deltas else None,
        'dayClusteredCI95': [round(lo_c, 4), round(hi_c, 4)] if deltas else None,
    }


# ── Architect incident replay (USD mode) ────────────────────────────────────

def evaluate_usd_mode(marks, activation_usd, retention):
    activated = False
    activation_at = None
    breach = None
    floor = None
    peak = 0.0
    for m in marks:
        gross = float(m['grossPnlUsd'])
        if gross > peak:
            peak = gross
        if not activated:
            if peak >= activation_usd:
                activated = True
                activation_at = m['observedAtMs']
                floor = retention * peak
            continue
        floor = retention * peak
        if gross <= floor:
            breach = m
            break
    return {
        'activated': activated,
        'activationObservedAtMs': activation_at,
        'breachObservedAtMs': breach['observedAtMs'] if breach else None,
        'breachGrossPnlUsd': breach['grossPnlUsd'] if breach else None,
        'breachLabel': breach.get('label') if breach else None,
        'floorUsd': round(floor, 4) if (activated and (breach or floor)) else None,
        'peakGrossUsd': peak,
        'basis': 'OBSERVED_MARK_ONLY',
    }


def run_incidents(evidence_path: str) -> dict:
    with open(evidence_path, 'r', encoding='utf-8') as fh:
        evidence = json.load(fh)
    results = {}
    for incident in evidence['incidents']:
        marks = incident['verifiedMarkSeries']
        replay = evaluate_usd_mode(
            marks,
            evidence['architectPreliminaryReplay']['activationUsd'],
            evidence['architectPreliminaryReplay']['retention'])
        expected = evidence['architectPreliminaryReplay']['expectedFirstBreach'][incident['id']]
        results[incident['id']] = {
            'instrument': incident['instrument'],
            'positionId': incident['positionId'],
            'tradeUuid': incident['tradeUuid'],
            'verified': incident['verifiedFacts'],
            'replay': replay,
            'architectExpectedBreachUsd': expected,
            'replayMatchesArchitect': (
                replay['breachGrossPnlUsd'] is not None
                and abs(replay['breachGrossPnlUsd'] - expected) < 1e-9
            ),
        }
    return results


# ── Main study ──────────────────────────────────────────────────────────────

def mean_se(values):
    if not values:
        return 0.0, 0.0
    mu = sum(values) / len(values)
    var = sum((v - mu) ** 2 for v in values) / max(1, len(values) - 1)
    return mu, (var ** 0.5) / (len(values) ** 0.5)


def run_study(args) -> None:
    lifecycles = load_lifecycles(args.lifecycles)
    engine = price_run_to_end(load_outcomes(args.baseline_outcomes), lifecycles,
                              args.cost_scale)
    os.makedirs(args.out_dir, exist_ok=True)
    cost_scale = args.cost_scale

    configs = []
    if args.grid:
        for act in [0.25, 0.4, 0.6, 0.8, 1.0]:
            for ret in [0.5, 0.65, 0.8, 0.9]:
                for vol in [0.0, 0.25, 0.5]:
                    for mom in [True, False]:
                        configs.append({**SPH_DEFAULTS, 'actR': act, 'ret0': ret,
                                        'volMult': vol, 'momentumAware': mom})
    else:
        configs.append(clamp_config(json.loads(args.config) if args.config else {}))

    baseline_a = list(engine.get('A', {}).values())
    baseline_a_metrics = metrics(baseline_a, lifecycles)
    mph_rows = [replay_mph_proxy(life, cost_scale) for life in lifecycles]
    mph_rows = [r for r in mph_rows if r]

    results = {'label': args.label, 'costScale': cost_scale, 'nLifecycles': len(lifecycles),
               'configs': [], 'baselines': {}, 'mphProxy': metrics(mph_rows, lifecycles)}

    for name, rows in engine.items():
        if rows:
            results['baselines'][name] = metrics(list(rows.values()), lifecycles)

    best = None
    grid_delta_rows = []
    base_by_id = {r['lifecycleId']: r for r in baseline_a}
    for cfg in configs:
        rows = [replay_sph(life, cfg, cost_scale, args.extra_latency_min) for life in lifecycles]
        rows = [r for r in rows if r]
        m = metrics(rows, lifecycles)
        delta = paired_delta_study(rows, baseline_a, lifecycles,
                                   f"SPH({cfg['actR']},{cfg['ret0']})")
        entry = {'config': cfg, 'metrics': m, 'deltaVsA': delta}
        results['configs'].append(entry)
        if args.grid:
            pol_by_id = {r['lifecycleId']: r for r in rows}
            deltas = [pol_by_id[k]['exitR'] - base_by_id[k]['exitR']
                      for k in pol_by_id if k in base_by_id]
            grid_delta_rows.append((cfg, deltas, entry))
            score = delta['meanDeltaR'] or 0
            if best is None or score > best[0]:
                best = (score, entry)
    if args.grid and best:
        results['gridBestByMeanDelta'] = best[1]
        # ── Pre-registered 1-SE selection (doc 28 §5, frozen before EVAL) ──
        best_mean = best_se = None
        for cfg, deltas, _entry in grid_delta_rows:
            mu, se = mean_se(deltas)
            if best_mean is None or mu > best_mean:
                best_mean, best_se = mu, se
        threshold = best_mean - best_se
        eligible = []
        for cfg, deltas, entry in grid_delta_rows:
            mu, _se = mean_se(deltas)
            if mu >= threshold:
                eligible.append((cfg, entry))

        def selection_key(item):
            cfg, entry = item
            return (-max(0, baseline_a_metrics['surrenderedTrades']
                         - entry['metrics']['surrenderedTrades']),
                    entry['metrics']['earlyExitShare'],
                    cfg['actR'])

        eligible.sort(key=selection_key)
        selected_cfg, selected_entry = eligible[0]
        results['selection1SE'] = {
            'rule': 'within 1 SE of best mean delta vs A; max surrendered '
                    'reduction; fewer early exits; lower actR',
            'bestMeanDeltaR': round(best_mean, 4),
            'bestSE': round(best_se, 4),
            'eligibilityThresholdR': round(threshold, 4),
            'eligibleConfigCount': len(eligible),
            'selectedConfig': selected_cfg,
            'selectedDeltaVsA': selected_entry['deltaVsA'],
            'selectedMetrics': selected_entry['metrics'],
        }

    if args.grid and 'selection1SE' in results:
        cfg = clamp_config(results['selection1SE']['selectedConfig'])
    else:
        cfg = clamp_config(json.loads(args.config) if args.config else SPH_DEFAULTS)
    sph_rows = [replay_sph(life, cfg, cost_scale, args.extra_latency_min)
                for life in lifecycles]
    sph_by_id = {r['lifecycleId']: r for r in sph_rows if r}
    mph_by_id = {r['lifecycleId']: r for r in mph_rows}
    combos = {}
    for combo_name, members in {
        'SPH+A': ['SPH', 'A'],
        'SPH+C15': ['SPH', 'C15'],
        'SPH+F6B': ['SPH', 'F6B'],
        'SPH+A+F6B': ['SPH', 'A', 'F6B'],
        'SPH+MPH': ['SPH', 'ATI_MPH_PROXY'],
        'SPH+A+F6B+MPH': ['SPH', 'A', 'F6B', 'ATI_MPH_PROXY'],
    }.items():
        arb_rows = []
        for life in lifecycles:
            lid = life.get('lifecycleId') or f"{life['instrument']}-{life['openedAtISO']}"
            outs = []
            for member in members:
                if member == 'SPH':
                    outs.append(sph_by_id.get(lid))
                elif member == 'ATI_MPH_PROXY':
                    outs.append(mph_by_id.get(lid))
                else:
                    outs.append(engine.get(member, {}).get(lid))
            outs = [o for o in outs if o]
            if outs:
                arb_rows.append(arbitrate(outs))
        combos[combo_name] = {
            'metrics': metrics(arb_rows, lifecycles),
            'deltaVsA': paired_delta_study(arb_rows, baseline_a, lifecycles, combo_name),
        }
    results['combinations'] = combos
    results['selectedConfig'] = cfg
    results['sphMetrics'] = metrics([r for r in sph_rows if r], lifecycles)
    results['sphDeltaVsA'] = paired_delta_study([r for r in sph_rows if r], baseline_a,
                                                lifecycles, 'SPH')

    out_path = os.path.join(
        args.out_dir,
        f'sph001-{args.label}-cs{cost_scale}'
        f'{"-lat" + str(args.extra_latency_min) if args.extra_latency_min else ""}.json')
    with open(out_path, 'w', encoding='utf-8') as fh:
        json.dump(results, fh, indent=1)
    print(f'wrote {out_path}')
    print(f"\n== SPH-001 study: {args.label} (n={len(lifecycles)}, cost x{cost_scale}) ==")
    for name in ['A', 'C15', 'C15R', 'F6B', 'F3B', 'E1']:
        if name in results['baselines']:
            b = results['baselines'][name]
            print(f"  {name:<14} meanR={b['meanR']:+.4f} PF={b['profitFactor']} "
                  f"MDD={b['maxDrawdownR']} surrendered={b['surrenderedTrades']}")
    s = results['sphMetrics']
    d = results['sphDeltaVsA']
    print(f"  {'SPH':<14} meanR={s['meanR']:+.4f} PF={s['profitFactor']} "
          f"MDD={s['maxDrawdownR']} surrendered={s['surrenderedTrades']}")
    print(f"  SPH - A: mean {d['meanDeltaR']:+.4f} "
          f"tradeCI {d['tradeLevelCI95']} dayCI {d['dayClusteredCI95']}")
    for name, combo in combos.items():
        c = combo['deltaVsA']
        print(f"  {name:<14} meanR={combo['metrics']['meanR']:+.4f} "
              f"delta {c['meanDeltaR']:+.4f} dayCI {c['dayClusteredCI95']}")
    if 'selection1SE' in results:
        sel = results['selection1SE']
        print(f"  1-SE selection: {sel['selectedConfig']} "
              f"(eligible {sel['eligibleConfigCount']}, "
              f"threshold {sel['eligibilityThresholdR']})")


def main() -> None:
    ap = argparse.ArgumentParser(description='IREX-SPH-001 replay and qualification study')
    ap.add_argument('--lifecycles')
    ap.add_argument('--baseline-outcomes')
    ap.add_argument('--out-dir', default='/home/z/my-project/scripts/sph001-results')
    ap.add_argument('--label', default='dev')
    ap.add_argument('--config', default=None, help='JSON config override')
    ap.add_argument('--grid', action='store_true')
    ap.add_argument('--cost-scale', type=float, default=1.0)
    ap.add_argument('--extra-latency-min', type=int, default=0)
    ap.add_argument('--incidents', default=None,
                    help='architect incident evidence JSON (USD-mode replay)')
    args = ap.parse_args()

    if args.incidents:
        results = run_incidents(args.incidents)
        print(json.dumps(results, indent=1))
        if args.out_dir:
            os.makedirs(args.out_dir, exist_ok=True)
            path = os.path.join(args.out_dir, 'sph001-incident-replay.json')
            with open(path, 'w', encoding='utf-8') as fh:
                json.dump(results, fh, indent=1)
            print(f'wrote {path}')
        mismatches = [k for k, v in results.items() if not v['replayMatchesArchitect']]
        if mismatches:
            raise SystemExit(f'INCIDENT REPLAY MISMATCH: {mismatches}')
        print('incident replay matches the architect-verified breach marks exactly')
        return

    if not args.lifecycles or not args.baseline_outcomes:
        ap.error('--lifecycles and --baseline-outcomes are required')
    run_study(args)


if __name__ == '__main__':
    main()
