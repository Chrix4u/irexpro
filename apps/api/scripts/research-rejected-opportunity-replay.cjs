'use strict';
// Offline research: rejected-opportunity replay and historical validation.
//
// The task requires replaying rejected opportunities using decision-time
// evidence and subsequent broker-native candles, measuring profitability and
// unprofitability of rejected opportunities, net profitability after trading
// costs, profit factor, maximum drawdown, directional accuracy, maximum
// favourable and adverse excursions, and performance by instrument,
// direction, strategy and market session - without look-ahead bias or
// selective reporting.
//
// Design guarantees:
//   - Every replayed record carries ONLY decision-time evidence for its
//     entry/stop/target decision; the subsequent candle path is used solely
//     to resolve the outcome, never to modify the decision.
//   - Candles must open strictly after the decision time; any record whose
//     path starts at or before the decision is excluded and COUNTED, never
//     silently dropped (no selective reporting).
//   - Outcome resolution is conservative: when a single candle touches both
//     stop and target, the STOP is assumed to fill first.
//   - Records are processed in strict chronological order; the drawdown
//     series never sees the future.
//   - Costs are per-record and deducted from every outcome (net = gross - cost).
//
// This module is offline research tooling. It never imports the execution
// scheduler, never touches a database or broker, and every output carries
// executionAuthority 'NONE'. A profitable replayed rejection is evidence
// about the rejection policy, never an authorization to trade.

// ---------------------------------------------------------------------------
// Session classification (UTC hours, predeclared).
// ---------------------------------------------------------------------------

function sessionOfUtcHour(hour) {
  if (hour >= 7 && hour < 12) return 'LONDON';
  if (hour >= 12 && hour < 16) return 'LONDON_NEWYORK_OVERLAP';
  if (hour >= 16 && hour < 20) return 'NEWYORK';
  return 'ASIA_OFFPEAK';
}

function pipSizeOf(instrument) {
  return String(instrument || '').toUpperCase().endsWith('JPY') ? 0.01 : 0.0001;
}

// ---------------------------------------------------------------------------
// Record validation (fail closed, count everything).
// ---------------------------------------------------------------------------

