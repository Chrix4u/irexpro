# AI Engine V2 — Full-Cost Comparative Research Framework

**Date:** 2026-12-01 · **Branch:** `research/ai-engine-v2-entry-signal-families-20261201`
**Module:** `apps/api/scripts/research/v2_full_cost_evaluation.py`
**Tests:** `apps/api/scripts/research/v2_full_cost_tests.py`
Research-only. Never order authority. No production, LIVE or promotion change.

## 1. Purpose

Every V1/V2 comparison must answer one question: **after every cost a real
account would pay, does the candidate improve the paired outcome?** A
fixed-horizon mid-price move is not a trade. A quote-only pips number is not
P&L. This framework defines the minimum economic contract for any future
DEMO replay or comparative report, and it refuses to mix measured costs with
estimated ones.

## 2. The cost contract

Each trade carries:

| Component | Unit | Provenance | Applied |
|---|---|---|---|
| Entry spread | pips | measured (statement/fill ledger) | once at entry |
| Exit spread | pips | measured | once at exit |
| Commission | account currency | measured | once round trip |
| Swap | account currency | measured when present | per rollover line crossed |
| Slippage | pips | **estimated** | once round trip |
| Latency | pips | **estimated** | once round trip |
| Unobserved financing | account currency | **estimated** | only when swap is absent |

A component is `measured` only if it comes from a broker statement or an
append-only fill ledger. It is `estimated` if it is a model assumption. The
module tags every row with `source` and reports the measured/estimated split
separately; it never folds an estimate into a measured total.

## 3. Formulas

For a trade of `L` lots with entry `P_e`, exit `P_x`, direction `s = +1`
(BUY) or `-1` (SELL):

- `pip = 0.01` for JPY pairs, `0.0001` otherwise.
- `pipValueUsdPerLot = pip * 100,000` for USD-quote pairs;
  `pip * 100,000 / P_e` for USD-base pairs (USDJPY, USDCAD, USDCHF).
- `grossPips = s * (P_x - P_e) / pip`
- `grossUsd = grossPips * pipValueUsdPerLot * L`
- `measuredCostUsd = commission + swap + (entrySpread + exitSpread) * pipValue * L`
- `estimatedCostUsd = (slippage + latency) * pipValue * L`
- `netUsd = grossUsd - measuredCostUsd - estimatedCostUsd`
- `netAccountCurrency = netUsd * accountCurrencyRate` (rate = account
  currency per USD)
- `netPips = grossPips - measuredCostPips - estimatedCostPips`

Financing, when swap is absent and an overnight line is crossed, is
estimated at 2.5% p.a. on the notional and tagged estimated. The 22:00 UTC
rollover line is the Pepperstone convention; the count is explicit in every
row.

## 4. Portfolio metrics

The framework reports, in order:

- **Total net P&L** and **mean net P&L per trade** (account currency).
- **Win rate**, **average win**, **average loss**, **profit factor**
  (gross wins / gross losses), with a moving-block bootstrap 95% CI for the
  mean and profit factor.
- **Maximum drawdown** in account currency and percent, computed from the
  chronological realized-equity curve, not from a trade-order approximation.
- **Turnover** in units (`lots * 100,000`), **trades per day**, and
  **holding-period span**.
- **Cost decomposition**: measured vs estimated USD and the measured share.
- **Statistical uncertainty**: 9,999-replicate moving-block bootstrap with a
  block length of `n^(1/3)`, seed `20261201`.
- **Claim boundary**: an explicit statement that measured costs are
  statement/ledger values, estimated costs are assumptions, and the output is
  not a broker execution record or a profitability claim.

## 5. Worked example (synthetic, not evidence)

A 0.10-lot EURUSD BUY from 1.1000 to 1.1010, entry and exit spread 0.10
pips each, commission $0.70, no swap, 0.20 pips estimated slippage:

- gross pips = 10; gross USD = 10 × 10 × 0.10 = **$10.00**.
- measured cost = 0.70 + (0.10 + 0.10) × 10 × 0.10 = **$0.90**.
- estimated cost = 0.20 × 10 × 0.10 = **$0.20**.
- net = **$8.90**.

The example demonstrates the arithmetic only. It is not a trade result and
must not be quoted as evidence.

## 6. How this will be used in the DEMO replay

1. The operator exports the frozen DEMO cohort with actual entry/exit
   prices, timestamps, lot sizes, commission, swap and, where available,
   spread. The exporter's schema-v5 certification requires independently
   matched broker evidence, exact cohort identity, complete costs and a
   fixed settlement cutoff.
2. The replay builds a `Trade` per paired V1/V2 outcome on the **identical
   entry**, with the **actual lot size** and the **same cost components**.
   If a component is missing, it is tagged estimated and counted; it is never
   silently filled with a measured value.
3. The framework computes the paired USD delta, the per-arm net expectancy,
   profit factor, drawdown, turnover, frequency and bootstrap CIs. The report
   distinguishes:
   - measured costs (statement/ledger),
   - estimated costs (slippage/latency/unobserved financing),
   - hypothetical quote outcomes (excluded from any P&L claim).
4. A certified paired claim requires independently matched broker evidence,
   exact cohort identity, complete costs and a fixed settlement cutoff.
   Without that, the result is exploratory and is labeled as such.

## 7. Explicit non-claims

- This framework does not execute trades and does not connect to a broker.
- It does not claim profitability from hypothetical fixed-horizon quote
  outcomes. A mid-price mark net of a model cost is a research proxy.
- It does not certify a broker statement. Source authenticity requires
  independent operator verification.
- It does not promote V2, modify LIVE authority or relax any risk gate.

## 8. Reproducibility

```bash
python3 apps/api/scripts/research/v2_full_cost_tests.py
```

The module is dependency-light (NumPy only) and can be reused by the DEMO
replay runner once the operator supplies the frozen export and the private
broker evidence. The tests cover pip values for USD-quote and USD-base
pairs, long/short netting, measured/estimated split, swap estimation,
account-currency conversion, portfolio metrics, drawdown and refusal of
invalid direction/lots.
