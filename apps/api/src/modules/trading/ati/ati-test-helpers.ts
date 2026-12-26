/**
 * IREX-ATI-001 — shared test helpers for the ATI suite.
 *
 * Deterministic candle streams, position facts, forecast fixtures (mirrors
 * the APG apg-test-helpers discipline).
 */
import {
  AtiHorizonForecast,
  AtiHorizonMinutes,
  AtiManagementInput,
  AtiMarketFeatureSnapshot,
  AtiMultiHorizonForecast,
} from './ati-contracts';
import { ApgBrokerMark, ApgM1Candle, ApgPositionFacts } from '../apg/apg-contracts';
import { buildAtiMarketFeatureSnapshot } from './mhpe/market-features';

const MIN = 60_000;

export function atiCandle(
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

/** Rising series: each bar up `step`, range `range`. */
export function risingSeries(
  bars: number,
  start = 1.1,
  step = 0.00012,
  range = 0.00006,
  from = new Date('2026-12-21T08:00:00Z'),
): ApgM1Candle[] {
  const out: ApgM1Candle[] = [];
  let price = start;
  for (let i = 0; i < bars; i++) {
    const open = price;
    const close = price + step;
    out.push(
      atiCandle(
        new Date(from.getTime() + i * MIN),
        open,
        Math.max(open, close) + range / 2,
        Math.min(open, close) - range / 2,
        close,
      ),
    );
    price = close;
  }
  return out;
}

/** Falling series: each bar down `step`. */
export function fallingSeries(
  bars: number,
  start = 1.1,
  step = 0.00012,
  range = 0.00006,
  from = new Date('2026-12-21T08:00:00Z'),
): ApgM1Candle[] {
  const out: ApgM1Candle[] = [];
  let price = start;
  for (let i = 0; i < bars; i++) {
    const open = price;
    const close = price - step;
    out.push(
      atiCandle(
        new Date(from.getTime() + i * MIN),
        open,
        Math.max(open, close) + range / 2,
        Math.min(open, close) - range / 2,
        close,
      ),
    );
    price = close;
  }
  return out;
}

/** Flat series with controllable intrabar wiggles. */
export function flatSeries(
  bars: number,
  mid = 1.1,
  wiggle = 0.00005,
  from = new Date('2026-12-21T08:00:00Z'),
): ApgM1Candle[] {
  const out: ApgM1Candle[] = [];
  for (let i = 0; i < bars; i++) {
    const w = (i % 2 === 0 ? 1 : -1) * wiggle;
    out.push(
      atiCandle(new Date(from.getTime() + i * MIN), mid, mid + wiggle, mid - wiggle, mid + w),
    );
  }
  return out;
}

export function atiFacts(overrides: Partial<ApgPositionFacts> = {}): ApgPositionFacts {
  return {
    positionId: 'pos-test',
    tradeId: 'trade-test',
    userId: 'user-test',
    brokerConnectionId: 'conn-test',
    accountKey: 'conn-test:DEMO',
    accountType: 'DEMO',
    accountCurrency: 'USD',
    brokerId: 'pepperstone-ctrader',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: 0.05,
    entryPrice: 1.1,
    originalStopLoss: 1.097,
    originalTakeProfit: 1.106,
    openedAt: new Date('2026-12-21T08:00:00Z'),
    initialRiskPnl: 15,
    strategyRoute: 'TREND_CONTINUATION',
    isM1Strategy: true,
    ...overrides,
  };
}

export function atiMark(
  price: number,
  at = new Date('2026-12-21T09:00:00Z'),
  overrides: Partial<ApgBrokerMark> = {},
): ApgBrokerMark {
  return {
    observedAt: at,
    netPnl: 0,
    currentPrice: price,
    stopLoss: 1.097,
    takeProfit: 1.106,
    markIsStale: false,
    markObservedAt: at,
    commission: 0.03,
    swap: 0,
    ...overrides,
  };
}

/** A synthetic-but-valid forecast grid: N horizons with configurable
 *  bullish/bearish/continuation/reversal probabilities and expected moves. */
export function atiForecastFixture(
  overrides: Partial<Record<AtiHorizonMinutes, Partial<AtiHorizonForecast>>> = {},
  instrument = 'EURUSD',
): AtiMultiHorizonForecast {
  const atr15 = 0.0009;
  const horizons = {} as Record<AtiHorizonMinutes, AtiHorizonForecast>;
  for (const h of [1, 2, 3, 5, 10, 15, 20, 30, 60, 120] as const) {
    const o = overrides[h] ?? {};
    const bull = o.bullishProbability ?? 0.4;
    const bear = o.bearishProbability ?? 0.3;
    horizons[h] = {
      horizonMinutes: h,
      bullishProbability: bull,
      bearishProbability: bear,
      neutralProbability: Math.max(0, 1 - bull - bear),
      expectedMovePips: o.expectedMovePips ?? 1.2,
      expectedMoveAtr: o.expectedMoveAtr ?? 0.1,
      expectedNetReturnR: o.expectedNetReturnR ?? 0.02,
      moveSigmaPips: o.moveSigmaPips ?? 4,
      reversalProbability: o.reversalProbability ?? 0.2,
      continuationProbability: o.continuationProbability ?? 0.3,
      expectedMfeAtr: o.expectedMfeAtr ?? 0.4,
      expectedMaeAtr: o.expectedMaeAtr ?? 0.4,
      source: o.source ?? 'BASELINE',
      modelVersion: o.modelVersion ?? 'fixture-v1',
      ...o,
    } as AtiHorizonForecast;
  }
  const rel = [5, 10, 15, 30].map((h) => horizons[h as 5]);
  const bull = rel.reduce((a, f) => a + f.bullishProbability, 0) / rel.length;
  const bear = rel.reduce((a, f) => a + f.bearishProbability, 0) / rel.length;
  return {
    instrument,
    observedAtISO: '2026-12-21T09:00:00Z',
    atr15,
    referenceStopDistance: 1.5 * atr15,
    horizons,
    dominantDirection: bull > bear + 0.05 ? 'BULLISH' : bear > bull + 0.05 ? 'BEARISH' : 'NEUTRAL',
    dominantConfidence: Math.round(Math.max(bull, bear) * 1000) / 1000,
    engineVersion: 'ati-mhpe-v1',
  };
}

export function defaultFamilyConfigs() {
  return {
    mph: {
      minNetHarvestR: 0.05,
      targetCostMultiple: 1.6,
      maxTargetR: 0.35,
      earlyCutAdverseR: 0.55,
      earlyWindowMin: 5,
      trailActivationR: 0.08,
      trailAtrFraction: 0.9,
    },
    ath: {
      baseTrailK: 1.5,
      confirmationBars: 3,
      momentumTrailK: 2.5,
      continuationWidenThreshold: 0.55,
      pullbackAtrFraction: 1.0,
      peakRetentionFloor: 0.6,
      partialHarvestFraction: 0.5,
      partialHarvestReversalThreshold: 0.45,
    },
    pst: {
      htfWindowBars: 8,
      htfTrendThreshold: 0.5,
      reversalExitThreshold: 0.6,
      protectionActivationR: 0.3,
      alignedTrailK: 3.0,
    },
  };
}

export function managementInput(overrides: Partial<AtiManagementInput> = {}): AtiManagementInput {
  const facts = overrides.facts ?? atiFacts();
  const candles = overrides.candles ?? risingSeries(30, facts.entryPrice);
  const last = candles[candles.length - 1];
  const sign = facts.direction === 'BUY' ? 1 : -1;
  const stopDistance = Math.abs(facts.entryPrice - facts.originalStopLoss);
  const currentR = (sign * (last.close - facts.entryPrice)) / stopDistance;
  let peakR = currentR;
  for (const c of candles) {
    const r = (sign * ((sign === 1 ? c.high : c.low) - facts.entryPrice)) / stopDistance;
    if (r > peakR) peakR = r;
  }
  return {
    facts,
    candles,
    mark: overrides.mark ?? atiMark(last.close, new Date(last.bucketTime.getTime() + MIN)),
    forecast: overrides.forecast !== undefined ? overrides.forecast : atiForecastFixture(),
    config: overrides.config ?? defaultFamilyConfigs(),
    currentR,
    peakR,
    exitCostR: overrides.exitCostR ?? 0.08,
    stopDistance: overrides.stopDistance ?? stopDistance,
  };
}

/** Build a REAL market-feature snapshot from a candle series (for MHPE tests). */
export function snapshotFromSeries(
  instrument: string,
  candles: ApgM1Candle[],
): AtiMarketFeatureSnapshot | null {
  const last = candles[candles.length - 1];
  return buildAtiMarketFeatureSnapshot(
    instrument,
    candles,
    new Date(last.bucketTime.getTime() + MIN).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  );
}
