#!/usr/bin/env python3
"""PIPELINE VALIDATION ONLY — deterministic synthetic forensics fixture.

This generator exists solely to prove analyze_trade_forensics.py runs end-to-end
and produces well-formed artifacts. It is NOT production evidence and is never
used in qualification, acceptance comparison or training. Every output row is
labeled with close_reason 'SYNTHETIC_VALIDATION'.

Shapes mirror the owner's observed failure patterns (documented motivation for
IREX-APG-001): +0.5R..+1.6R peaks fully reverting to loss; small +0.1R..+0.35R
peaks giving back to SL; healthy TP captures; immediate thesis failures.
"""
import csv
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

rng = random.Random(20261222)
INSTRUMENTS = ["EURUSD", "USDJPY", "GBPUSD", "AUDUSD", "USDCHF", "USDCAD"]
ROUTES = ["TREND_CONTINUATION", "CONFIRMED_REVERSAL", "EARLY_TRANSITION", None]

# (mfe_r, final_r, close_reason) archetypes with weights
ARCHETYPES = [
    ("PROFIT_TO_LOSS_LARGE", 0.30, [(0.9, -1.0), (1.2, -0.8), (1.6, -1.0), (0.7, -1.0)]),
    ("PROFIT_TO_LOSS_SMALL", 0.20, [(0.15, -1.0), (0.25, -0.9), (0.35, -1.0)]),
    ("HEALTHY_TP", 0.25, [(1.0, 1.0), (1.1, 1.1), (0.8, 0.8), (1.5, 1.5)]),
    ("PROFIT_LOCK_KEEPS_FLOOR", 0.15, [(0.6, 0.36), (0.9, 0.63), (1.3, 0.91)]),
    ("NEVER_PROFITABLE", 0.10, [(0.02, -1.0), (0.0, -0.95), (0.04, -1.0)]),
]

rows = []
opened = datetime(2026, 10, 5, 8, 0, tzinfo=timezone.utc)
for i in range(240):
    u = rng.random()
    acc = 0.0
    chosen = None
    for name, weight, shapes in ARCHETYPES:
        acc += weight
        if u <= acc:
            chosen = (name, shapes)
            break
    if chosen is None:
        chosen = ARCHETYPES[0][0], ARCHETYPES[0][2]
    name, shapes = chosen
    mfe_r, final_r = rng.choice(shapes)
    risk = round(rng.uniform(8.0, 40.0), 2)
    mfe = round(mfe_r * risk, 4)
    final = round(final_r * risk, 4)
    mae_r = min(0.0, final_r - rng.uniform(0.0, 0.4))
    hold = round(rng.uniform(4.0, 260.0), 1)
    close_reason = (
        "SYNTHETIC_VALIDATION_TP" if final_r >= 0.8
        else "SYNTHETIC_VALIDATION_SL" if final_r <= -0.8
        else "SYNTHETIC_VALIDATION_PROFIT_PROTECTION"
    )
    rows.append(
        {
            "trade_id": f"synthetic-{i:04d}",
            "user_id": "00000000-0000-4000-8000-000000000001",
            "broker_connection_id": "00000000-0000-4000-8000-000000000002",
            "account_type": "DEMO",
            "broker_id": "pepperstone-ctrader",
            "instrument": rng.choice(INSTRUMENTS),
            "direction": rng.choice(["BUY", "SELL"]),
            "lot_size": "0.01",
            "entry_price": "1.0",
            "original_stop_loss": "0.999",
            "original_take_profit": "1.002",
            "opened_at": opened.isoformat(),
            "closed_at": (opened + timedelta(minutes=hold)).isoformat(),
            "close_reason": close_reason,
            "realised_pnl": final,
            "commission": "0.06",
            "swap": "0.00",
            "account_currency": "USD",
            "mfe_broker_net": mfe,
            "mae_broker_net": round(mae_r * risk, 4),
            "giveback_broker_net": round(max(0.0, mfe - final), 4),
            "path_observation_count": rng.randint(8, 300),
            "path_peak_observed_at": opened.isoformat(),
            "initial_risk_pnl": risk,
            "strategy_route": rng.choice(ROUTES),
            "guarded_pullback_continuation": "false",
            "entry_model_version": "synthetic",
            "hold_minutes": hold,
        }
    )
    opened += timedelta(minutes=rng.uniform(30.0, 400.0))

out = Path(__file__).parent / "pipeline-validation-fixture.csv"
with out.open("w", newline="", encoding="utf-8") as handle:
    writer = csv.DictWriter(handle, fieldnames=list(rows[0].keys()), lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
print(f"wrote {len(rows)} synthetic rows -> {out}")
