#!/usr/bin/env python3
"""IREX-APG-001 Phase 1: trade lifecycle / profit-giveback forensics analyzer.

Consumes the CSV produced by trade-forensics-export.sql (or any trade store with
the same columns) and produces:
  - trade-lifecycle-analysis.csv   per-trade MFE/MAE/giveback/Profit Capture Ratio
  - profit-giveback-analysis.csv   per-trade giveback event quantiles + classes
  - baseline-performance.json      aggregate baseline for APG acceptance comparison

All monetary figures are ACCOUNT-CURRENCY-SCOPED per trade; aggregates are never
summed across currencies (per-trade R-normalized aggregation instead).

Usage:
  python3 analyze_trade_forensics.py --input trade-forensics.csv \
      --out-dir artifacts/apg [--account-type DEMO] [--priority-from 2026-12-21]
"""
from __future__ import annotations

import argparse
import csv
import json
import math
import statistics
import sys
from dataclasses import dataclass, field, asdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional


@dataclass
class TradeRow:
    trade_id: str
    instrument: str
    direction: str
    entry_price: float
    original_stop_loss: float
    original_take_profit: float
    opened_at: datetime
    closed_at: datetime
    close_reason: str
    realised_pnl: float
    mfe_broker_net: float
    mae_broker_net: float
    giveback_broker_net: float
    path_observation_count: int
    initial_risk_pnl: Optional[float]
    strategy_route: Optional[str]
    hold_minutes: float
    account_currency: str
    account_type: str
    broker_id: str


@dataclass
class LifecycleRecord:
    trade_id: str
    instrument: str
    direction: str
    strategy_route: str
    account_type: str
    account_currency: str
    hold_minutes: float
    close_reason: str
    initial_risk_pnl: Optional[float]
    mfe_broker_net: float
    mae_broker_net: float
    final_pnl: float
    giveback_broker_net: float
    mfe_r: Optional[float]
    mae_r: Optional[float]
    final_r: Optional[float]
    giveback_r: Optional[float]
    profit_capture_ratio: Optional[float]
    winner_to_loser: bool
    peak_age_at_close_minutes: Optional[float]
    giveback_class: str
    small_profit_unprotected: bool


@dataclass
class Aggregate:
    trades: int = 0
    by_close_reason: dict = field(default_factory=dict)
    by_route: dict = field(default_factory=dict)
    winners: int = 0
    losers: int = 0
    winner_to_loser_count: int = 0
    winner_to_loser_rate: Optional[float] = None
    mean_giveback_r: Optional[float] = None
    median_giveback_r: Optional[float] = None
    p90_giveback_r: Optional[float] = None
    mean_profit_capture_ratio: Optional[float] = None
    gross_win_r: float = 0.0
    gross_loss_r: float = 0.0
    profit_factor_r: Optional[float] = None
    mean_hold_minutes: Optional[float] = None
    small_profit_unprotected_count: int = 0
    small_profit_gave_back_all_count: int = 0
    notes: list = field(default_factory=list)


def _f(value: str) -> Optional[float]:
    if value is None or value == "":
        return None
    try:
        parsed = float(value)
        return parsed if math.isfinite(parsed) else None
    except ValueError:
        return None


def _i(value: str) -> int:
    parsed = _f(value)
    return int(parsed) if parsed is not None else 0


def _dt(value: str) -> Optional[datetime]:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def classify_giveback(mfe_r: Optional[float], final_r: Optional[float]) -> str:
    """Taxonomy aligned with the APG decision classes (Phase 4 design)."""
    if mfe_r is None or final_r is None:
        return "UNMEASURABLE"
    if mfe_r < 0.05:
        return "NEVER_PROFITABLE"
    if final_r <= 0 and mfe_r >= 0.5:
        return "PROFIT_TO_LOSS_LARGE"          # the +$25 -> -$26 pattern
    if final_r <= 0:
        return "PROFIT_TO_LOSS_SMALL"          # +$2/3/5 -> full giveback to SL side
    if mfe_r >= 0.5 and final_r < 0.5 * mfe_r:
        return "LARGE_WIN_GIVEBACK"            # kept < 50% of a >=0.5R peak
    if final_r < 0.5 * mfe_r:
        return "SMALL_WIN_GIVEBACK"
    return "HEALTHY_CAPTURE"


