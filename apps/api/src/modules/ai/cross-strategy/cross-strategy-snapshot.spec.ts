/**
 * Immutable cross-strategy snapshot spec: completed-candle-only admission
 * (no unfinished-candle leakage), multi-window availability, deep freezing,
 * fingerprint stability and provenance tagging.
 */
import {
  buildCrossStrategySnapshot,
  CROSS_STRATEGY_M1_WINDOWS,
  type CrossStrategySnapshot,
} from './cross-strategy-snapshot';
import { downtrendSeries, rangeSeries, uptrendSeries } from './cross-strategy-fixtures.shared.spec';

const START = new Date('2026-11-20T10:00:00Z');

/** Decision time placed so every M1 bar is complete but not stale. */
function decisionTimeAfter(bars: number, extraMs = 30_000): Date {
  return new Date(START.getTime() + bars * 60_000 + extraMs);
}

/** M1 series whose last bar closes exactly `extraMs` before the decision. */
function m1Series(
  bars: number,
  decisionTime: Date,
  extraMs = 30_000,
  kind: 'up' | 'down' | 'range' = 'up',
) {
  const startTime = new Date(decisionTime.getTime() - extraMs - bars * 60_000);
  const build = kind === 'up' ? uptrendSeries : kind === 'down' ? downtrendSeries : rangeSeries;
  return build(bars, { startTime });
}

/** Context series (M5/M15/H1/H4) ending exactly at the decision time. */
function contextSeries(decisionTime: Date, kind: 'up' | 'down' | 'range' = 'up') {
  const build = kind === 'up' ? uptrendSeries : kind === 'down' ? downtrendSeries : rangeSeries;
  const at = (bars: number, minutes: number) =>
    build(bars, {
      startTime: new Date(decisionTime.getTime() - bars * minutes * 60_000),
      barMinutes: minutes,
    });
  return {
    m5: at(96, 5),
    m15: at(40, 15),
    h1: at(30, 60),
    h4: at(24, 240),
  };
}

function buildInput(overrides: Partial<Parameters<typeof buildCrossStrategySnapshot>[0]> = {}) {
  const decisionTime = decisionTimeAfter(480);
  return {
    instrument: 'EURUSD',
    decisionTime,
    m1: m1Series(480, decisionTime),
    ...contextSeries(decisionTime),
    provenance: 'BROKER_NATIVE' as const,
    ...overrides,
  };
}

