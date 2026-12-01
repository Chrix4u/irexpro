'use strict';
/**
 * Pins the independent cross-strategy corpus reproduction to the GENUINE
 * broker evidence fixture. Every asserted number is recomputed exactly from
 * apps/api/scripts/fixtures/pepperstone-demo-deal-fingerprints.csv using the
 * script's own BigInt decimal arithmetic — these are the public-safe
 * reproduction anchors for the 2026-12-02 cross-strategy workstream.
 */
const test = require('node:test');
const assert = require('node:assert');
const { main } = require('./reproduce-november-corpus.cjs');

test('corpus economics reproduce exactly from raw broker deal prices', () => {
  const result = main();

  assert.equal(result.deals, 424);
  assert.equal(result.window_utc.first_close, '2026-11-10T00:24:41.249Z');
  assert.equal(result.window_utc.last_close, '2026-11-23T21:12:55.985Z');

  // Independent price-level recomputation must validate the statement's own
  // gross column for every single deal (tolerance: broker cent rounding).
  assert.equal(result.gross_recomputation.mismatches_beyond_2_cents, 0);

  // Balance chain and closing balance.
  assert.equal(result.balance_chain_exact, true);
  assert.equal(result.closing_balance_usd, '42954.79');

  // Aggregate economics (exact decimal strings).
  assert.equal(result.economics.net_total_usd, '-7045.21');
  assert.equal(result.economics.gross_total_usd, '-693.88');
  assert.equal(result.economics.commission_residual_total_usd, '-6351.33');
  assert.equal(result.economics.net_wins, 227);
  assert.equal(result.economics.net_losses, 197);
  assert.equal(result.economics.net_win_rate, 53.54);
  assert.equal(result.economics.profit_factor_net_basis, 0.6348);
  assert.equal(result.economics.profit_factor_gross_basis, 0.9577);
  assert.equal(result.economics.total_lots, '1058.55');

  // Commission family anchor used by the cross-strategy cost model.
  assert.equal(result.economics.commission_per_lot_round_turn_usd.max, '-5.9983');

  // The single worst per-lot residual stays within the documented family
  // (minimum-commission rounding / swap-bearing deals), never positive.
  assert.equal(result.economics.commission_per_lot_round_turn_usd.min, '-9.0000');
});

test('per-symbol and per-side aggregates reproduce exactly', () => {
  const result = main();
  const bySymbol = Object.fromEntries(result.by_symbol.map((s) => [s.symbol, s]));
  assert.equal(bySymbol.AUDUSD.deals, 122);
  assert.equal(bySymbol.AUDUSD.net_usd, '-934.53');
  assert.equal(bySymbol.EURUSD.net_usd, '-28.01');
  assert.equal(bySymbol.USDJPY.net_usd, '-2487.72');
  assert.equal(bySymbol.USDCAD.net_usd, '-2300.92');

  const bySide = Object.fromEntries(result.by_side.map((s) => [s.side, s]));
  assert.equal(bySide.Buy.deals, 143);
  assert.equal(bySide.Buy.net_usd, '-4396.12');
  assert.equal(bySide.Sell.deals, 281);
  assert.equal(bySide.Sell.net_usd, '-2649.09');
});

test('session buckets are complete and every deal is counted once', () => {
  const result = main();
  const totalSessionDeals = result.by_session.reduce((sum, s) => sum + s.deals, 0);
  assert.equal(totalSessionDeals, 424);
  const totalSymbolDeals = result.by_symbol.reduce((sum, s) => sum + s.deals, 0);
  assert.equal(totalSymbolDeals, 424);
});