def load_rows(path: Path, account_type_filter: Optional[str]) -> list[TradeRow]:
    rows: list[TradeRow] = []
    with path.open(newline="", encoding="utf-8") as handle:
        for raw in csv.DictReader(handle):
            if account_type_filter and raw.get("account_type", "").upper() != account_type_filter:
                continue
            opened = _dt(raw.get("opened_at", ""))
            closed = _dt(raw.get("closed_at", ""))
            entry = _f(raw.get("entry_price", ""))
            if not opened or not closed or entry is None:
                continue
            hold = _f(raw.get("hold_minutes", ""))
            rows.append(
                TradeRow(
                    trade_id=raw["trade_id"],
                    instrument=raw.get("instrument", ""),
                    direction=raw.get("direction", "BUY"),
                    entry_price=entry,
                    original_stop_loss=_f(raw.get("original_stop_loss", "")) or 0.0,
                    original_take_profit=_f(raw.get("original_take_profit", "")) or 0.0,
                    opened_at=opened,
                    closed_at=closed,
                    close_reason=raw.get("close_reason", ""),
                    realised_pnl=_f(raw.get("realised_pnl", "")) or 0.0,
                    mfe_broker_net=_f(raw.get("mfe_broker_net", "")) or 0.0,
                    mae_broker_net=_f(raw.get("mae_broker_net", "")) or 0.0,
                    giveback_broker_net=_f(raw.get("giveback_broker_net", "")) or 0.0,
                    path_observation_count=_i(raw.get("path_observation_count", "0")),
                    initial_risk_pnl=_f(raw.get("initial_risk_pnl", "")),
                    strategy_route=raw.get("strategy_route") or None,
                    hold_minutes=hold if hold is not None else 0.0,
                    account_currency=raw.get("account_currency", "USD"),
                    account_type=raw.get("account_type", "DEMO"),
                    broker_id=raw.get("broker_id", ""),
                )
            )
    return rows


def analyze(rows: list[TradeRow]) -> tuple[list[LifecycleRecord], Aggregate]:
    records: list[LifecycleRecord] = []
    agg = Aggregate()
    giveback_rs: list[float] = []
    pcrs: list[float] = []
    final_rs: list[float] = []
    holds: list[float] = []
    reason_counts: dict[str, int] = {}
    route_counts: dict[str, int] = {}

    for t in rows:
        risk = t.initial_risk_pnl if (t.initial_risk_pnl or 0) > 0 else None
        mfe_r = (t.mfe_broker_net / risk) if risk else None
        mae_r = (t.mae_broker_net / risk) if risk else None
        final_r = (t.realised_pnl / risk) if risk else None
        giveback_r = (t.giveback_broker_net / risk) if risk else None
        pcr = (t.realised_pnl / t.mfe_broker_net) if t.mfe_broker_net > 0 else None
        peak_age = None
        if t.closed_at:
            # path_peak_observed_at is not in the minimal export; approximate
            # unavailable rather than guess.
            peak_age = None
        small_unprotected = (
            risk is not None and 0 < t.mfe_broker_net < 0.395 * risk
        )  # below the current lowest arming threshold -> structurally unprotected
        winner_to_loser = t.mfe_broker_net > 0 and t.realised_pnl <= 0

        rec = LifecycleRecord(
            trade_id=t.trade_id,
            instrument=t.instrument,
            direction=t.direction,
            strategy_route=t.strategy_route or "UNKNOWN",
            account_type=t.account_type,
            account_currency=t.account_currency,
            hold_minutes=round(t.hold_minutes, 2),
            close_reason=t.close_reason,
            initial_risk_pnl=risk,
            mfe_broker_net=round(t.mfe_broker_net, 4),
            mae_broker_net=round(t.mae_broker_net, 4),
            final_pnl=round(t.realised_pnl, 4),
            giveback_broker_net=round(t.giveback_broker_net, 4),
            mfe_r=None if mfe_r is None else round(mfe_r, 4),
            mae_r=None if mae_r is None else round(mae_r, 4),
            final_r=None if final_r is None else round(final_r, 4),
            giveback_r=None if giveback_r is None else round(giveback_r, 4),
            profit_capture_ratio=None if pcr is None else round(pcr, 4),
            winner_to_loser=winner_to_loser,
            peak_age_at_close_minutes=peak_age,
            giveback_class=classify_giveback(mfe_r, final_r),
            small_profit_unprotected=small_unprotected,
        )
        records.append(rec)

        agg.trades += 1
        reason_counts[t.close_reason] = reason_counts.get(t.close_reason, 0) + 1
        route = t.strategy_route or "UNKNOWN"
        route_counts[route] = route_counts.get(route, 0) + 1
        if t.realised_pnl > 0:
            agg.winners += 1
        else:
            agg.losers += 1
        if winner_to_loser:
            agg.winner_to_loser_count += 1
        if giveback_r is not None and giveback_r > 0:
            giveback_rs.append(giveback_r)
        if pcr is not None:
            pcrs.append(pcr)
        if final_r is not None:
            final_rs.append(final_r)
            if final_r > 0:
                agg.gross_win_r += final_r
            else:
                agg.gross_loss_r += -final_r
        holds.append(t.hold_minutes)
        if small_unprotected:
            agg.small_profit_unprotected_count += 1
            if t.realised_pnl <= 0:
                agg.small_profit_gave_back_all_count += 1

    n = agg.trades
    agg.by_close_reason = dict(sorted(reason_counts.items(), key=lambda kv: -kv[1]))
    agg.by_route = dict(sorted(route_counts.items(), key=lambda kv: -kv[1]))
    agg.winner_to_loser_rate = (agg.winner_to_loser_count / n) if n else None
    if giveback_rs:
        giveback_rs.sort()
        agg.mean_giveback_r = round(statistics.fmean(giveback_rs), 4)
        agg.median_giveback_r = round(statistics.median(giveback_rs), 4)
        agg.p90_giveback_r = round(giveback_rs[min(len(giveback_rs) - 1, math.ceil(0.9 * len(giveback_rs)) - 1)], 4)
    if pcrs:
        agg.mean_profit_capture_ratio = round(statistics.fmean(pcrs), 4)
    agg.profit_factor_r = round(agg.gross_win_r / agg.gross_loss_r, 4) if agg.gross_loss_r > 0 else None
    agg.mean_hold_minutes = round(statistics.fmean(holds), 2) if holds else None
    return records, agg


