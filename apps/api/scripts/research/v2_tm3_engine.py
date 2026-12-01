#!/usr/bin/env python3
"""
V2 TM3 — exit-intelligence engine (SIG-TM3 pre-registration:
docs/research/AI_ENGINE_V2_TM3_PREREGISTRATION_20261130.md).

Extends the FROZEN TM engine (`v2_tm_engine.py`, imported, never
modified) with three pre-registered exit mechanisms:

  APR  adaptive profit retention — a two-tier profit-lock ladder
       (cost-covered breakeven at 0.60 x TP, then 0.50 x TP at 0.85);
  ELD  early loss detection — close-based cut when a trade is halfway
       to its stop with <15% target progress after 30% of E[dur];
  DET  dynamic exit timing — duration multiple by predicted-magnitude
       tercile {1.0, 1.25, 1.5};
  REGIME — a fixed vol-regime -> mechanism map (LOW/MID/HIGH by
       ATR24h dev quartiles).

Same-bar event priority (conservative): SL > lock > early_cut >
trailing > TP; the time exit beats any event after k_time. All new
close-based exits book at the OBSERVED CLOSE (executable, gap-safe).

PARITY REQUIREMENT (permanent truth-table): when the new rules are
inert (no lock, no early cut, duration multiple 1.25, trail fracs
0.5/0.5), simulate_trade_tm3 must reproduce the frozen engine's
simulate_trade BIT-EXACTLY on identical inputs.

Research-only. Never order authority.
"""

from __future__ import annotations

import numpy as np

import v2_sig_core as core
import v2_tm_engine as tm

# ---- pre-registered constants (AI_ENGINE_V2_TM3_PREREGISTRATION §3/§5) ----
LOCK_TIER1_TRIGGER = 0.60      # fav >= 0.60 x tp_d -> breakeven floor
LOCK_TIER2_TRIGGER = 0.85      # fav >= 0.85 x tp_d -> 0.50 x tp_d floor
LOCK_TIER2_FLOOR = 0.50        # floor at 0.50 x tp_d (gross offset)
EARLY_CUT_TIME_FRAC = 0.30     # elapsed >= 0.30 x E[dur]
EARLY_CUT_ADV_FRAC = 0.50      # adverse >= 0.50 x sl_d
EARLY_CUT_FAV_FRAC = 0.15      # favourable < 0.15 x tp_d
DET_MULT_LOW, DET_MULT_MID, DET_MULT_HIGH = 1.0, 1.25, 1.5
# dev-derived cutpoints (frozen into the pre-registration §5)
PMAG_T1, PMAG_T2 = 0.00129416, 0.00157524
ATR24H_Q25, ATR24H_Q75 = 0.00116834, 0.00204
TRAIL_DIST_LOW, TRAIL_DIST_HIGH = 0.35, 0.65
# sessions (UTC decision hour)
SESSIONS = (("asia", 0, 7), ("london", 7, 13), ("ny", 13, 21),
            ("late", 21, 24))

REASON_PRIORITY = {"sl": 0, "lock": 1, "early_cut": 2, "trail": 3,
                   "tp": 4}


def session_of(dec_time: int) -> str:
    """Pre-registered UTC session bucket of a decision time."""
    import datetime as _dt
    h = _dt.datetime.fromtimestamp(int(dec_time), _dt.timezone.utc).hour
    for name, lo, hi in SESSIONS:
        if lo <= h < hi:
            return name
    return "late"


def vol_regime(atr24h: float) -> str:
    """LOW < q25 < MID < q75 < HIGH (dev quartiles, pre-registered)."""
    if not np.isfinite(atr24h):
        return "MID"
    if atr24h < ATR24H_Q25:
        return "LOW"
    if atr24h > ATR24H_Q75:
        return "HIGH"
    return "MID"


def det_mult(pred_mag: float) -> float:
    """Duration-exit multiple by predicted-magnitude tercile."""
    if pred_mag < PMAG_T1:
        return DET_MULT_LOW
    if pred_mag < PMAG_T2:
        return DET_MULT_MID
    return DET_MULT_HIGH