describe('buildCrossStrategySnapshot', () => {
  it('excludes candles that close after the decision time (no unfinished-candle leakage)', () => {
    const builtAt = decisionTimeAfter(480);
    const decisionTime = decisionTimeAfter(400);
    const input = buildInput({
      decisionTime,
      m1: m1Series(480, builtAt),
      ...contextSeries(builtAt),
    });
    const snapshot = buildCrossStrategySnapshot(input);
    expect(snapshot.m1.available).toBe(400);
    for (const candle of snapshot.m1.candles) {
      const openMs = new Date(candle.timestamp).getTime();
      expect(openMs + 60_000).toBeLessThanOrEqual(decisionTime.getTime());
    }
  });

  it('marks the snapshot stale when the latest completed M1 bar is too old', () => {
    const builtAt = decisionTimeAfter(480);
    const decisionTime = new Date(builtAt.getTime() + 10 * 60_000);
    const snapshot = buildCrossStrategySnapshot(
      buildInput({
        decisionTime,
        m1: m1Series(480, builtAt),
        ...contextSeries(builtAt),
      }),
    );
    expect(snapshot.stalenessReasons).toContain('M1_STALE');
    expect(snapshot.complete).toBe(false);
  });

  it('records per-window availability and selects the largest usable window as primary', () => {
    const snapshot = buildCrossStrategySnapshot(buildInput());
    expect(snapshot.windows.map((w) => w.window)).toEqual([...CROSS_STRATEGY_M1_WINDOWS]);
    for (const window of snapshot.windows) {
      expect(window.available).toBe(
        window.bars >= { 60: 40, 120: 80, 240: 160, 480: 320 }[window.window],
      );
    }
    expect(snapshot.primaryWindow).toBe(480);
    expect(snapshot.complete).toBe(true);
  });

  it('degrades gracefully when only 60 bars exist (smaller windows still usable)', () => {
    const decisionTime = decisionTimeAfter(60);
    const snapshot = buildCrossStrategySnapshot(
      buildInput({ decisionTime, m1: m1Series(60, decisionTime), ...contextSeries(decisionTime) }),
    );
    expect(snapshot.windows.find((w) => w.window === 60)!.available).toBe(true);
    expect(snapshot.windows.find((w) => w.window === 480)!.available).toBe(false);
    expect(snapshot.primaryWindow).toBe(60);
  });

  it('is deeply frozen: consumers cannot mutate the shared snapshot', () => {
    const snapshot = buildCrossStrategySnapshot(buildInput());
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(() => {
      (snapshot as { instrument?: string }).instrument = 'GBPUSD';
    }).toThrow();
    expect(() => {
      (snapshot.m1.candles as unknown[]).push({});
    }).toThrow();
  });

  it('produces a stable fingerprint for identical inputs and a different one for changed inputs', () => {
    const a = buildCrossStrategySnapshot(buildInput());
    const b = buildCrossStrategySnapshot(buildInput());
    expect(a.fingerprint).toBe(b.fingerprint);
    const c = buildCrossStrategySnapshot(buildInput({ decisionTime: decisionTimeAfter(479) }));
    expect(c.fingerprint).not.toBe(a.fingerprint);
  });

  it('binds the COMPLETE market state: a changed OHLC value on ANY timeframe changes the fingerprint (finding 5)', () => {
    const base = buildInput();
    const a = buildCrossStrategySnapshot(base);
    // Same shape, same count, same timestamps — only ONE deep M1 close differs.
    const m1Mutated = base.m1.map((candle, index) =>
      index === 200 ? { ...candle, close: (Number(candle.close) + 0.0005).toFixed(6) } : candle,
    );
    const b = buildCrossStrategySnapshot(buildInput({ m1: m1Mutated }));
    expect(b.m1.available).toBe(a.m1.available);
    expect(b.fingerprint).not.toBe(a.fingerprint);

    // Same for a deep H4 candle: identical last closes, different deep history.
    const h4Mutated = base.h4.map((candle, index) =>
      index === 3 ? { ...candle, low: (Number(candle.low) + 0.001).toFixed(6) } : candle,
    );
    const c = buildCrossStrategySnapshot(buildInput({ h4: h4Mutated }));
    expect(c.fingerprint).not.toBe(a.fingerprint);

    // Spread evidence and provenance are bound too.
    const d = buildCrossStrategySnapshot(
      buildInput({ spreadEvidence: { spreadPrice: 0.00008, sampleCount: 12 } }),
    );
    expect(d.fingerprint).not.toBe(a.fingerprint);
    const e = buildCrossStrategySnapshot(buildInput({ provenance: 'SYNTHETIC' }));
    expect(e.fingerprint).not.toBe(a.fingerprint);
  });

  it('emits the SHA-256 digest format (css- + 64 hex chars)', () => {
    const snapshot = buildCrossStrategySnapshot(buildInput());
    expect(snapshot.fingerprint).toMatch(/^css-[0-9a-f]{64}$/);
  });

  it('is immutable: the fingerprint cannot be decoupled from the market state (finding 5)', () => {
    const snapshot: CrossStrategySnapshot = buildCrossStrategySnapshot(buildInput());
    expect(Object.isFrozen(snapshot.m1.candles)).toBe(true);
    expect(Object.isFrozen(snapshot.windows)).toBe(true);
    // Mutating through any escape hatch throws in strict mode (deep freeze).
    expect(() => {
      (snapshot.m1.candles[0] as { close: string }).close = '9.9';
    }).toThrow();
  });

  it('computes the production-identical feature view when context is sufficient', () => {
    const snapshot = buildCrossStrategySnapshot(buildInput());
    expect(snapshot.features).not.toBeNull();
    expect(snapshot.features!.instrument).toBe('EURUSD');
  });

  it('carries provenance through so replay evidence cannot masquerade as broker data', () => {
    const snapshot = buildCrossStrategySnapshot(buildInput({ provenance: 'VERIFIED_THIRD_PARTY' }));
    expect(snapshot.provenance).toBe('VERIFIED_THIRD_PARTY');
  });

  it('records data completeness for adaptive lookback decisions', () => {
    const decisionTime = decisionTimeAfter(200);
    const snapshot = buildCrossStrategySnapshot(
      buildInput({ decisionTime, m1: m1Series(200, decisionTime), ...contextSeries(decisionTime) }),
    );
    const w120 = snapshot.windows.find((w) => w.window === 120)!;
    const w240 = snapshot.windows.find((w) => w.window === 240)!;
    const w480 = snapshot.windows.find((w) => w.window === 480)!;
    expect(w120.available).toBe(true);
    // Bars inside a window are capped by the window size.
    expect(w120.bars).toBe(120);
    // 200 completed bars still satisfy the 240-window minimum (160).
    expect(w240.available).toBe(true);
    expect(w240.bars).toBe(200);
    expect(w480.available).toBe(false);
    expect(w480.bars).toBe(200);
    expect(snapshot.primaryWindow).toBe(240);
  });

  it('marks a window UNAVAILABLE when its bars are not contiguous (gap inside the window, finding 5)', () => {
    const decisionTime = decisionTimeAfter(480);
    const contiguous = m1Series(480, decisionTime);
    // Remove one bar in the middle: a 1-minute gap inside the 480 window.
    const gapped = [...contiguous.slice(0, 200), ...contiguous.slice(201)];
    const snapshot = buildCrossStrategySnapshot(
      buildInput({ decisionTime, m1: gapped, ...contextSeries(decisionTime) }),
    );
    expect(snapshot.m1.available).toBe(479);
    const w480 = snapshot.windows.find((w) => w.window === 480)!;
    expect(w480.bars).toBe(479);
    expect(w480.contiguous).toBe(false);
    expect(w480.available).toBe(false);
    // A gap outside a smaller window leaves that window contiguous and usable.
    const w60 = snapshot.windows.find((w) => w.window === 60)!;
    expect(w60.contiguous).toBe(true);
    expect(w60.available).toBe(true);
    // The snapshot must never silently interpolate the missing bar.
    expect(snapshot.m1.candles).toHaveLength(479);
  });

  it('validates freshness across ALL timeframes: a stale H1/H4 context marks the snapshot incomplete (finding 5)', () => {
    const decisionTime = decisionTimeAfter(480);
    // H1 context that stopped updating 4 hours ago (> 2h H1 staleness).
    const staleH1 = contextSeries(new Date(decisionTime.getTime() - 4 * 60 * 60_000)).h1;
    const snapshot = buildCrossStrategySnapshot(buildInput({ decisionTime, h1: staleH1 }));
    expect(snapshot.stalenessReasons).toContain('H1_STALE');
    expect(snapshot.complete).toBe(false);

    const staleH4 = contextSeries(new Date(decisionTime.getTime() - 12 * 60 * 60_000)).h4;
    const snapshotH4 = buildCrossStrategySnapshot(buildInput({ decisionTime, h4: staleH4 }));
    expect(snapshotH4.stalenessReasons).toContain('H4_STALE');
    expect(snapshotH4.complete).toBe(false);
  });

  it('records honest history provenance when the deep fetch is degraded (finding 5)', () => {
    const decisionTime = decisionTimeAfter(480);
    const snapshot = buildCrossStrategySnapshot(
      buildInput({
        decisionTime,
        m1: m1Series(480, decisionTime),
        ...contextSeries(decisionTime),
        historyProvenance: {
          deepHistoryRequested: 480,
          deepHistoryAvailable: 60,
          deepHistoryUsed: false,
          deepHistoryLoadMs: 12,
          tacticalM1Bars: 60,
        },
      }),
    );
    expect(snapshot.historyProvenance).toEqual({
      deepHistoryRequested: 480,
      deepHistoryAvailable: 60,
      deepHistoryUsed: false,
      deepHistoryLoadMs: 12,
      tacticalM1Bars: 60,
    });
    // The fingerprint binds the history provenance: an identical series with
    // different provenance is a DIFFERENT market-state record.
    const without = buildCrossStrategySnapshot(buildInput());
    expect(snapshot.fingerprint).not.toBe(without.fingerprint);
  });
});