def _quantile(sorted_values: list[float], q: float) -> Optional[float]:
    if not sorted_values:
        return None
    idx = min(len(sorted_values) - 1, max(0, math.ceil(q * len(sorted_values)) - 1))
    return round(sorted_values[idx], 4)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--out-dir", required=True, type=Path)
    parser.add_argument("--account-type", default=None)
    parser.add_argument("--priority-from", default=None, help="ISO date; splits a priority window subset")
    parser.add_argument("--label", default="PRODUCTION", help="data provenance label stamped into outputs")
    args = parser.parse_args()

    if not args.input.exists():
        print(f"input not found: {args.input}", file=sys.stderr)
        return 2

    rows = load_rows(args.input, args.account_type)
    if not rows:
        print("no rows after filtering", file=sys.stderr)
        return 3

    records, agg = analyze(rows)
    args.out_dir.mkdir(parents=True, exist_ok=True)

    lifecycle_path = args.out_dir / "trade-lifecycle-analysis.csv"
    with lifecycle_path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(asdict(records[0]).keys()), lineterminator="\n")
        writer.writeheader()
        for rec in records:
            writer.writerow(asdict(rec))

    giveback_path = args.out_dir / "profit-giveback-analysis.csv"
    with giveback_path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.writer(handle, lineterminator="\n")
        writer.writerow(
            ["giveback_class", "trades", "share", "mean_mfe_r", "mean_final_r",
             "mean_giveback_r", "winner_to_loser_rate"]
        )
        classes: dict[str, list[LifecycleRecord]] = {}
        for rec in records:
            classes.setdefault(rec.giveback_class, []).append(rec)
        for cls, group in sorted(classes.items(), key=lambda kv: -len(kv[1])):
            mfe = [r.mfe_r for r in group if r.mfe_r is not None]
            fin = [r.final_r for r in group if r.final_r is not None]
            gb = [r.giveback_r for r in group if r.giveback_r is not None]
            w2l = sum(1 for r in group if r.winner_to_loser) / len(group)
            writer.writerow(
                [cls, len(group), round(len(group) / len(records), 4),
                 round(statistics.fmean(mfe), 4) if mfe else None,
                 round(statistics.fmean(fin), 4) if fin else None,
                 round(statistics.fmean(gb), 4) if gb else None,
                 round(w2l, 4)]
            )

    priority = None
    if args.priority_from:
        try:
            since = datetime.fromisoformat(args.priority_from.replace("Z", "+00:00"))
            prio_records = [r for r in records if r.account_currency and _in_window(rows, r, since)]
            if prio_records:
                priority = {
                    "window_from": args.priority_from,
                    "trades": len(prio_records),
                    "winner_to_loser_count": sum(1 for r in prio_records if r.winner_to_loser),
                }
        except ValueError:
            pass

    baseline = {
        "artifact": "apg-baseline-performance-v1",
        "provenance": args.label,
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "input_rows": len(rows),
        "account_type_filter": args.account_type,
        "aggregate": asdict(agg),
        "priority_window": priority,
        "method_notes": [
            "MFE/MAE/giveback are broker-net marks sampled every 5s by the deployed",
            "LiveDemoProfitProtectionService; they under-approximate true tick extremes.",
            "All R-normalization uses allocation-authoritative initial risk; trades with",
            "unprovable risk keep UNMEASURABLE classifications and never enter R aggregates.",
            "Money is never summed across account currencies.",
        ],
    }
    baseline_path = args.out_dir / "baseline-performance.json"
    baseline_path.write_text(json.dumps(baseline, indent=2), encoding="utf-8")

    print(f"analyzed {len(rows)} trades -> {args.out_dir}")
    print(f"  winner->loser rate: {agg.winner_to_loser_rate}")
    print(f"  mean giveback: {agg.mean_giveback_r} R; p90 {agg.p90_giveback_r} R")
    print(f"  profit factor (R): {agg.profit_factor_r}")
    return 0


def _in_window(rows: list[TradeRow], rec: LifecycleRecord, since: datetime) -> bool:
    for t in rows:
        if t.trade_id == rec.trade_id:
            return t.closed_at >= since
    return False


if __name__ == "__main__":
    sys.exit(main())
