'use strict';
/**
 * Deterministic generator for the SYNTHETIC broker-statement fixture
 * (RH-9 completion, directive 2026-11-28 item 9).
 *
 * Produces a Pepperstone-style statement text with the same STRUCTURE as
 * the original research fixture (19 deals, one split-second EURUSD
 * micro-lot pair first, total row, summary + balance blocks, window-vs-
 * account gap) but with FULLY SYNTHETIC economics: synthetic dates,
 * synthetic prices, synthetic commission (6 USD/lot round turn),
 * synthetic balances. Nothing is derived from any real account.
 *
 * The original fixture (real broker economics, identifier-sanitized) is
 * preserved OFFLINE by the operator together with the raw upload; see
 * AI_ENGINE_V2_SENSITIVE_DATA_REMEDIATION_20261128.md (RH-9 record).
 *
 * Research-only; never order authority.
 */

const { mulberry32 } = require('./v2-synthetic-market.cjs');

const SYNTHETIC_WINDOW_DATE = '15 Jan 2025';
const SYNTHETIC_START_BALANCE_CENTS = 10_000_000; // 100,000.00 USD
const SYNTHETIC_COMMISSION_USD_PER_LOT = 5.5; // round turn, research assumption
const SYNTHETIC_EXPORT_GAP_CENTS = -312_750; // -3,127.50 USD synthetic gap

const SYMBOL_PRICES = Object.freeze({
  EURUSD: Object.freeze({ start: 1.0815, digits: 5, pip: 0.0001, quote: 'USD' }),
  GBPUSD: Object.freeze({ start: 1.2620, digits: 5, pip: 0.0001, quote: 'USD' }),
  USDJPY: Object.freeze({ start: 146.50, digits: 3, pip: 0.01, quote: 'JPY' }),
  USDCHF: Object.freeze({ start: 0.9025, digits: 5, pip: 0.0001, quote: 'CHF' }),
  AUDUSD: Object.freeze({ start: 0.6480, digits: 5, pip: 0.0001, quote: 'USD' }),
});

/**
 * Deterministic deal schedule: symbol, direction, lots, and signed pips
 * of price movement favorable (+) / adverse (-) to the position. The
 * first two entries are the split-second EURUSD micro-lot pair with
 * identical economics (structural property the research relied on).
 */