def arm_params(arm: str, mag, mfe, mae, dur_s, rt_cost_pips,
               entry_price, pip, atr, atr24h):
    """Frozen per-arm parameters. Q0/Q1 reproduce the frozen engine's
    P0/P4 exactly; Q2..Q6 add the pre-registered mechanisms.

    rt_cost_pips: round-trip transaction cost in pips (spread +
    commission + slippage; NO financing — the lock floor is set at
    entry and financing lines crossed later are disclosed as uncovered).
    """
    # common P4 barrier construction (frozen engine parity)
    sl_atr = tm.clip01atr(mae, 0.5, 2.0)
    tp_atr = tm.clip01atr(tm.TP_CAPTURE_FRAC * mfe, 0.5, 3.0)
    base = {
        "sl_atr": sl_atr, "tp_atr": tp_atr,
        "max_hold_s": float(min(240 * 60, tm.DURATION_MULT * dur_s)),
        "trailing": True,
        "trail_activate_frac": tm.TRAIL_ACTIVATE_FRAC,
        "trail_dist_frac": tm.TRAIL_DIST_FRAC,
        "lock": False, "early_cut": False,
        "take": True,
    }
    if arm == "Q0":                      # naive baseline (frozen P0)
        return {"sl_atr": 1.0, "tp_atr": 1.0,
                "max_hold_s": 240 * 60.0, "trailing": False,
                "trail_activate_frac": tm.TRAIL_ACTIVATE_FRAC,
                "trail_dist_frac": tm.TRAIL_DIST_FRAC,
                "lock": False, "early_cut": False, "take": True}
    if arm == "Q1":                      # P4 (frozen)
        return base
    if arm == "Q2":                      # + APR
        out = dict(base)
        out["lock"] = True
        out["rt_cost_price"] = rt_cost_pips * pip
        return out
    if arm == "Q3":                      # + ELD
        out = dict(base)
        out["early_cut"] = True
        out["dur_pred_s"] = float(dur_s)
        return out
    if arm == "Q4":                      # + DET
        out = dict(base)
        out["max_hold_s"] = float(min(240 * 60,
                                       det_mult(abs(mag)) * dur_s))
        return out
    if arm == "Q5":                      # REGIME map
        regime = vol_regime(atr24h)
        out = dict(base)
        if regime == "LOW":
            out["early_cut"] = True
            out["dur_pred_s"] = float(dur_s)
            out["trail_dist_frac"] = TRAIL_DIST_LOW
        elif regime == "HIGH":
            out["lock"] = True
            out["rt_cost_price"] = rt_cost_pips * pip
            out["trail_dist_frac"] = TRAIL_DIST_HIGH
            out["max_hold_s"] = float(min(240 * 60, DET_MULT_HIGH * dur_s))
        return out
    if arm == "Q6":                      # APR + ELD + DET combined
        out = dict(base)
        out["lock"] = True
        out["rt_cost_price"] = rt_cost_pips * pip
        out["early_cut"] = True
        out["dur_pred_s"] = float(dur_s)
        out["max_hold_s"] = float(min(240 * 60,
                                       det_mult(abs(mag)) * dur_s))
        return out
    raise ValueError(f"unknown arm {arm}")


ARMS = ("Q0", "Q1", "Q2", "Q3", "Q4", "Q5", "Q6")


