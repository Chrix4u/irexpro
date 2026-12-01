#!/usr/bin/env node
'use strict';
/**
 * Independent reproduction of the November 2026 Pepperstone cTrader USD DEMO
 * corpus economics for the cross-strategy intelligence workstream (2026-12-02).
 *
 * READ-ONLY analysis over the GENUINE broker evidence already committed in
 * this repository: apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv
 * (424 verified statement deals, 2026-11-10T00:24:41Z .. 2026-11-23T21:12:55Z).
 *
 * What this script does — and deliberately does NOT do:
 *   1. Recomputes every deal's gross P&L from raw entry/closing prices and
 *      lot size using exact decimal arithmetic and standard FX pip values,
 *      then cross-validates the statement's `computed_gross_usd` column.
 *   2. Aggregates the corpus: wins/losses, net, gross, commission residual,
 *      profit factor (net basis and gross basis), lots, by symbol/side/
 *      session, plus the balance chain and the commission family.
 *   3. Emits the cost-model anchors (USD per lot round-turn) used by the
 *      cross-strategy replay harness.
 *   4. Does NOT reproduce, embed or publish any owner-supplied private audit
 *      figure. The owner-scoped November 1 - December 1 reversal-strategy
 *      cohort lives in the private evidence store; only the independently
 *      recomputed numbers below are public-safe.
 *
 * All arithmetic is exact (decimal strings -> BigInt at scale 10^8), no floats.
 */

const fs = require('fs');
const path = require('path');

const CSV = path.join(__dirname, '..', '..', 'fixtures', 'pepperstone-demo-deal-fingerprints.csv');
const SCALE = 100000000n; // 10^8

/** Decimal string -> BigInt at scale 8 (exact), accepting scientific notation. */
function dec(value) {
  const raw = String(value).trim();
  const m = raw.match(/^(-?)(\d+(?:\.\d*)?)[eE]([+-]\d+)$/);
  let sign = 1n;
  let digits = raw;
  if (m) {
    const [, sgn, dg, expRaw] = m;
    sign = sgn === '-' ? -1n : 1n;
    const exp = Number(expRaw);
    const [int, frac = ''] = dg.split('.');
    const all = int + frac;
    const point = int.length + exp;
    if (point <= 0) digits = '0.' + '0'.repeat(-point) + all;
    else if (point >= all.length) digits = all + '0'.repeat(point - all.length);
    else digits = all.slice(0, point) + '.' + all.slice(point);
    digits = digits.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
  }
  const neg = digits.startsWith('-');
  const body = neg ? digits.slice(1) : digits;
  const [int, frac = ''] = body.split('.');
  const padded = (frac + '0'.repeat(8)).slice(0, 8);
  const result = BigInt(int || '0') * SCALE + BigInt(padded || '0');
  return (neg ? -result : result) * sign;
}

function fromScale(value, places = 2) {
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const int = abs / SCALE;
  const frac = (abs % SCALE).toString().padStart(8, '0').slice(0, places);
  return `${neg ? '-' : ''}${int}.${frac}`;
}

/** Quote-currency pip value per 1.0 lot, in USD, at a given exit rate (BigInt scale 8). */
function pipValueUsdPerLot(symbol, exitRate) {
  if (symbol === 'USDJPY') return (1000n * SCALE * SCALE) / exitRate; // 1000 JPY / rate
  if (symbol === 'USDCAD') return (10n * SCALE * SCALE) / exitRate; // 10 CAD / rate
  if (symbol === 'USDCHF') return (10n * SCALE * SCALE) / exitRate; // 10 CHF / rate
  // EURUSD, GBPUSD, AUDUSD: quote is USD -> 10 USD per pip per lot.
  return 10n * SCALE;
}

function pipSize(symbol) {
  return symbol === 'USDJPY' ? dec('0.01') : dec('0.0001');
}

function parseCsvRow(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((c) => c.trim());
}

