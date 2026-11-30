#!/usr/bin/env python3
"""
V2 TM — the research-only AI Trade Management Engine (SIG-B2).

Implements the frozen pre-registration
docs/research/AI_ENGINE_V2_TM_PREREGISTRATION_20261130.md:

  - identical entries for every policy (hourly grid, continuation
    direction, next-M1-open entry, 1xATR24h risk unit);
  - six pre-registered policies (P0 naive .. P5 cost-aware);
  - M1-path simulation with first-passage barriers, close-based
    trailing protection, duration time-exits, Pepperstone Razor RT
    costs + 2.5% p.a. financing per 22:00 UTC line crossed;
  - vectorised per-trade walk (numpy first-passage + cummax trailing);
  - portfolio accounting (1% risk per trade, 1 concurrent position per
    pair) for max drawdown and profit factor.

Research-only. Never order authority. No production imports.
"""

from __future__ import annotations

import math

import numpy as np

import v2_sig_core as core

TRAIL_ACTIVATE_FRAC = 0.5   # activate once favourable >= 0.5 x TP dist
TRAIL_DIST_FRAC = 0.5       # trail 0.5 x clipped MAE behind best price
DURATION_MULT = 1.25        # time exit at 1.25 x predicted duration
TP_CAPTURE_FRAC = 0.8       # target at 80% of predicted MFE
COST_FILTER_MULT = 3.0      # skip if predicted pips < 3 x RT cost pips


def clip01atr(x: float, lo: float, hi: float) -> float:
    return float(min(hi, max(lo, float(x))))


def policy_params(policy: str, mag, mfe, mae, dur_s, rt_cost_pips,
                  entry_price, pip):
    """Frozen per-trade parameters. mag in log-return units; mfe/mae in
    ATR units; dur_s in seconds; rt_cost_pips for the pair."""
    sl_atr = 1.0
    tp_atr = 1.0
    if policy in ("P1", "P2", "P3", "P4", "P5"):
        sl_atr = clip01atr(mae, 0.5, 2.0)
        tp_atr = clip01atr(TP_CAPTURE_FRAC * mfe, 0.5, 3.0)
    max_hold_s = 240 * 60
    if policy in ("P2", "P4", "P5"):
        max_hold_s = min(240 * 60, DURATION_MULT * dur_s)
    trailing = policy in ("P3", "P4", "P5")
    take = True
    if policy == "P5":
        pred_pips = abs(mag) * entry_price / pip
        take = pred_pips >= COST_FILTER_MULT * rt_cost_pips
    return {"sl_atr": sl_atr, "tp_atr": tp_atr, "max_hold_s": max_hold_s,
            "trailing": trailing, "take": take}


