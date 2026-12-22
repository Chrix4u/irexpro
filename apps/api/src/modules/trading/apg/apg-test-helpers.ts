/**
 * IREX-APG-001 — test helpers: deterministic fixtures for the A–J scenarios.
 *
 * Builds synthetic M1 candle streams (rising, falling, pullback, reversal,
 * flat), broker marks, position facts and telemetry with fully controlled
 * freshness so every scenario is deterministic.
 */
import {
  ApgBrokerMark,
  ApgM1Candle,
  ApgPathTelemetry,
  ApgPositionFacts,
} from './apg-contracts';

const MIN = 60_000;

export function candle(
  bucketTime: Date,
  open: number,
  high: number,
  low: number,
  close: number,
  options: Partial<ApgM1Candle> = {},
): ApgM1Candle {
  return {
    bucketTime,
    open,
    high,
    low,
    close,
    spreadClose: 0.00008,
    sampleCount: 12,
    positiveQuoteSampleCount: 12,
    lastQuoteSampleAt: new Date(bucketTime.getTime() + 30_000),
    source: 'ctrader-broker-native',
    ...options,
  };
}

/** Deterministic random-walk-ish generator with a seeded PRNG. */
export function makeM1Series(options: {
  from: Date;
  bars: number;
  start: number;
  /** drift per bar in price units (positive = up) */
  drift: number;
  /** amplitude of mean-reverting noise */
  noise: number;
  spread?: number;
  seed?: number;
}): ApgM1Candle[] {
  let state = (options.seed ?? 42) | 0;
  const rand = (): number => {
    // xorshift32 — deterministic across runs and Node versions.
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 10_000) / 10_000 - 0.5;
  };
  const candles: ApgM1Candle[] = [];
  let price = options.start;
  for (let i = 0; i < options.bars; i++) {
    const bucketTime = new Date(options.from.getTime() + i * MIN);
    const open = price;
    const drift = options.drift;
    const noise = rand() * options.noise;
    const close = open + drift + noise;
    const high = Math.max(open, close) + Math.abs(rand()) * options.noise * 0.5;
    const low = Math.min(open, close) - Math.abs(rand()) * options.noise * 0.5;
    candles.push(
      candle(bucketTime, r4(open), r4(high), r4(low), r4(close), {
        spreadClose: options.spread ?? 0.00008,
      }),
    );
    price = close;
  }
  // newest first (deployed ordering)
  return candles.reverse();
}

function r4(x: number): number {
  return Number(x.toFixed(5));
}

export function facts(overrides: Partial<ApgPositionFacts> = {}): ApgPositionFacts {
  return {
    positionId: 'pos-test-1',
    tradeId: '00000000-0000-4000-8000-0000000000aa',
    userId: '00000000-0000-4000-8000-0000000000bb',
    brokerConnectionId: '00000000-0000-4000-8000-0000000000cc',
    accountKey: 'user:conn:USD',
    accountType: 'DEMO',
    accountCurrency: 'USD',
    brokerId: 'pepperstone-ctrader',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: 0.05,
    entryPrice: 1.1,
    originalStopLoss: 1.099, // 10 pips risk
    originalTakeProfit: 1.103, // 30 pips target (3R)
    openedAt: new Date('2026-12-22T08:00:00Z'),
    initialRiskPnl: 5.0,
    strategyRoute: 'TREND_CONTINUATION',
    isM1Strategy: true,
    ...overrides,
  };
}

export function mark(overrides: Partial<ApgBrokerMark> = {}, now = new Date('2026-12-22T09:00:00Z')): ApgBrokerMark {
  return {
    observedAt: now,
    netPnl: 0,
    currentPrice: 1.1,
    stopLoss: 1.099,
    takeProfit: 1.103,
    markIsStale: false,
    markObservedAt: now,
    commission: 0.03,
    swap: 0,
    ...overrides,
  };
}

export function telemetry(overrides: Partial<ApgPathTelemetry> = {}): ApgPathTelemetry {
  return {
    maxFavorablePnl: 0,
    maxAdversePnl: 0,
    profitGiveback: 0,
    observationCount: 1,
    peakObservedAt: null,
    lastObservedAt: null,
    ...overrides,
  };
}

/** P&L for a BUY at entry with 10-pip risk = $5 (0.05 lots, pip value $0.5). */
export function buyPnl(price: number, entry = 1.1): number {
  return Number(((price - entry) * 5000).toFixed(4)); // 0.05 lots: $50/pip... adjusted: 10 pips = $5 ⇒ $0.5/pip
}

/** Price that produces a given P&L for the default BUY facts. */
export function priceForR(r: number, entry = 1.1, riskPips = 10, pipValue = 0.5): number {
  return Number((entry + (r * riskPips * pipValue) / 5000).toFixed(5));
}