describe('snapshot context switching across regimes', () => {
  it('adapts structural classification between uptrend, downtrend and range regimes', () => {
    const decisionTime = decisionTimeAfter(480);
    const up = buildCrossStrategySnapshot(
      buildInput({
        decisionTime,
        m1: m1Series(480, decisionTime, 30_000, 'up'),
        ...contextSeries(decisionTime, 'up'),
      }),
    );
    const down = buildCrossStrategySnapshot(
      buildInput({
        decisionTime,
        m1: m1Series(480, decisionTime, 30_000, 'down'),
        ...contextSeries(decisionTime, 'down'),
      }),
    );
    const range = buildCrossStrategySnapshot(
      buildInput({
        decisionTime,
        m1: m1Series(480, decisionTime, 30_000, 'range'),
        ...contextSeries(decisionTime, 'range'),
      }),
    );
    const upAnalysis = up.windows.find((w) => w.window === 480)!.analysis!;
    const downAnalysis = down.windows.find((w) => w.window === 480)!.analysis!;
    expect(upAnalysis.trendState).toBe('UPTREND');
    expect(downAnalysis.trendState).toBe('DOWNTREND');
    const rangeStates = range.windows.filter((w) => w.analysis).map((w) => w.analysis!.trendState);
    expect(rangeStates.length).toBeGreaterThan(0);
    for (const state of rangeStates) {
      expect(['RANGE', 'UNDEFINED']).toContain(state);
    }
  });
});