def simulate_trade(m1, i0, i1, direction_long, atr, params, cost_fn,
                   dec_time, entry_price=None, entry_tick_path=None):
    """Walk one trade on the M1 path.

    i0 = entry bar index (trade opens at its open); the decision bar is
    i0-1. i1 = last bar of the horizon window (inclusive). Time exits
    are referenced to the DECISION time (campaign parity: the horizon
    ends at dec_time + hold). Returns a dict with exit reason/time/
    price, net pips/ATR, MFE-to-exit and stop distance in ATR.

    entry_price: ACTUAL executed entry price override (TM2 Amendment
    #2 — actual V1 DEMO fills, never silently substituted bar opens).
    None keeps the campaign-parity bar-open entry. The basis delta is
    reported as entry_basis_offset.

    entry_tick_path: optional post-fill tick prices inside the entry
    bar (review finding 5). When the actual fill is INTRAMINUTE
    (entry_price differs from the entry-bar open), the containing
    bar's OHLC extremes cannot be attributed to the trade — they may
    pre-date the fill. The entry bar is then represented by post-fill
    observations ONLY: the tick path when provided, otherwise its
    CLOSE (the one definitely-post-fill price) — a conservative,
    explicitly disclosed treatment (entry_path_basis). When the removed
    entry-bar extreme had crossed a barrier, the true outcome is
    unknowable from bars alone and the trade is flagged
    ambiguous_entry_bar (reported, never silently resolved).

    Execution realism (review findings 2026-11-30):
      - a close-triggered trailing exit is booked at the OBSERVED CLOSE
        of the trigger bar (the executable price), never at the ideal
        trailing level (gap-safe, conservative);
      - a stop-loss triggered by a bar that OPENS beyond the stop level
        fills at that open (gap-through), never at the stop level;
      - take-profit limit fills at the target (never better).
    """
    o = m1["o"].to_numpy(); h = m1["h"].to_numpy()
    l = m1["l"].to_numpy(); c = m1["c"].to_numpy()
    ct = m1["ct"].to_numpy()
    if i1 is None or i1 <= i0 or not (atr > 0):
        return None
    s = 1.0 if direction_long else -1.0
    bar_open = float(o[i0])
    entry = float(entry_price) if entry_price is not None else bar_open
    entry_t = int(ct[i0])
    sl_d = params["sl_atr"] * atr
    tp_d = params["tp_atr"] * atr

    # full-bar excursions (campaign-parity basis)
    if direction_long:
        fav_full = h[i0:i1 + 1].astype("float64") - entry
        adv_full = entry - l[i0:i1 + 1].astype("float64")
    else:
        fav_full = entry - l[i0:i1 + 1].astype("float64")
        adv_full = h[i0:i1 + 1].astype("float64") - entry
    fav = fav_full.copy()
    adv = adv_full.copy()

    # Intraminute actual fill (review finding 5): the entry bar is
    # represented by post-fill observations only.
    intraminute = entry_price is not None and entry != bar_open
    ambiguous_entry_bar = False
    if intraminute:
        if entry_tick_path is not None and len(entry_tick_path):
            ticks = np.asarray(entry_tick_path, dtype="float64")
            # the fill itself is the first post-fill observation (offset
            # 0), so excursions are floored at zero
            fav[0] = max(0.0, float(np.max(s * (ticks - entry))))
            adv[0] = max(0.0, float(np.max(-s * (ticks - entry))))
            entry_path_basis = "tick"
        else:
            off0 = s * (float(c[i0]) - entry)
            fav[0] = max(0.0, off0)
            adv[0] = max(0.0, -off0)
            entry_path_basis = "actual_close_only"
            # the removed entry-bar extreme may have crossed a barrier
            # post-fill — unknowable from bars; flag, never book
            if fav_full[0] >= tp_d or adv_full[0] >= sl_d:
                ambiguous_entry_bar = True
    else:
        entry_path_basis = "bar_open"

    cc = s * (c[i0:i1 + 1].astype("float64") - entry)
    t = ct[i0:i1 + 1]
    n = len(t)

    # time exit: last bar whose close time <= dec_time + max_hold
    t_exit_limit = int(dec_time) + params["max_hold_s"]
    k_time = int(np.searchsorted(t, t_exit_limit, side="right")) - 1
    k_time = max(0, min(n - 1, k_time))

    tp_mask = fav >= tp_d
    sl_mask = adv >= sl_d
    k_tp = int(np.argmax(tp_mask)) if tp_mask.any() else n
    k_sl = int(np.argmax(sl_mask)) if sl_mask.any() else n

    k_tr, tr_level = n, None
    if params["trailing"]:
        best_prev = np.maximum.accumulate(np.concatenate([[0.0], fav]))[:-1]
        act = TRAIL_ACTIVATE_FRAC * tp_d
        active = best_prev >= act
        hit = active & (cc <= best_prev - TRAIL_DIST_FRAC * sl_d)
        if hit.any():
            k_tr = int(np.argmax(hit))
            tr_level = float(best_prev[k_tr] - TRAIL_DIST_FRAC * sl_d)
            # executable price: the observed close that triggered the
            # trail is always <= the ideal trailing level (never book
            # the ideal level on a gap — review finding 3)
            tr_exec = float(min(tr_level, cc[k_tr]))
        else:
            tr_exec = None

    # stop-loss gap-through: if the trigger bar OPENS beyond the stop,
    # the stop cannot fill at the stop level — fill at that open
    # (k_sl is slice-relative: the absolute bar is i0 + k_sl). On the
    # INTRAMINUTE entry bar the open is PRE-FILL information: a close-
    # based stop trigger books at the worse of the stop level and the
    # observed close (gap-safe), never the pre-fill open.
    sl_exec = -sl_d
    if k_sl < n:
        if intraminute and k_sl == 0:
            sl_exec = min(sl_exec, float(cc[k_sl]))
        else:
            gap_off = s * (float(o[i0 + k_sl]) - entry)
            if gap_off < -sl_d:
                sl_exec = gap_off

    # events strictly within the time-exit bar; same-bar ties resolved
    # conservatively: SL (0) > trailing (1) > TP (2); time exit wins
    # against any event after k_time
    events = []
    if k_sl <= k_time:
        events.append((k_sl, 0, "sl", sl_exec))
    if k_tr <= k_time:
        events.append((k_tr, 1, "trail", tr_exec))
    if k_tp <= k_time:
        events.append((k_tp, 2, "tp", tp_d))
    if events:
        events.sort(key=lambda e: (e[0], e[1]))
        k, reason, exit_off = events[0][0], events[0][2], float(events[0][3])
        exit_t = int(t[k])
    else:
        k, reason = k_time, "time"
        exit_t = int(t[k])
        exit_off = float(cc[k])

    costs = cost_fn(entry, entry_t, exit_t)
    pip = costs["pip"]
    atr_pips = atr / pip
    net_pips = exit_off / pip - costs["roundTripPips"] \
        - costs["financingPips"]
    net_atr = net_pips / atr_pips if atr_pips > 0 else float("nan")
    mfe_exit = float(np.max(fav[:k + 1])) / atr
    # Exit price and the cost components are returned so monetary (USD)
    # outcomes can be converted at the EXIT price with actual lot sizes
    # (TM2 Amendment #4 — never an entry-pip-value approximation).
    exit_price = float(entry + s * exit_off)
    return {
        "entry_time": entry_t, "exit_time": exit_t, "reason": reason,
        "bars_held": int(k + 1),
        "entry_price": float(entry),
        "exit_price": exit_price,
        "entry_bar_open": bar_open,
        "entry_basis_offset": float(entry - bar_open),
        "entry_path_basis": entry_path_basis,
        "ambiguous_entry_bar": bool(ambiguous_entry_bar),
        "gross_atr": float(exit_off / atr), "net_atr": float(net_atr),
        "net_pips": float(net_pips),
        "cost_pips": float(costs["roundTripPips"] + costs["financingPips"]),
        "spread_pips": float(costs.get("spreadPips", 0.0)),
        "slippage_pips": float(costs.get("slippagePips", 0.0)),
        "commission_pips": float(costs.get("commissionPips", 0.0)),
        "financing_pips": float(costs.get("financingPips", 0.0)),
        "mfe_exit_atr": mfe_exit, "stop_atr": params["sl_atr"],
        "hold_s": int(exit_t - entry_t),
    }


