#!/usr/bin/env python3
"""Full-cost evaluation tests — dependency-free asserts."""

import sys

sys.path.insert(0, "/home/z/my-project/repo/apps/api/scripts/research")
import v2_full_cost_evaluation as fc

failures = []


def check(name, cond):
    if cond:
        print(f"ok  {name}")
    else:
        failures.append(name)
        print(f"FAIL {name}")


def test_pip_value():
    check("EURUSD pip value 10 USD/lot", abs(fc.pip_value_usd_per_lot("EURUSD", 1.1) - 10.0) < 1e-9)
    check("USDJPY pip value 1000/price", abs(fc.pip_value_usd_per_lot("USDJPY", 150.0) - 1000.0 / 150.0) < 1e-9)
    check("USDCAD pip value 10/price", abs(fc.pip_value_usd_per_lot("USDCAD", 1.35) - 10.0 / 1.35) < 1e-9)


def test_long_trade():
    t = fc.Trade("t1", "EURUSD", "BUY", 1.1000, 1.1010,
                 "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z", 0.10,
                 entry_spread_pips=0.10, exit_spread_pips=0.10,
                 commission_usd=0.70, swap_usd=0.0,
                 slippage_pips=0.20, latency_pips=0.0, source="MEASURED")
    r = fc.evaluate_trade(t)
    check("long gross pips = 10", abs(r["grossPips"] - 10.0) < 1e-9)
    check("long gross usd = 10", abs(r["grossUsd"] - 10.0) < 1e-9)
    # spread 0.2 pips * 10 USD/pip/lot * 0.1 lot = 0.2 USD; commission 0.7
    check("measured cost usd = 0.9", abs(r["measuredCostUsd"] - 0.9) < 1e-9)
    # slippage 0.2 pips * 10 * 0.1 = 0.2 USD
    check("estimated cost usd = 0.2", abs(r["estimatedCostUsd"] - 0.2) < 1e-9)
    check("net usd = 8.9", abs(r["netUsd"] - 8.9) < 1e-9)


def test_short_trade():
    t = fc.Trade("t2", "EURUSD", "SELL", 1.1000, 1.0990,
                 "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z", 0.10,
                 commission_usd=0.70, swap_usd=0.0, source="MEASURED")
    r = fc.evaluate_trade(t)
    check("short gross pips = 10", abs(r["grossPips"] - 10.0) < 1e-9)
    check("short net usd = 10 - 0.7", abs(r["netUsd"] - 9.3) < 1e-9)


def test_swap_estimate():
    # Entry 21:00, exit next day 23:00 -> crosses one 22:00 line.
    t = fc.Trade("t3", "EURUSD", "BUY", 1.1000, 1.1000,
                 "2026-01-01T21:00:00Z", "2026-01-02T23:00:00Z", 0.10,
                 swap_usd=0.0, source="ESTIMATED")
    r = fc.evaluate_trade(t)
    check("overnight count = 2", r["overnights"] == 2)
    check("estimated swap is positive", r["estimatedSwapUsd"] > 0)
    check("estimated swap is tagged in the row", "estimatedSwapUsd" in r)


def test_account_currency():
    t = fc.Trade("t4", "EURUSD", "BUY", 1.1000, 1.1010,
                 "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z", 0.10,
                 account_currency="EUR", account_currency_rate=0.9,
                 source="MEASURED")
    r = fc.evaluate_trade(t)
    check("account currency conversion applied",
          abs(r["netAccountCurrency"] - r["netUsd"] * 0.9) < 1e-9)


def test_portfolio():
    trades = [
        fc.Trade("a", "EURUSD", "BUY", 1.1000, 1.1010,
                 "2026-01-01T00:00:00Z", "2026-01-01T01:00:00Z", 0.10,
                 commission_usd=0.7, source="MEASURED"),
        fc.Trade("b", "EURUSD", "SELL", 1.1000, 1.0995,
                 "2026-01-01T02:00:00Z", "2026-01-01T03:00:00Z", 0.10,
                 commission_usd=0.7, source="MEASURED"),
        fc.Trade("c", "EURUSD", "BUY", 1.1000, 1.0990,
                 "2026-01-01T04:00:00Z", "2026-01-01T05:00:00Z", 0.10,
                 commission_usd=0.7, source="MEASURED"),
    ]
    r = fc.evaluate_portfolio(trades, n_boot=199)
    check("portfolio has 3 trades", r["trades"] == 3)
    check("portfolio win rate = 2/3", abs(r["winRate"] - 2 / 3) < 1e-9)
    check("profit factor is finite", r["profitFactor"] is not None and r["profitFactor"] > 0)
    check("max drawdown is non-positive", r["maxDrawdownUsd"] <= 0)
    check("mean net CI is ordered", r["meanNetCi"][0] <= r["meanNetCi"][1])
    check("cost components distinguish measured and estimated",
          r["costComponents"]["measured"] != r["costComponents"]["estimated"])


def test_refusals():
    try:
        fc.evaluate_trade(fc.Trade("x", "EURUSD", "HOLD", 1.1, 1.1,
                                   "2026-01-01T00:00:00Z",
                                   "2026-01-01T01:00:00Z", 0.1))
        check("invalid direction refused", False)
    except ValueError:
        check("invalid direction refused", True)
    try:
        fc.evaluate_trade(fc.Trade("x", "EURUSD", "BUY", 1.1, 1.1,
                                   "2026-01-01T00:00:00Z",
                                   "2026-01-01T01:00:00Z", 0.0))
        check("zero lots refused", False)
    except ValueError:
        check("zero lots refused", True)


if __name__ == "__main__":
    test_pip_value()
    test_long_trade()
    test_short_trade()
    test_swap_estimate()
    test_account_currency()
    test_portfolio()
    test_refusals()
    if failures:
        print("FAILED:", failures)
        sys.exit(1)
    print("all full-cost tests passed")
