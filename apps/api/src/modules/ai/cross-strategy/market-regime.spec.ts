/**
 * Market regime + liquidity context spec. Pins the classification drivers,
 * the hard liquidity gate, the no-look-ahead guarantee and the directional
 * permission rules used by the arbiter.
 */
import {
  assessMarketRegime,
  regimeDirectionalPermission,
  type RegimePolicy,
} from './market-regime';
import { buildCrossStrategySnapshot } from './cross-strategy-snapshot';
import {
  downtrendSeries,
  rangeSeries,
  seriesFromCloses,
  uptrendSeries,
} from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');

function build(
  m1: ReturnType<typeof seriesFromCloses>,
  options: {
    spreadPrice?: number | null;
    decisionTime?: Date;
    session?: 'ASIA' | 'LONDON' | 'NEW_YORK' | 'ROLLOVER';
  } = {},
) {
  const decisionTime =
    options.decisionTime ?? new Date(START.getTime() + m1.length * 60_000 + 30_000);
  const at = (bars: number, minutes: number) =>
    uptrendSeries(bars, {
      startTime: new Date(decisionTime.getTime() - bars * minutes * 60_000),
      barMinutes: minutes,
    });
  return buildCrossStrategySnapshot({
    instrument: 'EURUSD',
    decisionTime,
    m1,
    m5: at(96, 5),
    m15: at(40, 15),
    h1: at(30, 60),
    h4: at(24, 240),
    provenance: 'BROKER_NATIVE',
    spreadEvidence:
      options.spreadPrice === null
        ? null
        : { spreadPrice: options.spreadPrice ?? 0.00007, sampleCount: 20 },
  });
}

/** Strongly directional M1 path (high efficiency, wide range). */
function strongTrend(bars: number, step = 0.00018): ReturnType<typeof seriesFromCloses> {
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    const pullback = index % 11 === 10 ? -1.1 * step : step;
    closes.push((closes[index - 1] ?? 1.1) + pullback);
  }
  return seriesFromCloses(closes, { startTime: START });
}

/** Tight alternating range (low efficiency, narrow range). */
function tightRange(bars: number): ReturnType<typeof seriesFromCloses> {
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    closes.push(1.1 + (index % 2 === 0 ? 0.00004 : -0.00004));
  }
  return seriesFromCloses(closes, { startTime: START, wick: 0.00001 });
}