def portfolio(trades, risk_frac=0.01, start_equity=1.0):
    """Event-time portfolio accounting (review findings 1+2, 2026-11-30).

    Monetary P&L and risk are LOCKED AT ENTRY against the settled
    equity at that moment and settled BY ADDITION:

      pnl_usd  = (net_atr / stop_atr) * risk_frac * equity_at_entry
      risk_usd = risk_frac * equity_at_entry

    Two overlapping trades entered at equity 100 that each earn +10%
    of entry equity settle to 100 + 10 + 10 = 120 — NOT the compounded
    121 (multiplicative settlement double-counts compounding across
    concurrent positions whose outcomes were never available at entry).

    Aggregate risk exposure is MONETARY relative to CURRENT settled
    equity (locked_risk_usd / eq), never a sum of fixed fractions.

    Other rules (identical for every policy):
      - trades are processed in ENTRY order; before sizing a new entry,
        every open trade whose EXIT precedes the new entry is settled
        first (exit-order settlement, so realized P&L is only available
        after it actually realizes);
      - position size is locked at ENTRY from SETTLED equity only;
      - one concurrent position per pair (busy rule, unchanged);
      - explicit insolvency: settled equity <= 0 halts the portfolio
        (remaining trades unbooked, counted);
      - a trade dict may carry take=False (P5 veto) — counted as an
        abstention, never booked (all-decision accounting).

    Drawdown is computed on the settled-equity curve (realized-only
    basis, disclosed as such).
    """
    import heapq

    eq = start_equity
    peak = eq
    max_dd = 0.0
    busy_until = {}
    open_trades = []   # heap of (exit_time, seq, trade, pnl_usd, risk_usd)
    seq = 0
    wins, losses = [], []
    abstentions = 0
    taken = 0
    insolvency = False
    unbooked = 0
    max_concurrent = 0
    locked_risk_usd = 0.0
    max_risk_exposure_ratio = 0.0
    events = []        # [exit_time, settled_equity] pairs

    def settle(through_time):
        """Book every open trade whose exit_time <= through_time."""
        nonlocal eq, peak, max_dd, locked_risk_usd, insolvency
        nonlocal max_risk_exposure_ratio
        while open_trades and open_trades[0][0] <= through_time:
            exit_t, _, _, pnl_usd, risk_usd = heapq.heappop(open_trades)
            locked_risk_usd -= risk_usd
            eq += pnl_usd                    # additive settlement
            peak = max(peak, eq)
            max_dd = max(max_dd, (peak - eq) / peak) if peak > 0 else max_dd
            if eq > 0:
                max_risk_exposure_ratio = max(max_risk_exposure_ratio,
                                              locked_risk_usd / eq)
            events.append([int(exit_t), round(eq, 12)])
            if eq <= 0:
                insolvency = True

    for tr in sorted(trades, key=lambda x: x["entry_time"]):
        if insolvency:
            unbooked += 1
            continue
        if tr.get("take") is False:
            abstentions += 1
            continue
        p = tr["pair"]
        if tr["entry_time"] < busy_until.get(p, 0):
            continue  # skipped: identical concurrency rule for every policy
        settle(tr["entry_time"])     # realized P&L available at entry time
        if insolvency or eq <= 0:
            insolvency = True
            unbooked += 1
            continue
        # Lock monetary P&L and risk at entry (review finding 1).
        entry_eq = eq
        pnl_usd = tr["net_atr"] / tr["stop_atr"] * risk_frac * entry_eq
        risk_usd = risk_frac * entry_eq
        heapq.heappush(open_trades,
                       (tr["exit_time"], seq, tr, pnl_usd, risk_usd))
        seq += 1
        locked_risk_usd += risk_usd
        max_concurrent = max(max_concurrent, len(open_trades))
        if eq > 0:
            max_risk_exposure_ratio = max(max_risk_exposure_ratio,
                                          locked_risk_usd / eq)
        busy_until[p] = tr["exit_time"]
        taken += 1
        (wins if pnl_usd > 0 else losses).append(abs(pnl_usd))

    settle(float("inf"))             # settle everything still open
    pf = (sum(wins) / sum(losses)) if losses and sum(losses) > 0 else \
        (float("inf") if wins else 0.0)
    return {"final_equity": eq, "max_drawdown": max_dd, "profit_factor": pf,
            "taken": taken, "wins": len(wins), "losses": len(losses),
            "abstentions": abstentions, "insolvency": insolvency,
            "unbooked_after_insolvency": unbooked,
            "max_concurrent_positions": max_concurrent,
            "max_risk_exposure_ratio": max_risk_exposure_ratio,
            "locked_risk_basis": "monetary vs current settled equity",
            "settlement_events": events,
            "equity_basis": "entry-locked monetary P&L, additive "
                            "settlement (realized-only drawdown)"}