const DEAL_SCHEDULE = Object.freeze([
  Object.freeze({ symbol: 'EURUSD', direction: 'Buy', lots: 0.01, pips: -0.3, split: true }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Buy', lots: 0.01, pips: -0.3, split: true }),
  Object.freeze({ symbol: 'USDJPY', direction: 'Buy', lots: 4, pips: -4.2 }),
  Object.freeze({ symbol: 'USDCHF', direction: 'Sell', lots: 4, pips: 6.5 }),
  Object.freeze({ symbol: 'GBPUSD', direction: 'Sell', lots: 0.01, pips: 2.0 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Buy', lots: 4, pips: -1.8 }),
  Object.freeze({ symbol: 'AUDUSD', direction: 'Sell', lots: 4, pips: 3.1 }),
  Object.freeze({ symbol: 'GBPUSD', direction: 'Buy', lots: 4, pips: -2.7 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Sell', lots: 0.01, pips: -1.5 }),
  Object.freeze({ symbol: 'USDJPY', direction: 'Sell', lots: 4, pips: 3.8 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Buy', lots: 4, pips: -3.6 }),
  Object.freeze({ symbol: 'AUDUSD', direction: 'Buy', lots: 4, pips: -2.2 }),
  Object.freeze({ symbol: 'USDCHF', direction: 'Buy', lots: 0.01, pips: 1.4 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Sell', lots: 4, pips: -0.9 }),
  Object.freeze({ symbol: 'GBPUSD', direction: 'Buy', lots: 4, pips: 2.6 }),
  Object.freeze({ symbol: 'USDJPY', direction: 'Buy', lots: 4, pips: -5.1 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Buy', lots: 0.01, pips: -0.8 }),
  Object.freeze({ symbol: 'AUDUSD', direction: 'Sell', lots: 4, pips: -1.6 }),
  Object.freeze({ symbol: 'EURUSD', direction: 'Sell', lots: 4, pips: -2.4 }),
]);

const formatPrice = (value, digits) => value.toFixed(digits);
const formatBalance = (cents) => (cents < 0 ? '-' : '') + (Math.abs(cents) / 100).toFixed(2);

function formatClock(rng, totalSeconds) {
  const hh = String(Math.floor(totalSeconds / 3600) + 8).padStart(2, '0');
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const ss = String(Math.floor(totalSeconds % 60)).padStart(2, '0');
  const ms = String(Math.floor(rng() * 1000)).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

/** Signed USD gross P&L of one synthetic deal. */
function grossUsdOf(deal, entry, exit) {
  const priceDelta = exit - entry;
  const directionSign = deal.direction === 'Buy' ? 1 : -1;
  const quoteAmount = priceDelta * 100000 * deal.lots * directionSign;
  const spec = SYMBOL_PRICES[deal.symbol];
  if (spec.quote === 'JPY' || spec.quote === 'CHF') return quoteAmount / exit;
  return quoteAmount;
}

/**
 * Build the full synthetic statement text. Deterministic: the same call
 * always produces the same text.
 */
function buildSyntheticStatementFixture() {
  const rng = mulberry32(20260115);
  const lines = ['Deals'];
  lines.push('Deal ID,Order ID,Symbol,Opening direction,Opening time (UTC+0),Closing time (UTC+0),Entry price,Closing price,Closing quantity,Net USD,Balance USD');

  const priceState = {};
  for (const symbol of Object.keys(SYMBOL_PRICES)) {
    priceState[symbol] = SYMBOL_PRICES[symbol].start;
  }

  let balanceCents = SYNTHETIC_START_BALANCE_CENTS;
  let baseSeconds = 0;
  let splitOpenTime = null;
  let splitPrices = null;

  DEAL_SCHEDULE.forEach((deal, index) => {
    const spec = SYMBOL_PRICES[deal.symbol];
    let entry;
    let exit;
    if (deal.split && splitPrices !== null) {
      // The second half of the split-second pair: IDENTICAL economics
      // (same entry/exit) as the first — the structural duplicate.
      entry = splitPrices.entry;
      exit = splitPrices.exit;
    } else {
      priceState[deal.symbol] += (rng() - 0.5) * spec.pip * 40;
      entry = priceState[deal.symbol];
      exit = entry + deal.pips * spec.pip * (deal.direction === 'Buy' ? 1 : -1);
      priceState[deal.symbol] = exit;
      if (deal.split) splitPrices = { entry, exit };
    }

    entry = Number(entry.toFixed(spec.digits));
    exit = Number(exit.toFixed(spec.digits));
    const grossUsd = grossUsdOf(deal, entry, exit);
    const commissionUsd = SYNTHETIC_COMMISSION_USD_PER_LOT * deal.lots;
    const netCents = Math.round((grossUsd - commissionUsd) * 100);
    balanceCents += netCents;

    let openedAt;
    let closedAt;
    if (deal.split) {
      if (splitOpenTime === null) {
        splitOpenTime = `${SYNTHETIC_WINDOW_DATE} 08:02:11.420`;
        openedAt = splitOpenTime;
        closedAt = `${SYNTHETIC_WINDOW_DATE} 08:02:12.061`;
      } else {
        openedAt = splitOpenTime;
        closedAt = `${SYNTHETIC_WINDOW_DATE} 08:02:12.770`;
      }
    } else {
      baseSeconds += 1200 + Math.floor(rng() * 2400);
      const openClock = formatClock(rng, baseSeconds);
      baseSeconds += 90 + Math.floor(rng() * 900);
      const closeClock = formatClock(rng, baseSeconds);
      openedAt = `${SYNTHETIC_WINDOW_DATE} ${openClock}`;
      closedAt = `${SYNTHETIC_WINDOW_DATE} ${closeClock}`;
    }

    const dealId = `DID-S${String(index + 1).padStart(5, '0')}`;
    const orderId = `ORD-S${String(index + 1).padStart(5, '0')}`;
    lines.push(
      `${dealId},${orderId},${deal.symbol},${deal.direction},${openedAt},${closedAt},`
      + `${formatPrice(entry, spec.digits)},${formatPrice(exit, spec.digits)},`
      + `${deal.lots} Lots,${formatBalance(netCents)},${formatBalance(balanceCents)}`,
    );
  });

  const windowNetCents = balanceCents - SYNTHETIC_START_BALANCE_CENTS;
  lines.push('');
  lines.push(`,,,,,,,,,${formatBalance(windowNetCents)},`);
  lines.push('');
  lines.push('Summary');
  lines.push('Deposit,Withdrawal,Total net,Equity,Unr. P&L,Realised P&L,Margin,Free margin,Margin level');
  const exportBalanceCents = balanceCents + SYNTHETIC_EXPORT_GAP_CENTS;
  lines.push(`0.00,0.00,0.00,${formatBalance(exportBalanceCents)},0.00,`
    + `${formatBalance(windowNetCents)},0.00,${formatBalance(exportBalanceCents)},∞`);
  lines.push('');
  lines.push('Balance');
  lines.push(formatBalance(exportBalanceCents));
  lines.push('');

  return lines.join('\n');
}

module.exports = {
  SYNTHETIC_WINDOW_DATE,
  SYNTHETIC_START_BALANCE_CENTS,
  SYNTHETIC_COMMISSION_USD_PER_LOT,
  SYNTHETIC_EXPORT_GAP_CENTS,
  DEAL_SCHEDULE,
  buildSyntheticStatementFixture,
};