function validateReplayRecord(record) {
  if (!record || typeof record !== 'object') return 'RECORD_NOT_OBJECT';
  if (typeof record.instrument !== 'string' || record.instrument.length === 0) {
    return 'INSTRUMENT_MISSING';
  }
  if (record.direction !== 'BUY' && record.direction !== 'SELL') return 'DIRECTION_INVALID';
  if (!record.decisionTime) return 'DECISION_TIME_MISSING';
  const decisionMs = new Date(record.decisionTime).getTime();
  if (!Number.isFinite(decisionMs)) return 'DECISION_TIME_INVALID';
  const entry = Number(record.entryPrice);
  const stop = Number(record.stopLoss);
  const target = Number(record.takeProfit);
  if (![entry, stop, target].every((v) => Number.isFinite(v) && v > 0)) {
    return 'PRICES_INVALID';
  }
  const geometryValid =
    record.direction === 'BUY' ? stop < entry && target > entry : stop > entry && target < entry;
  if (!geometryValid) return 'GEOMETRY_INVALID';
  const cost = Number(record.executionCostR);
  if (!Number.isFinite(cost) || cost < 0) return 'EXECUTION_COST_R_INVALID';
  if (!Array.isArray(record.subsequentCandles) || record.subsequentCandles.length === 0) {
    return 'CANDLES_MISSING';
  }
  for (const candle of record.subsequentCandles) {
    const openMs = new Date(candle.openTime).getTime();
    if (!Number.isFinite(openMs)) return 'CANDLE_TIME_INVALID';
    if (openMs <= decisionMs) return 'CANDLE_NOT_AFTER_DECISION';
    if (
      ![candle.high, candle.low, candle.close].every((v) => Number.isFinite(v) && v > 0) ||
      candle.high < candle.low
    ) {
      return 'CANDLE_PRICES_INVALID';
    }
  }
  if (
    record.strategyRoute &&
    !['TREND_CONTINUATION', 'CONFIRMED_REVERSAL', 'EARLY_TRANSITION'].includes(record.strategyRoute)
  ) {
    return 'STRATEGY_ROUTE_INVALID';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Outcome resolution (conservative, path-only).
// ---------------------------------------------------------------------------

/**
 * Resolve one replayed trade over its subsequent candle path. The stop is
 * assumed to fill before the target inside any single candle that touches
 * both (no look-ahead, no best-case filling).
 */
function resolveOutcome(record) {
  const entry = Number(record.entryPrice);
  const stop = Number(record.stopLoss);
  const target = Number(record.takeProfit);
  const stopDistance = Math.abs(entry - stop);
  const targetR = Math.abs(target - entry) / stopDistance;
  const buy = record.direction === 'BUY';
  let mfeR = 0;
  let maeR = 0;
  let outcomeR = null;
  let barsHeld = 0;

  for (const candle of record.subsequentCandles) {
    barsHeld += 1;
    const favourable = buy ? candle.high - entry : entry - candle.low;
    const adverse = buy ? entry - candle.low : candle.high - entry;
    if (favourable > 0) mfeR = Math.max(mfeR, Math.min(favourable / stopDistance, targetR));
    if (adverse > 0) maeR = Math.max(maeR, Math.min(adverse / stopDistance, 1));
    const stopTouched = buy ? candle.low <= stop : candle.high >= stop;
    const targetTouched = buy ? candle.high >= target : candle.low <= target;
    if (stopTouched) {
      // Conservative: stop first when both touch in the same candle.
      outcomeR = -1;
      break;
    }
    if (targetTouched) {
      outcomeR = targetR;
      break;
    }
  }
  if (outcomeR === null) {
    // Window ended without a touch: mark to the final close.
    const last = record.subsequentCandles[record.subsequentCandles.length - 1];
    const move = buy ? last.close - entry : entry - last.close;
    outcomeR = Math.max(-1, Math.min(move / stopDistance, targetR));
  }
  return {
    grossR: Number(outcomeR.toFixed(6)),
    mfeR: Number(mfeR.toFixed(4)),
    maeR: Number(maeR.toFixed(4)),
    barsHeld,
    targetR: Number(targetR.toFixed(4)),
    stopDistancePips: Number((stopDistance / pipSizeOf(record.instrument)).toFixed(2)),
    resolvedBy:
      outcomeR === -1 ? 'STOP' : outcomeR === targetR ? 'TARGET' : 'WINDOW_CLOSE',
  };
}

// ---------------------------------------------------------------------------
// Metrics.
// ---------------------------------------------------------------------------

function profitFactor(netOutcomes) {
  const grossProfit = netOutcomes.filter((r) => r > 0).reduce((s, r) => s + r, 0);
  const grossLoss = Math.abs(netOutcomes.filter((r) => r < 0).reduce((s, r) => s + r, 0));
  if (grossLoss === 0) return grossProfit > 0 ? Number.POSITIVE_INFINITY : null;
  return Number((grossProfit / grossLoss).toFixed(4));
}

function maxDrawdownNetR(netOutcomes) {
  let peak = 0;
  let equity = 0;
  let maxDd = 0;
  for (const r of netOutcomes) {
    equity += r;
    if (equity > peak) peak = equity;
    if (peak - equity > maxDd) maxDd = peak - equity;
  }
  return Number(maxDd.toFixed(4));
}

function summarizeOutcomes(resolved) {
  const nets = resolved.map((r) => r.grossR - r.executionCostR);
  const profitable = nets.filter((r) => r > 0).length;
  const unprofitable = nets.filter((r) => r <= 0).length;
  return {
    opportunities: resolved.length,
    profitableRejectedOpportunities: profitable,
    unprofitableRejectedOpportunities: unprofitable,
    winRate: resolved.length ? Number((profitable / resolved.length).toFixed(4)) : null,
    directionalAccuracy: resolved.length ? Number((profitable / resolved.length).toFixed(4)) : null,
    netR: Number(nets.reduce((s, r) => s + r, 0).toFixed(4)),
    netRPerOpportunity: resolved.length
      ? Number((nets.reduce((s, r) => s + r, 0) / resolved.length).toFixed(4))
      : null,
    grossCostR: Number(
      resolved.reduce((s, r) => s + r.executionCostR, 0).toFixed(4),
    ),
    profitFactor: profitFactor(nets),
    maxDrawdownNetR: maxDrawdownNetR(nets),
    averageMfeR: resolved.length
      ? Number((resolved.reduce((s, r) => s + r.mfeR, 0) / resolved.length).toFixed(4))
      : null,
    averageMaeR: resolved.length
      ? Number((resolved.reduce((s, r) => s + r.maeR, 0) / resolved.length).toFixed(4))
      : null,
    maxMfeR: resolved.length ? Number(Math.max(...resolved.map((r) => r.mfeR)).toFixed(4)) : null,
    maxMaeR: resolved.length ? Number(Math.max(...resolved.map((r) => r.maeR)).toFixed(4)) : null,
  };
}

function stratify(resolved) {
  const buckets = new Map();
  for (const record of resolved) {
    const groups = [
      ['instrument', record.instrument],
      ['direction', record.direction],
      [
        'strategy',
        record.strategyRoute ?? 'UNSPECIFIED',
      ],
      ['session', sessionOfUtcHour(new Date(record.decisionTime).getUTCHours())],
    ];
    for (const [dimension, key] of groups) {
      const mapKey = `${dimension}:${key}`;
      const bucket = buckets.get(mapKey) ?? { dimension, key, records: [] };
      bucket.records.push(record);
      buckets.set(mapKey, bucket);
    }
  }
  const strata = [];
  for (const bucket of buckets.values()) {
    // Every stratum present in the data is reported, including the
    // unprofitable ones (no selective reporting).
    strata.push({ dimension: bucket.dimension, key: bucket.key, ...summarizeOutcomes(bucket.records) });
  }
  strata.sort((a, b) => a.dimension.localeCompare(b.dimension) || a.key.localeCompare(b.key));
  return strata;
}

// ---------------------------------------------------------------------------
// Replay.
// ---------------------------------------------------------------------------

/**
 * Replay a cohort of rejected opportunities. Records carry decision-time
 * evidence (entry/stop/target proposed at decision time, rejection codes)
 * plus the subsequent broker-native candle path. The replay resolves each
 * outcome, deducts per-record costs and reports the full predeclared metric
 * set with strata. Invalid records are counted with their error, never
 * silently excluded.
 */
function replayRejectedOpportunities(records, options = {}) {
  const holdoutFraction =
    Number.isFinite(options.holdoutFraction) && options.holdoutFraction >= 0 && options.holdoutFraction <= 1
      ? options.holdoutFraction
      : 0;
  const received = Array.isArray(records) ? records : [];
  const valid = [];
  const invalid = [];
  for (const record of received) {
    const error = validateReplayRecord(record);
    if (error) invalid.push({ error, decisionTime: record?.decisionTime ?? null });
    else valid.push(record);
  }
  const chronological = [...valid].sort(
    (a, b) => new Date(a.decisionTime).getTime() - new Date(b.decisionTime).getTime(),
  );
  const holdoutStart = Math.floor(chronological.length * (1 - holdoutFraction));
  const inSample = chronological.slice(0, holdoutStart);
  const holdout = chronological.slice(holdoutStart);

  const resolveSplit = (split) => {
    const resolved = split.map((record) => ({
      ...resolveOutcome(record),
      executionCostR: Number(record.executionCostR),
      instrument: record.instrument,
      direction: record.direction,
      strategyRoute: record.strategyRoute ?? null,
      decisionTime: record.decisionTime,
      rejectedBy: Array.isArray(record.rejectedBy) ? record.rejectedBy : [],
    }));
    return {
      summary: summarizeOutcomes(resolved),
      resolvedByOutcome: {
        stop: resolved.filter((r) => r.resolvedBy === 'STOP').length,
        target: resolved.filter((r) => r.resolvedBy === 'TARGET').length,
        windowClose: resolved.filter((r) => r.resolvedBy === 'WINDOW_CLOSE').length,
      },
      strata: stratify(resolved),
      records: resolved,
    };
  };

  const full = resolveSplit(chronological);
  return {
    artifact: 'rejected-opportunity-replay-v1',
    researchOnly: true,
    executionAuthority: 'NONE',
    modifiesExecution: false,
    guaranteesProfit: false,
    readinessScoreIsNotProbabilityOfProfit: true,
    accounting: {
      received: received.length,
      analyzed: chronological.length,
      invalid: invalid.length,
      invalidRecords: invalid.slice(0, 20),
      holdoutFraction: Number(holdoutFraction.toFixed(4)),
      inSample: inSample.length,
      holdout: holdout.length,
    },
    inSample: holdoutFraction > 0 ? resolveSplit(inSample) : null,
    holdout: holdoutFraction > 0 ? resolveSplit(holdout) : null,
    overall: full,
  };
}

module.exports = {
  sessionOfUtcHour,
  pipSizeOf,
  validateReplayRecord,
  resolveOutcome,
  profitFactor,
  maxDrawdownNetR,
  summarizeOutcomes,
  replayRejectedOpportunities,
};
