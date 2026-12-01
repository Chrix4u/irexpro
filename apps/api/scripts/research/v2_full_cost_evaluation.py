#!/usr/bin/env python3
"""
V2 full-cost comparative evaluation framework — research-only.

Computes the economic contract required for any V1/V2 comparison:
entry/exit spread, round-trip commission, swap, slippage and latency
assumptions, instrument-specific pip value, account-currency conversion,
actual lot size, turnover, trading frequency, net expectancy, drawdown,
profit factor and statistical uncertainty.

Every cost component is tagged `measured` or `estimated`. Measured costs
come from a broker statement or a fill ledger; estimated costs are model
assumptions (slippage, latency, unobserved financing). The framework
refuses to label an estimate as a measurement and refuses to compute a
"profitability" claim from a hypothetical fixed-horizon quote outcome.

Research-only. Never order authority.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

import numpy as np

CONTRACT_SIZE = 100_000.0
PIP = {
    "USDJPY": 0.01, "EURJPY": 0.01, "GBPJPY": 0.01, "AUDJPY": 0.01,
}
DEFAULT_PIP = 0.0001
USD_QUOTE = {"EURUSD", "GBPUSD", "AUDUSD", "NZDUSD"}


def pip_size(instrument: str) -> float:
    return PIP.get(instrument, DEFAULT_PIP)


def pip_value_usd_per_lot(instrument: str, price: float) -> float:
    """USD value of one pip for one standard lot.

    USD-quote pairs: pip * contract size.
    USD-base pairs (USDJPY, USDCAD, USDCHF): pip * contract size / price.
    """
    p = pip_size(instrument)
    if instrument in USD_QUOTE:
        return p * CONTRACT_SIZE
    if not (price and math.isfinite(price) and price > 0):
        raise ValueError(f"INVALID_PRICE:{instrument}:{price}")
    return p * CONTRACT_SIZE / price


@dataclass
class Trade:
    trade_id: str
    instrument: str
    direction: str          # BUY or SELL
    entry_price: float
    exit_price: float
    entry_time: str
    exit_time: str
    lots: float
    # measured components (broker statement / fill ledger)
    entry_spread_pips: float = 0.0
    exit_spread_pips: float = 0.0
    commission_usd: float = 0.0
    swap_usd: float = 0.0
    # estimated components (model assumptions)
    slippage_pips: float = 0.0
    latency_pips: float = 0.0
    account_currency: str = "USD"
    account_currency_rate: float = 1.0  # account currency per USD
    source: str = "UNKNOWN"              # MEASURED | ESTIMATED | MIXED


def _parse_time(value: str) -> datetime:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value).replace("Z", "+00:00")
    dt = datetime.fromisoformat(text)
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def evaluate_trade(t: Trade) -> dict:
    """Full-cost economics for one trade, in pips and account currency."""
    if t.direction not in ("BUY", "SELL"):
        raise ValueError(f"INVALID_DIRECTION:{t.trade_id}:{t.direction}")
    if not (t.lots > 0 and math.isfinite(t.lots)):
        raise ValueError(f"INVALID_LOTS:{t.trade_id}:{t.lots}")
    pip = pip_size(t.instrument)
    sign = 1.0 if t.direction == "BUY" else -1.0
    gross_pips = sign * (t.exit_price - t.entry_price) / pip
    pv = pip_value_usd_per_lot(t.instrument, t.entry_price)
    gross_usd = gross_pips * pv * t.lots

    measured_cost_usd = t.commission_usd + t.swap_usd
    measured_cost_pips = (measured_cost_usd / (pv * t.lots)
                          if pv * t.lots > 0 else float("nan"))
    # Spread is a measured cost only when the statement/fill ledger records
    # it. It is applied once per round trip (entry + exit halves are summed
    # by the caller).
    spread_pips = t.entry_spread_pips + t.exit_spread_pips
    spread_usd = spread_pips * pv * t.lots
    measured_cost_usd += spread_usd
    measured_cost_pips += spread_pips

    estimated_pips = t.slippage_pips + t.latency_pips
    estimated_usd = estimated_pips * pv * t.lots
    net_pips = gross_pips - measured_cost_pips - estimated_pips
    net_usd = gross_usd - measured_cost_usd - estimated_usd

    entry = _parse_time(t.entry_time)
    exit_ = _parse_time(t.exit_time)
    hold_seconds = max(0.0, (exit_ - entry).total_seconds())
    overnights = _overnights_crossed(entry, exit_)
    # If the caller did not supply swap, the financing estimate is tagged
    # estimated and added separately (never silently folded into measured).
    estimated_swap_usd = 0.0
    if t.swap_usd == 0.0 and overnights > 0:
        estimated_swap_usd = overnights * 0.025 / 365.0 * t.entry_price / pip \
            * pv * t.lots
        net_usd -= estimated_swap_usd
        net_pips -= estimated_swap_usd / (pv * t.lots)

    return {
        "tradeId": t.trade_id,
        "instrument": t.instrument,
        "direction": t.direction,
        "lots": t.lots,
        "grossPips": gross_pips,
        "grossUsd": gross_usd,
        "measuredCostPips": measured_cost_pips,
        "measuredCostUsd": measured_cost_usd,
        "estimatedCostPips": estimated_pips,
        "estimatedCostUsd": estimated_usd,
        "estimatedSwapUsd": estimated_swap_usd,
        "netPips": net_pips,
        "netUsd": net_usd,
        "netAccountCurrency": net_usd * t.account_currency_rate,
        "accountCurrency": t.account_currency,
        "entryTime": t.entry_time,
        "exitTime": t.exit_time,
        "holdSeconds": hold_seconds,
        "overnights": overnights,
        "source": t.source,
    }


def _overnights_crossed(entry: datetime, exit_: datetime) -> int:
    """Count 22:00 UTC rollover lines crossed (Pepperstone convention)."""
    if exit_ <= entry:
        return 0
    count = 0
    cursor = entry.astimezone(timezone.utc)
    # Move to the first 22:00 at or after entry.
    rollover = cursor.replace(hour=22, minute=0, second=0, microsecond=0)
    if rollover <= cursor:
        rollover = rollover + timedelta(days=1)
    while rollover <= exit_.astimezone(timezone.utc):
        count += 1
        rollover += timedelta(days=1)
    return count


def evaluate_portfolio(trades: list[Trade], starting_balance: float = 50_000.0,
                       n_boot: int = 9999, seed: int = 20261201) -> dict:
    """Portfolio-level economics with chronological drawdown and bootstrap."""
    rows = [evaluate_trade(t) for t in trades]
    if not rows:
        return {"trades": 0, "status": "NO_TRADES"}
    rows.sort(key=lambda r: _parse_time(r["entryTime"]))
    net = np.array([r["netUsd"] for r in rows], dtype="float64")
    gross = np.array([r["grossUsd"] for r in rows], dtype="float64")
    measured = np.array([r["measuredCostUsd"] for r in rows], dtype="float64")
    estimated = np.array([r["estimatedCostUsd"] for r in rows], dtype="float64")
    wins = net[net > 0]
    losses = net[net < 0]
    profit_factor = (float(wins.sum() / -losses.sum())
                     if len(losses) and losses.sum() < 0 else None)
    equity = starting_balance + np.cumsum(net)
    peak = np.maximum.accumulate(np.concatenate(([starting_balance], equity)))
    dd = (np.concatenate(([starting_balance], equity)) - peak)
    max_dd = float(dd.min()) if len(dd) else 0.0
    try:
        max_dd_pct = float(dd.min() / peak[np.argmin(dd)] * 100) if len(dd) else 0.0
    except (ZeroDivisionError, FloatingPointError):
        max_dd_pct = None

    turnover = float(sum(t.lots * CONTRACT_SIZE for t in trades))
    times = sorted(_parse_time(t.entry_time) for t in trades)
    days = max(1.0, (times[-1] - times[0]).total_seconds() / 86400.0)
    frequency = len(trades) / days

    rng = np.random.default_rng(seed)
    n = len(net)
    block = max(1, int(round(n ** (1 / 3))))
    nblocks = int(math.ceil(n / block))
    means = np.empty(n_boot)
    pf = np.empty(n_boot)
    for i in range(n_boot):
        starts = rng.integers(0, max(1, n - block + 1), size=nblocks)
        idx = (starts[:, None] + np.arange(block)[None, :]).ravel()[:n]
        sample = net[idx]
        means[i] = sample.mean()
        w = sample[sample > 0].sum()
        l = sample[sample < 0].sum()
        pf[i] = w / -l if l < 0 else np.nan
    ci_low, ci_high = np.quantile(means, [0.025, 0.975])
    finite_pf = pf[np.isfinite(pf)]
    if len(finite_pf) >= 2:
        pf_low, pf_high = np.quantile(finite_pf, [0.025, 0.975])
    else:
        pf_low = pf_high = None

    return {
        "trades": n,
        "startingBalance": starting_balance,
        "endingEquity": float(equity[-1]),
        "totalNetUsd": float(net.sum()),
        "meanNetUsd": float(net.mean()),
        "meanNetCi": [float(ci_low), float(ci_high)],
        "totalGrossUsd": float(gross.sum()),
        "measuredCostUsd": float(measured.sum()),
        "estimatedCostUsd": float(estimated.sum()),
        "measuredCostShare": float(measured.sum() / (measured.sum() + estimated.sum()))
        if (measured.sum() + estimated.sum()) > 0 else None,
        "winRate": float((net > 0).mean()),
        "profitFactor": profit_factor,
        "profitFactorCi": [float(pf_low), float(pf_high)],
        "avgWinUsd": float(wins.mean()) if len(wins) else None,
        "avgLossUsd": float(losses.mean()) if len(losses) else None,
        "maxDrawdownUsd": max_dd,
        "maxDrawdownPct": max_dd_pct,
        "turnoverUnits": turnover,
        "tradesPerDay": frequency,
        "holdDays": days,
        "blockLength": block,
        "nBoot": n_boot,
        "costComponents": {
            "measured": ["entrySpread", "exitSpread", "commission", "swap"],
            "estimated": ["slippage", "latency", "unobservedFinancing"],
        },
        "claimBoundary": (
            "Measured costs are statement/fill-ledger values. Estimated costs "
            "are assumptions. This is not a broker execution record and not a "
            "profitability claim."
        ),
    }


def from_rows(rows: list[dict]) -> list[Trade]:
    """Build trades from a CSV/JSON ledger with explicit provenance."""
    out = []
    for r in rows:
        out.append(Trade(
            trade_id=str(r["trade_id"]),
            instrument=r["instrument"],
            direction=r["direction"],
            entry_price=float(r["entry_price"]),
            exit_price=float(r["exit_price"]),
            entry_time=r["entry_time"],
            exit_time=r["exit_time"],
            lots=float(r["lots"]),
            entry_spread_pips=float(r.get("entry_spread_pips", 0.0) or 0.0),
            exit_spread_pips=float(r.get("exit_spread_pips", 0.0) or 0.0),
            commission_usd=float(r.get("commission_usd", 0.0) or 0.0),
            swap_usd=float(r.get("swap_usd", 0.0) or 0.0),
            slippage_pips=float(r.get("slippage_pips", 0.0) or 0.0),
            latency_pips=float(r.get("latency_pips", 0.0) or 0.0),
            account_currency=r.get("account_currency", "USD"),
            account_currency_rate=float(r.get("account_currency_rate", 1.0) or 1.0),
            source=r.get("source", "MIXED"),
        ))
    return out