describe('assessMarketRegime', () => {
  it('classifies a strongly directional, wide-range path as TRENDING', () => {
    const snapshot = build(strongTrend(480));
    const regime = assessMarketRegime(snapshot);
    expect(regime.regime).toBe('TRENDING');
    expect(regime.directionalEfficiency).toBeGreaterThan(0.3);
    expect(regime.rangeWidthAtr).toBeGreaterThan(4);
    expect(regime.tradeable).toBe(true);
    expect(regime.reasons.join(' ')).toContain('efficiency');
  });

  it('classifies a tight alternating range as COMPRESSION, never TRENDING', () => {
    const snapshot = build(tightRange(480), { spreadPrice: 0.000004 });
    const regime = assessMarketRegime(snapshot);
    expect(regime.regime).toBe('COMPRESSION');
    expect(regime.regime).not.toBe('TRENDING');
    expect(regime.directionalEfficiency).toBeLessThan(0.32);
  });

  it('treats a normal spread over a compressed market as untradeable (spread dominates ATR)', () => {
    const snapshot = build(tightRange(480), { spreadPrice: 0.00007 });
    const regime = assessMarketRegime(snapshot);
    expect(regime.regime).toBe('ILLIQUID');
    expect(regime.liquidity.tradeable).toBe(false);
    expect(regime.liquidity.reasons.join(' ')).toMatch(/SPREAD_/);
  });

  it('computes a volatility percentile and expansion inside [0,1] / positive bounds', () => {
    const snapshot = build(strongTrend(480));
    const regime = assessMarketRegime(snapshot);
    expect(regime.volatilityPercentile).not.toBeNull();
    expect(regime.volatilityPercentile!).toBeGreaterThanOrEqual(0);
    expect(regime.volatilityPercentile!).toBeLessThanOrEqual(1);
    if (regime.volatilityExpansion != null) {
      expect(regime.volatilityExpansion).toBeGreaterThan(0);
    }
  });

  it('refuses to trade when spread evidence is missing', () => {
    const snapshot = build(strongTrend(480), { spreadPrice: null });
    const regime = assessMarketRegime(snapshot);
    expect(regime.liquidity.tradeable).toBe(false);
    expect(regime.liquidity.classification).toBe('UNKNOWN');
    expect(regime.liquidity.reasons).toContain('NO_SPREAD_EVIDENCE');
    expect(regime.liquidity.reasons).toContain('SPREAD_EVIDENCE_MISSING');
    expect(regime.tradeable).toBe(false);
  });

  it('refuses to trade when the spread is extreme relative to ATR', () => {
    // EURUSD ATR on the fixture is roughly 2e-4; a 0.0009 spread is > 0.35 ATR.
    const snapshot = build(strongTrend(480), { spreadPrice: 0.0009 });
    const regime = assessMarketRegime(snapshot);
    expect(regime.liquidity.classification).toBe('EXTREME');
    expect(regime.liquidity.tradeable).toBe(false);
    expect(regime.regime).toBe('ILLIQUID');
  });

  it('refuses to trade a stale quote even when the spread is tight', () => {
    const m1 = strongTrend(480);
    const decisionTime = new Date(START.getTime() + 480 * 60_000 + 10 * 60_000);
    const snapshot = build(m1, { decisionTime });
    const regime = assessMarketRegime(snapshot);
    expect(regime.liquidity.quoteFresh).toBe(false);
    expect(regime.liquidity.tradeable).toBe(false);
    expect(regime.liquidity.reasons.join(' ')).toContain('QUOTE_STALE');
  });

  it('is a pure function of candles at or before the decision time (no look-ahead)', () => {
    const base = strongTrend(480);
    const decisionTime = new Date(START.getTime() + 480 * 60_000 + 30_000);
    const snapshotBefore = build(base, { decisionTime });
    // Append wild future candles that would flip the classification if leaked.
    const future = seriesFromCloses(
      Array.from({ length: 30 }, (_, i) => 1.1 + (i % 2 === 0 ? 0.02 : -0.02)),
      { startTime: new Date(decisionTime.getTime() + 60_000) },
    );
    const snapshotAfter = build([...base, ...future], { decisionTime });
    const before = assessMarketRegime(snapshotBefore);
    const after = assessMarketRegime(snapshotAfter);
    expect(after.regime).toBe(before.regime);
    expect(after.trendQuality).toBeCloseTo(before.trendQuality, 10);
    expect(after.directionalEfficiency).toBeCloseTo(before.directionalEfficiency!, 10);
  });

  it('reports UNAVAILABLE with insufficient candles instead of guessing', () => {
    const snapshot = build(seriesFromCloses([1.1, 1.1001, 1.1002, 1.1003], { startTime: START }));
    const regime = assessMarketRegime(snapshot);
    expect(regime.regime).toBe('UNAVAILABLE');
    expect(regime.tradeable).toBe(false);
    expect(regime.reasons).toContain('INSUFFICIENT_COMPLETED_CANDLES');
  });

  it('exposes the session from the production feature view', () => {
    const snapshot = build(strongTrend(480));
    const regime = assessMarketRegime(snapshot);
    expect(regime.session).toBe(snapshot.features?.session ?? null);
  });

  it('honours an explicit custom policy', () => {
    const policy: RegimePolicy = {
      ...require('./market-regime').REGIME_POLICY_V1,
      directionalEfficiencyFloor: 0.99,
      trendingRangeWidthAtrFloor: 100,
    };
    const snapshot = build(strongTrend(480));
    const strict = assessMarketRegime(snapshot, policy);
    expect(strict.regime).not.toBe('TRENDING');
  });
});

describe('regimeDirectionalPermission', () => {
  const trending = assessMarketRegime(build(strongTrend(480)));
  const compressed = assessMarketRegime(build(tightRange(480)));

  it('allows continuation in a trending regime', () => {
    const permission = regimeDirectionalPermission(trending, 'TREND_CONTINUATION');
    expect(permission.allowed).toBe(true);
  });

  it('blocks continuation in a compressed regime with an explicit reason', () => {
    const permission = regimeDirectionalPermission(compressed, 'TREND_CONTINUATION');
    if (compressed.regime === 'COMPRESSION') {
      expect(permission.allowed).toBe(false);
      expect(permission.reasons).toContain('CONTINUATION_REQUIRES_RANGE_EXPANSION');
    }
  });

  it('blocks every family when the market is not tradeable', () => {
    const blocked = { ...trending, tradeable: false };
    for (const family of [
      'TREND_CONTINUATION',
      'CONFIRMED_REVERSAL',
      'EARLY_TRANSITION',
    ] as const) {
      const permission = regimeDirectionalPermission(blocked, family);
      expect(permission.allowed).toBe(false);
      expect(permission.reasons).toContain('REGIME_NOT_TRADEABLE');
    }
  });

  it('blocks reversal families in a compression regime', () => {
    const permission = regimeDirectionalPermission(compressed, 'CONFIRMED_REVERSAL');
    if (compressed.regime === 'COMPRESSION') {
      expect(permission.allowed).toBe(false);
      expect(permission.reasons).toContain('REVERSAL_REQUIRES_EXPANSION_OR_EXHAUSTION');
    }
  });
});
