#!/usr/bin/env python3
"""IREX-APG-001 Phase 19 — build deterministic replay lifecycles from real M1 data.

Reads the local research M1 caches (real broker candles, 2026-10-01..2026-11-13)
and constructs SYNTHETIC ENTRY LIFECYCLES on real price paths:

  - entries are deterministic (z-scored momentum breakout / mean-reversion
    pullback on M5 windows computed ONLY from data before the entry minute),
  - SL/TP geometry follows the deployed M1 scanner convention (SL ~10 pips on
    EURUSD-family, TP ~3R), initial risk $5 (0.05 lots),
  - the observation window is 240 minutes of real subsequent M1 bars,
  - every lifecycle carries route + risk exactly as the production facts.

These are RESEARCH lifecycles on real market paths — NOT historical trades.
They qualify the DECISION LOGIC (candidate E vs counterfactuals A-D) without
claiming production trade P&L. Output: JSONL ready for apg-replay.ts.
"""
from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path


def load_candles(path: Path):
    candles = []
    with path.open() as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            row = json.loads(line)
            candles.append(
                {
                    "t": row["openTime"],
                    "o": row["open"],
                    "h": row["high"],
                    "l": row["low"],
                    "c": row["close"],
                }
            )
    return candles


def ema(values, period):
    if len(values) < period:
        return None
    k = 2 / (period + 1)
    acc = sum(values[:period]) / period
    for v in values[period:]:
        acc = v * k + acc * (1 - k)
    return acc


def build_lifecycles(candles, instrument, per_day=3, window=240, seed_step=97):
    """Deterministic entry selection: momentum continuation + pullback routes."""
    lifecycles = []
    day = None
    day_count = 0
    i = window + 60  # need warm-up

    while i < len(candles) - window - 2:
        c = candles[i]
        t = datetime.fromisoformat(c["t"].replace("Z", "+00:00"))
        if t.hour < 7 or t.hour >= 20:  # active sessions only
            i += seed_step
            continue
        if day != t.date():
            day = t.date()
            day_count = 0

        if day_count >= per_day:
            i += seed_step * 3
            continue

        past = candles[i - 60 : i]
        closes = [p["c"] for p in past]
        e12 = ema(closes, 12)
        e36 = ema(closes, 36)
        if e12 is None or e36 is None:
            i += seed_step
            continue
        momentum = (e12 - e36) / max(1e-9, e36) * 10_000  # bps
        recent_range = max(p["h"] for p in past[-20:]) - min(p["l"] for p in past[-20:])

        entry = None
        if momentum > 2.2:  # bullish continuation
            entry = {
                "direction": "BUY",
                "route": "TREND_CONTINUATION",
                "stop_pips": min(12.0, max(6.0, recent_range * 0.25 / 0.0001)),
            }
        elif momentum < -2.2:
            entry = {
                "direction": "SELL",
                "route": "TREND_CONTINUATION",
                "stop_pips": min(12.0, max(6.0, recent_range * 0.25 / 0.0001)),
            }
        elif abs(momentum) < 0.6 and recent_range > 0.0010:
            # compressed range: mean-reversion reversal entry against the last leg
            leg_up = closes[-1] > closes[-12]
            entry = {
                "direction": "SELL" if leg_up else "BUY",
                "route": "CONFIRMED_REVERSAL",
                "stop_pips": min(10.0, max(5.0, recent_range * 0.3 / 0.0001)),
            }

        if entry is None:
            i += seed_step
            continue

        pip = 0.01 if "JPY" in instrument else 0.0001
        entry_price = c["c"]
        if entry["direction"] == "BUY":
            stop = round(entry_price - entry["stop_pips"] * pip, 5 if pip == 0.0001 else 3)
            take = round(entry_price + 3 * entry["stop_pips"] * pip, 5 if pip == 0.0001 else 3)
        else:
            stop = round(entry_price + entry["stop_pips"] * pip, 5 if pip == 0.0001 else 3)
            take = round(entry_price - 3 * entry["stop_pips"] * pip, 5 if pip == 0.0001 else 3)

        future = candles[i + 1 : i + 1 + window]
        if len(future) < window // 2:
            break
        lifecycles.append(
            {
                "lifecycleId": f"{instrument}-{c['t']}",
                "instrument": instrument,
                "direction": entry["direction"],
                "entryPrice": entry_price,
                "stopLoss": stop,
                "takeProfit": take,
                "openedAtISO": c["t"],
                "initialRiskPnl": 5.0,
                "strategyRoute": entry["route"],
                "candles": future,
            }
        )
        day_count += 1
        i += 240  # non-overlapping windows

    return lifecycles


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", default="/home/z/my-project/scripts/replay-data")
    parser.add_argument("--out", default="artifacts/apg/replay-lifecycles.jsonl")
    parser.add_argument("--per-day", type=int, default=3)
    parser.add_argument("--seed-step", type=int, default=97,
                        help="candidate-minute scan step; 37 = the DENSE corpus variant "
                             "used for every APG-002/003/004 evaluation window "
                             "(verified: reproduces the APG-003 fresh set 35/35 and "
                             "the APG-004 final set 10/10 exactly)")
    parser.add_argument("--instruments", default="EURUSD,USDJPY,GBPUSD,AUDUSD,USDCHF,USDCAD")
    args = parser.parse_args()

    data_dir = Path(args.data_dir)
    all_lifecycles = []
    for instrument in args.instruments.split(","):
        path = data_dir / f"{instrument}-m1.jsonl"
        if not path.exists():
            print(f"skip {instrument}: {path} not found")
            continue
        candles = load_candles(path)
        lifecycles = build_lifecycles(candles, instrument,
                                      per_day=args.per_day,
                                      seed_step=args.seed_step)
        print(f"{instrument}: {len(lifecycles)} lifecycles from {len(candles)} candles")
        all_lifecycles.extend(lifecycles)

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w") as handle:
        for lc in all_lifecycles:
            handle.write(json.dumps(lc) + "\n")
    print(f"wrote {len(all_lifecycles)} lifecycles -> {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