def simulate_trade_tm3(m1, i0, i1, direction_long, atr, params, cost_fn,
                       dec_time, entry_price=None, entry_tick_path=None):
    """Walk one trade on the M1 path under the extended rule set.

    Identical conventions to the frozen engine's simulate_trade
    (conservative same-bar ties, trailing at the observed close, SL
    gap-through fills, time exits referenced to the decision time);
    adds lock / early_cut events under the pre-registered priority
    SL > lock > early_cut > trail > TP.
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

    if direction_long:
        fav_full = h[i0:i1 + 1].astype("float64") - entry
        adv_full = entry - l[i0:i1 + 1].astype("float64")
    else:
        fav_full = entry - l[i0:i1 + 1].astype("float64")
        adv_full = h[i0:i1 + 1].astype("float64") - entry
    fav = fav_full.copy()
    adv = adv_full.copy()

    intraminute = entry_price is not None and entry != bar_open
    ambiguous_entry_bar = False
    if intraminute:
        if entry_tick_path is not None and len(entry_tick_path):
            ticks = np.asarray(entry_tick_path, dtype="float64")
            fav[0] = max(0.0, float(np.max(s * (ticks - entry))))
            adv[0] = max(0.0, float(np.max(-s * (ticks - entry))))
            entry_path_basis = "tick"
        else:
            off0 = s * (float(c[i0]) - entry)
            fav[0] = max(0.0, off0)
            adv[0] = max(0.0, -off0)
            entry_path_basis = "actual_close_only"
            if fav_full[0] >= tp_d or adv_full[0] >= sl_d:
                ambiguous_entry_bar = True
    else:
        entry_path_basis = "bar_open"

    cc = s * (c[i0:i1 + 1].astype("float64") - entry)
    t = ct[i0:i1 + 1]
    n = len(t)

    t_exit_limit = int(dec_time) + params["max_hold_s"]
    k_time = int(np.searchsorted(t, t_exit_limit, side="right")) - 1
    k_time = max(0, min(n - 1, k_time))

    tp_mask = fav >= tp_d
    sl_mask = adv >= sl_d
    k_tp = int(np.argmax(tp_mask)) if tp_mask.any() else n
    k_sl = int(np.argmax(sl_mask)) if sl_mask.any() else n

    # ---- trailing (parameterized fracs; frozen engine parity at 0.5/0.5)
    k_tr, tr_exec = n, None
    if params["trailing"]:
        best_prev = np.maximum.accumulate(
            np.concatenate([[0.0], fav]))[:-1]
        act = params["trail_activate_frac"] * tp_d
        active = best_prev >= act
        hit = active & (cc <= best_prev
                        - params["trail_dist_frac"] * sl_d)
        if hit.any():
            k_tr = int(np.argmax(hit))
            tr_level = float(best_prev[k_tr]
                             - params["trail_dist_frac"] * sl_d)
            tr_exec = float(min(tr_level, cc[k_tr]))

    # ---- SL gap-through fill (frozen engine parity)
    sl_exec = -sl_d
    if k_sl < n:
        if intraminute and k_sl == 0:
            sl_exec = min(sl_exec, float(cc[k_sl]))
        else:
            gap_off = s * (float(o[i0 + k_sl]) - entry)
            if gap_off < -sl_d:
                sl_exec = gap_off

    # ---- APR profit-lock ladder (new, pre-registered §3.1)
    k_lock = n
    if params.get("lock"):
        best_prev = np.maximum.accumulate(
            np.concatenate([[0.0], fav]))[:-1]
        f1 = float(params.get("rt_cost_price", 0.0))
        f2 = LOCK_TIER2_FLOOR * tp_d
        floor = np.where(best_prev >= LOCK_TIER2_TRIGGER * tp_d, f2,
                         np.where(best_prev >= LOCK_TIER1_TRIGGER * tp_d,
                                  f1, -np.inf))
        lock_mask = (floor > -np.inf) & (cc <= floor)
        if lock_mask.any():
            k_lock = int(np.argmax(lock_mask))

    # ---- ELD early loss detection (new, pre-registered §3.2)
    k_ec = n
    if params.get("early_cut"):
        elapsed = (t - int(dec_time)).astype("float64")
        ec_mask = (np.arange(n) >= 1) \
            & (elapsed >= EARLY_CUT_TIME_FRAC * params["dur_pred_s"]) \
            & (adv >= EARLY_CUT_ADV_FRAC * sl_d) \
            & (fav < EARLY_CUT_FAV_FRAC * tp_d)
        if ec_mask.any():
            k_ec = int(np.argmax(ec_mask))

    # ---- event resolution: SL > lock > early_cut > trail > TP
    events = []
    if k_sl <= k_time:
        events.append((k_sl, 0, "sl", sl_exec))
    if k_lock <= k_time:
        events.append((k_lock, 1, "lock", float(cc[k_lock])))
    if k_ec <= k_time:
        events.append((k_ec, 2, "early_cut", float(cc[k_ec])))
    if k_tr <= k_time:
        events.append((k_tr, 3, "trail", tr_exec))
    if k_tp <= k_time:
        events.append((k_tp, 4, "tp", tp_d))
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
    exit_price = float(entry + s * exit_off)
    return {
        "entry_time": entry_t, "exit_time": exit_t, "reason": reason,
        "bars_held": int(k + 1),
        "entry_price": float(entry), "exit_price": exit_price,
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
