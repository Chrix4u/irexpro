'use strict';
// Offline tests for the rejected-opportunity replay. Run with:
//   node --test apps/api/scripts/research-rejected-opportunity-replay.test.cjs
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  sessionOfUtcHour,
  validateReplayRecord,
  resolveOutcome,
  profitFactor,
  maxDrawdownNetR,
  replayRejectedOpportunities,
} = require('./research-rejected-opportunity-replay.cjs');

// Deterministic synthetic candle builder: a linear path with controlled
// excursions, strictly after the decision time.
function candles(fromIso, count, { step = 0.0002, spikeUp = 0, spikeDown = 0 } = {}) {
  const out = [];
  let t = new Date(fromIso).getTime();
  let price = 1.1;
  for (let i = 0; i < count; i += 1) {
    t += 60_000;
    const open = price;
    const close = price + step;
    out.push({
      openTime: new Date(t).toISOString(),
      high: Math.max(open, close) + spikeUp,
      low: Math.min(open, close) - spikeDown,
      close,
    });
    price = close;
  }
  return out;
}

const BASE_RECORD = {
  instrument: 'EURUSD',
  direction: 'BUY',
  decisionTime: '2026-12-14T09:30:00.000Z',
  entryPrice: 1.1,
  stopLoss: 1.1 - 0.0005,
  takeProfit: 1.1 + 0.0008,
  executionCostR: 0.08,
  strategyRoute: 'TREND_CONTINUATION',
  rejectedBy: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
  subsequentCandles: candles('2026-12-14T09:30:00.000Z', 10),
};

test('validation rejects look-ahead candle paths and counts them, never drops silently', () => {
  assert.equal(validateReplayRecord(BASE_RECORD), null);
  const withPastCandle = {
    ...BASE_RECORD,
    subsequentCandles: [
      { openTime: '2026-12-14T09:29:00.000Z', high: 1.101, low: 1.099, close: 1.1005 },
      ...BASE_RECORD.subsequentCandles,
    ],
  };
  assert.equal(validateReplayRecord(withPastCandle), 'CANDLE_NOT_AFTER_DECISION');
  assert.equal(
    validateReplayRecord({ ...BASE_RECORD, stopLoss: 1.101 }),
    'GEOMETRY_INVALID',
  );
  assert.equal(
    validateReplayRecord({ ...BASE_RECORD, executionCostR: -1 }),
    'EXECUTION_COST_R_INVALID',
  );
  assert.equal(validateReplayRecord(null), 'RECORD_NOT_OBJECT');
});

test('outcome resolution is conservative when one candle touches both stop and target', () => {
  // A single candle that spans both levels: the stop fills first.
  const record = {
    ...BASE_RECORD,
    subsequentCandles: [
      {
        openTime: '2026-12-14T09:31:00.000Z',
        high: 1.1015, // above the 1.1008 target
        low: 1.0994, // below the 1.0995 stop
        close: 1.1005,
      },
    ],
  };
  const outcome = resolveOutcome(record);
  assert.equal(outcome.resolvedBy, 'STOP');
  assert.equal(outcome.grossR, -1);
  // MFE/MAE are capped by the stop/target geometry.
  assert.equal(outcome.mfeR, outcome.targetR);
  assert.equal(outcome.maeR, 1);
});

test('a clean target run resolves to the exact target R', () => {
  // 10 rising candles of 0.0002: price reaches 1.1008+ quickly.
  const outcome = resolveOutcome(BASE_RECORD);
  assert.equal(outcome.resolvedBy, 'TARGET');
  assert.equal(outcome.targetR, 1.6);
  assert.equal(outcome.grossR, 1.6);
  assert.ok(outcome.maeR >= 0 && outcome.maeR < 1);
});

test('an untouched window marks to the final close', () => {
  const flat = {
    ...BASE_RECORD,
    takeProfit: 1.2, // unreachable
    stopLoss: 1.0, // unreachable
    subsequentCandles: candles('2026-12-14T09:30:00.000Z', 5, { step: 0.00001 }),
  };
  const outcome = resolveOutcome(flat);
  assert.equal(outcome.resolvedBy, 'WINDOW_CLOSE');
  assert.ok(outcome.grossR > 0 && outcome.grossR < 1.6);
});

test('metric primitives: profit factor and drawdown', () => {
  assert.equal(profitFactor([1, -1, 1, -1]), 1);
  assert.equal(profitFactor([2, -1, 3, -1]), 2.5);
  assert.equal(profitFactor([1, 1]), Number.POSITIVE_INFINITY);
  assert.equal(profitFactor([]), null);
  // Equity: +2, -1.5, +1 -> peak 2, trough 0.5 -> maxDD 1.5.
  assert.equal(maxDrawdownNetR([2, -1.5, 1]), 1.5);
  assert.equal(maxDrawdownNetR([-1, -1]), 2);
});

test('session classification is predeclared and total', () => {
  assert.equal(sessionOfUtcHour(8), 'LONDON');
  assert.equal(sessionOfUtcHour(13), 'LONDON_NEWYORK_OVERLAP');
  assert.equal(sessionOfUtcHour(17), 'NEWYORK');
  assert.equal(sessionOfUtcHour(3), 'ASIA_OFFPEAK');
  for (let hour = 0; hour < 24; hour += 1) {
    assert.ok(['LONDON', 'LONDON_NEWYORK_OVERLAP', 'NEWYORK', 'ASIA_OFFPEAK'].includes(sessionOfUtcHour(hour)));
  }
});

