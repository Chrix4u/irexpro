'use strict';
// Deterministic generator for the SYNTHETIC Pepperstone-style DEMO deal
// fingerprints corpus (RH-9 completion, directive 2026-11-28 item 9).
//
// Produces the same STRUCTURE as the original research corpus (424 rows,
// 423 distinct economic fingerprints, exactly one duplicated-economics
// pair as the first two transactions, an exact running-balance chain, a
// −6.00 USD/lot commission residual family — a published standard-commission
// assumption, mixed lot sizes incl. 0.01 micro lots) with FULLY SYNTHETIC
// economics: synthetic dates, prices, nets and balances. Nothing is derived
// from any real account.
//
// The original fingerprints CSV (real DEMO economics) is preserved OFFLINE
// by the operator (scripts/offline-original-pepperstone-fingerprints.csv
// in the working environment); see
// docs/research/AI_ENGINE_V2_SENSITIVE_DATA_REMEDIATION_20261128.md §7.
//
// Research-only; no settlement authority; never fabricates a broker record.

const { mulberry32 } = require('./research/v2-synthetic-market.cjs');

const N_ROWS = 424;
const OPENING_BALANCE_CENTS = 10_000_000; // 100,000.00 USD (synthetic)
const COMMISSION_USD_PER_LOT = 6.0; // round turn (published standard-commission assumption)
const START_DATE = Date.UTC(2025, 8, 8); // Monday 2025-09-08

const SYMBOL_SPECS = Object.freeze({
  EURUSD: Object.freeze({ start: 1.0842, digits: 5, pip: 0.0001, quote: 'USD' }),
  GBPUSD: Object.freeze({ start: 1.2625, digits: 5, pip: 0.0001, quote: 'USD' }),
  USDJPY: Object.freeze({ start: 146.72, digits: 3, pip: 0.01, quote: 'JPY' }),
  AUDUSD: Object.freeze({ start: 0.6489, digits: 5, pip: 0.0001, quote: 'USD' }),
  USDCAD: Object.freeze({ start: 1.3562, digits: 5, pip: 0.0001, quote: 'CAD' }),
  USDCHF: Object.freeze({ start: 0.8962, digits: 5, pip: 0.0001, quote: 'CHF' }),
});

const OTHER_LOT_CHOICES = Object.freeze([2, 2, 2, 3.5, 5.17, 6.3, 1.4, 8]);

/** Weighted lot pick: 4 lots dominant, other sizes a minority, 0.01-lot
 *  micro deals rare (~3% — 11 beyond the duplicated pair across 424 rows,
 *  mirroring the structural lot-size mix of the original corpus). */
function pickLots(rng) {
  const u = rng();
  if (u < 0.7) return 4;
  if (u < 0.85) return OTHER_LOT_CHOICES[Math.floor(rng() * OTHER_LOT_CHOICES.length)];
  if (u < 0.88) return 0.01;
  return 4;
}

const money = (cents) => (cents < 0 ? '-' : '') + (Math.abs(cents) / 100).toFixed(2);

/** Signed USD gross of one synthetic position. */
function grossUsd(symbol, direction, lots, entry, exit) {
  const spec = SYMBOL_SPECS[symbol];
  const priceDelta = exit - entry;
  const directionSign = direction === 'Buy' ? 1 : -1;
  const quoteAmount = priceDelta * 100000 * lots * directionSign;
  if (spec.quote === 'JPY' || spec.quote === 'CHF' || spec.quote === 'CAD') {
    return quoteAmount / exit;
  }
  return quoteAmount;
}

const fmtClock = (ms) => new Date(ms).toISOString();

/**
 * Build the full synthetic fingerprints CSV text. Deterministic: the same
 * call always produces the same text.
 */
function buildSyntheticFingerprintsFixture() {
  const rng = mulberry32(20250908);
  const lines = [
    'seq,symbol,opening_direction,closing_order_direction,closing_time_utc,'
    + 'entry_price,closing_price,closing_quantity_lots,net_usd,running_balance_usd,'
    + 'computed_gross_usd,residual_usd,residual_per_lot_usd',
  ];

  const priceState = {};
  for (const symbol of Object.keys(SYMBOL_SPECS)) {
    priceState[symbol] = SYMBOL_SPECS[symbol].start;
  }
  const symbolNames = Object.keys(SYMBOL_SPECS);

  let balanceCents = OPENING_BALANCE_CENTS;
  let clock = START_DATE + 8 * 3600 * 1000; // 08:00 UTC Monday

  const rowOut = (seq, symbol, direction, lots, entry, exit, closeMs) => {
    // Compute from the exact published prices, not hidden sub-pip precision.
    entry = Number(entry.toFixed(SYMBOL_SPECS[symbol].digits));
    exit = Number(exit.toFixed(SYMBOL_SPECS[symbol].digits));
    const grossCents = Math.round(grossUsd(symbol, direction, lots, entry, exit) * 100);
    const residualCents = -Math.round(COMMISSION_USD_PER_LOT * lots * 100);
    const netCents = grossCents + residualCents;
    balanceCents += netCents;
    return `${seq},${symbol},${direction},${direction === 'Buy' ? 'Sell' : 'Buy'},`
      + `${fmtClock(clock + closeMs)},${entry.toFixed(SYMBOL_SPECS[symbol].digits)},`
      + `${exit.toFixed(SYMBOL_SPECS[symbol].digits)},${lots},`
      + `${money(netCents)},${money(balanceCents)},`
      + `${money(grossCents)},${money(residualCents)},`
      + `${(-COMMISSION_USD_PER_LOT).toFixed(4)}`;
  };

  // Rows 1-2: the duplicated-economics pair (identical economics, distinct
  // close times 652 ms apart, balance chain advancing) — the structural
  // property the reconciliation research relies on.
  const pairEntry = 1.08423;
  const pairExit = 1.08420;
  priceState.EURUSD = pairExit;
  lines.push(rowOut(1, 'EURUSD', 'Buy', 0.01, pairEntry, pairExit, 0));
  lines.push(rowOut(2, 'EURUSD', 'Buy', 0.01, pairEntry, pairExit, 652));

  // Rows 3..424: distinct economics.
  for (let seq = 3; seq <= N_ROWS; seq += 1) {
    const symbol = symbolNames[Math.floor(rng() * symbolNames.length)];
    const spec = SYMBOL_SPECS[symbol];
    const direction = rng() < 0.55 ? 'Buy' : 'Sell';
    const lots = pickLots(rng);
    priceState[symbol] += (rng() - 0.5) * spec.pip * 60;
    const entry = priceState[symbol];
    // Slight negative bias so the synthetic corpus nets negative overall
    // (structural realism; the magnitude is synthetic).
    const bias = rng() < 0.46 ? -1 : 1;
    const pips = bias * (0.2 + rng() * 5.4);
    const exit = entry + pips * spec.pip * (direction === 'Buy' ? 1 : -1);
    priceState[symbol] = exit;
    clock += 11 * 60 * 1000 + Math.floor(rng() * 13 * 60 * 1000);
    while ([0, 6].includes(new Date(clock).getUTCDay())) clock += 24 * 3600 * 1000;
    lines.push(rowOut(seq, symbol, direction, lots, entry, exit, 0));
  }

  return lines.join('\n') + '\n';
}

module.exports = {
  N_ROWS,
  OPENING_BALANCE_CENTS,
  COMMISSION_USD_PER_LOT,
  START_DATE,
  SYMBOL_SPECS,
  buildSyntheticFingerprintsFixture,
};