function sessionBucket(isoUtc) {
  const hour = Number(isoUtc.slice(11, 13));
  if (hour >= 0 && hour < 7) return 'ASIA_00_07';
  if (hour >= 7 && hour < 12) return 'LONDON_07_12';
  if (hour >= 12 && hour < 17) return 'LONDON_NY_OVERLAP_12_17';
  if (hour >= 17 && hour < 21) return 'NY_17_21';
  return 'ROLLOVER_21_24';
}

function main() {
  const lines = fs.readFileSync(CSV, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const header = parseCsvRow(lines[0]);
  const rows = lines.slice(1).map((line) => {
    const cols = parseCsvRow(line);
    const record = {};
    header.forEach((name, i) => {
      record[name] = cols[i];
    });
    return record;
  });

  let grossMismatch = 0;
  let grossMaxAbsDiff = 0n;
  let netWins = 0;
  let netLosses = 0;
  let netTotal = 0n;
  let grossTotal = 0n;
  let residualTotal = 0n;
  let grossWinTotal = 0n; // positive computed_gross only
  let grossLossTotal = 0n; // negative computed_gross only
  let netWinTotal = 0n;
  let netLossTotal = 0n;
  let lotsTotal = 0n;
  const bySymbol = new Map();
  const bySide = new Map();
  const bySession = new Map();
  let balanceChainExact = true;
  let priorBalance = dec('50000');
  const perLotResiduals = [];

  for (const row of rows) {
    const symbol = row.symbol;
    const lots = dec(row.closing_quantity_lots);
    const entry = dec(row.entry_price);
    const exit = dec(row.closing_price);
    const net = dec(row.net_usd);
    const statedGross = dec(row.computed_gross_usd);
    const residual = dec(row.residual_usd);
    const running = dec(row.running_balance_usd);

    // Independent gross recomputation from raw prices.
    // Convention: `opening_direction` is the position's opening side, so a
    // BUY profits when price rises (exit - entry) and a SELL when it falls.
    const dirSign = row.opening_direction === 'Buy' ? 1n : -1n;
    const priceDelta = (exit - entry) * dirSign; // positive = favourable
    const pips = (priceDelta * SCALE) / pipSize(symbol);
    const pipValue = pipValueUsdPerLot(symbol, exit);
    const recomputedGross = (pips * pipValue * (lots * SCALE)) / (SCALE * SCALE * SCALE);
    const diff = recomputedGross - statedGross;
    const absDiff = diff < 0n ? -diff : diff;
    if (absDiff > grossMaxAbsDiff) grossMaxAbsDiff = absDiff;
    if (absDiff > dec('0.02')) grossMismatch += 1;

    netTotal += net;
    grossTotal += statedGross;
    residualTotal += residual;
    lotsTotal += lots;
    if (net > 0n) {
      netWins += 1;
      netWinTotal += net;
    } else if (net < 0n) {
      netLosses += 1;
      netLossTotal += net;
    }
    if (statedGross > 0n) grossWinTotal += statedGross;
    else if (statedGross < 0n) grossLossTotal += statedGross;
    if (residual < 0n && lots > 0n) {
      perLotResiduals.push((residual * SCALE * SCALE) / (lots * SCALE));
    }

    if (priorBalance + net !== running) balanceChainExact = false;
    priorBalance = running;

    const sym = bySymbol.get(symbol) ?? {
      deals: 0, net: 0n, gross: 0n, residual: 0n, wins: 0, losses: 0, lots: 0n,
    };
    sym.deals += 1;
    sym.net += net;
    sym.gross += statedGross;
    sym.residual += residual;
    sym.lots += lots;
    if (net > 0n) sym.wins += 1;
    else if (net < 0n) sym.losses += 1;
    bySymbol.set(symbol, sym);

    const side = bySide.get(row.opening_direction) ?? {
      deals: 0, net: 0n, wins: 0, losses: 0, lots: 0n,
    };
    side.deals += 1;
    side.net += net;
    side.wins += net > 0n ? 1 : 0;
    side.losses += net < 0n ? 1 : 0;
    side.lots += lots;
    bySide.set(row.opening_direction, side);

    const bucket = sessionBucket(row.closing_time_utc);
    const session = bySession.get(bucket) ?? {
      deals: 0, net: 0n, wins: 0, losses: 0,
    };
    session.deals += 1;
    session.net += net;
    session.wins += net > 0n ? 1 : 0;
    session.losses += net < 0n ? 1 : 0;
    bySession.set(bucket, session);
  }

  const netProfitFactor = netLossTotal !== 0n
    ? Number(netWinTotal) / Number(-netLossTotal)
    : null;
  const grossProfitFactor = grossLossTotal !== 0n
    ? Number(grossWinTotal) / Number(-grossLossTotal)
    : null;

  const sortedResiduals = perLotResiduals.slice().sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const residualMin = sortedResiduals[0];
  const residualMax = sortedResiduals[sortedResiduals.length - 1];

  const formatSymbol = (sym) => ({
    symbol: sym,
    deals: bySymbol.get(sym).deals,
    net_usd: fromScale(bySymbol.get(sym).net),
    gross_usd: fromScale(bySymbol.get(sym).gross),
    commission_residual_usd: fromScale(bySymbol.get(sym).residual),
    lots: fromScale(bySymbol.get(sym).lots, 2),
    net_wins: bySymbol.get(sym).wins,
    net_losses: bySymbol.get(sym).losses,
  });

  return {
    source: 'apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv',
    window_utc: {
      first_close: rows[0].closing_time_utc,
      last_close: rows[rows.length - 1].closing_time_utc,
    },
    deals: rows.length,
    gross_recomputation: {
      mismatches_beyond_2_cents: grossMismatch,
      max_abs_difference_usd: fromScale(grossMaxAbsDiff, 4),
    },
    balance_chain_exact: balanceChainExact,
    closing_balance_usd: fromScale(priorBalance),
    economics: {
      net_total_usd: fromScale(netTotal),
      gross_total_usd: fromScale(grossTotal),
      commission_residual_total_usd: fromScale(residualTotal),
      net_wins: netWins,
      net_losses: netLosses,
      net_win_rate: Number(((netWins / rows.length) * 100).toFixed(2)),
      profit_factor_net_basis: Number(netProfitFactor?.toFixed(4) ?? 0),
      profit_factor_gross_basis: Number(grossProfitFactor?.toFixed(4) ?? 0),
      total_lots: fromScale(lotsTotal, 2),
      commission_per_lot_round_turn_usd: {
        min: fromScale(residualMin, 4),
        max: fromScale(residualMax, 4),
        family: 'USD 6 per lot round-turn',
      },
    },
    by_symbol: ['AUDUSD', 'EURUSD', 'GBPUSD', 'USDCAD', 'USDCHF', 'USDJPY']
      .filter((s) => bySymbol.has(s))
      .map(formatSymbol),
    by_side: ['Buy', 'Sell']
      .filter((s) => bySide.has(s))
      .map((side) => ({
        side,
        deals: bySide.get(side).deals,
        net_usd: fromScale(bySide.get(side).net),
        net_wins: bySide.get(side).wins,
        net_losses: bySide.get(side).losses,
        lots: fromScale(bySide.get(side).lots, 2),
      })),
    by_session: ['ASIA_00_07', 'LONDON_07_12', 'LONDON_NY_OVERLAP_12_17', 'NY_17_21', 'ROLLOVER_21_24']
      .filter((s) => bySession.has(s))
      .map((session) => ({
        session,
        deals: bySession.get(session).deals,
        net_usd: fromScale(bySession.get(session).net),
        net_wins: bySession.get(session).wins,
        net_losses: bySession.get(session).losses,
      })),
  };
}

if (require.main === module) {
  const result = main();
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

module.exports = { main };