test('full replay: metrics, costs, strata and invariants', () => {
  const records = [];
  const start = Date.parse('2026-12-14T06:00:00.000Z');
  for (let i = 0; i < 30; i += 1) {
    const decisionTime = new Date(start + i * 3600_000).toISOString();
    const profitable = i % 3 !== 0;
    const sell = i % 4 === 0;
    records.push({
      ...BASE_RECORD,
      instrument: i % 2 === 0 ? 'EURUSD' : 'USDCAD',
      direction: sell ? 'SELL' : 'BUY',
      // SELL rows mirror the protection geometry (stop above, target below).
      stopLoss: sell ? 1.1 + 0.0005 : 1.1 - 0.0005,
      takeProfit: sell ? 1.1 - 0.0008 : 1.1 + 0.0008,
      strategyRoute: i % 5 === 0 ? 'CONFIRMED_REVERSAL' : 'TREND_CONTINUATION',
      decisionTime,
      subsequentCandles: profitable
        ? candles(decisionTime, 10, { step: sell ? -0.0002 : 0.0002 })
        : candles(decisionTime, 10, { step: sell ? 0.0002 : -0.0002 }),
    });
  }
  const replay = replayRejectedOpportunities(records);
  assert.equal(replay.executionAuthority, 'NONE');
  assert.equal(replay.guaranteesProfit, false);
  assert.equal(replay.accounting.received, 30);
  assert.equal(replay.accounting.analyzed, 30);
  assert.equal(replay.accounting.invalid, 0);

  const summary = replay.overall.summary;
  assert.equal(summary.opportunities, 30);
  assert.equal(summary.profitableRejectedOpportunities + summary.unprofitableRejectedOpportunities, 30);
  // 20 profitable at +1.6 gross, 10 stopped at -1.0 gross, cost 0.08 each.
  assert.ok(Math.abs(summary.netR - (20 * (1.6 - 0.08) + 10 * (-1 - 0.08))) < 1e-6);
  assert.equal(summary.grossCostR, 2.4);
  assert.ok(summary.profitFactor > 1);
  assert.ok(summary.maxDrawdownNetR > 0);
  assert.ok(summary.averageMfeR > 0);
  assert.ok(summary.averageMaeR >= 0);
  assert.ok(summary.maxMaeR <= 1 + 1e-9);

  // Strata cover all four dimensions and include losing strata verbatim.
  const dimensions = new Set(replay.overall.strata.map((s) => s.dimension));
  assert.ok(dimensions.has('instrument'));
  assert.ok(dimensions.has('direction'));
  assert.ok(dimensions.has('strategy'));
  assert.ok(dimensions.has('session'));
  for (const stratum of replay.overall.strata) {
    assert.ok(stratum.opportunities > 0);
  }

  // Directional accuracy equals the profitable fraction on this cohort.
  assert.equal(summary.directionalAccuracy, Number((20 / 30).toFixed(4)));
});

test('invalid records are counted and reported, never silently excluded', () => {
  const records = [
    BASE_RECORD,
    { ...BASE_RECORD, subsequentCandles: [] },
    { ...BASE_RECORD, entryPrice: Number.NaN },
  ];
  const replay = replayRejectedOpportunities(records);
  assert.equal(replay.accounting.received, 3);
  assert.equal(replay.accounting.analyzed, 1);
  assert.equal(replay.accounting.invalid, 2);
  assert.equal(replay.accounting.invalidRecords.length, 2);
  assert.ok(replay.accounting.invalidRecords.some((r) => r.error === 'CANDLES_MISSING'));
  assert.ok(replay.accounting.invalidRecords.some((r) => r.error === 'PRICES_INVALID'));
});

test('holdout split replays the same metrics on disjoint chronological windows', () => {
  const records = [];
  const start = Date.parse('2026-12-14T06:00:00.000Z');
  for (let i = 0; i < 20; i += 1) {
    const decisionTime = new Date(start + i * 3600_000).toISOString();
    records.push({
      ...BASE_RECORD,
      decisionTime,
      subsequentCandles: candles(decisionTime, 8),
    });
  }
  const replay = replayRejectedOpportunities(records, { holdoutFraction: 0.25 });
  assert.equal(replay.inSample.summary.opportunities, 15);
  assert.equal(replay.holdout.summary.opportunities, 5);
  assert.equal(
    replay.inSample.summary.opportunities + replay.holdout.summary.opportunities,
    replay.overall.summary.opportunities,
  );
  // Holdout decisions are strictly later than every in-sample decision.
  const lastInSample = new Date(
    replay.inSample.records[replay.inSample.records.length - 1].decisionTime,
  ).getTime();
  for (const record of replay.holdout.records) {
    assert.ok(new Date(record.decisionTime).getTime() > lastInSample);
  }
});

test('JPY instruments use the 0.01 pip size in stop-distance reporting', () => {
  const record = {
    ...BASE_RECORD,
    instrument: 'USDJPY',
    entryPrice: 156.842,
    stopLoss: 156.842 - 0.5,
    takeProfit: 156.842 + 0.8,
    subsequentCandles: candles('2026-12-14T09:30:00.000Z', 6, { step: 0.02 }),
  };
  const outcome = resolveOutcome(record);
  assert.equal(outcome.stopDistancePips, 50);
  assert.equal(outcome.targetR, 1.6);
});