def block_boot_mean(x, n_boot=9999, seed=core.SIG_SEED):
    """Moving-block bootstrap of the mean (dependence-aware)."""
    v = np.asarray(x, dtype="float64")
    v = v[np.isfinite(v)]
    return core.moving_block_bootstrap(v, n_boot=n_boot, seed=seed)


def paired_boot_diff(x, y, n_boot=9999, seed=core.SIG_SEED):
    """Paired moving-block bootstrap of mean(x) - mean(y) on aligned
    trades (same rows; x/y same length)."""
    x = np.asarray(x, dtype="float64")
    y = np.asarray(y, dtype="float64")
    ok = np.isfinite(x) & np.isfinite(y)
    x, y = x[ok], y[ok]
    n = len(x)
    if n < 8:
        return {"n": n, "diff": float("nan"), "low": None, "high": None,
                "p": None}
    blk = core.choose_block_length(n, core.lag1_autocorr(x - y))
    rng = np.random.default_rng(seed)
    nblocks = int(math.ceil(n / blk))
    stats = np.empty(n_boot)
    for i in range(n_boot):
        starts = rng.integers(0, n - blk + 1, size=nblocks)
        idx = (starts[:, None] + np.arange(blk)[None, :]).ravel()[:n]
        stats[i] = x[idx].mean() - y[idx].mean()
    lo, hi = np.quantile(stats, [0.025, 0.975])
    tail_low = (float(np.count_nonzero(stats <= 0)) + 1) / (n_boot + 1)
    tail_high = (float(np.count_nonzero(stats >= 0)) + 1) / (n_boot + 1)
    return {"n": n, "diff": float(x.mean() - y.mean()),
            "low": float(lo), "high": float(hi),
            "p": float(min(1.0, 2 * min(tail_low, tail_high))),
            "blockLength": blk, "nBoot": n_boot}
