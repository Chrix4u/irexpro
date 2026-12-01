/**
 * Shared deterministic candle fixtures for the cross-strategy spec suite
 * (repo precedent: multimodel-authority.shared.spec.ts). Every builder is
 * pure and produces strictly valid OHLC rows on a one-minute grid.
 */
import type { StructureCandleInput } from './market-structure';

const MINUTE_MS = 60_000;

export function candleFromOHLC(
  open: number,
  high: number,
  low: number,
  close: number,
  timestamp: Date,
): StructureCandleInput {
  return {
    timestamp,
    open: open.toFixed(5),
    high: high.toFixed(5),
    low: low.toFixed(5),
    close: close.toFixed(5),
  };
}

/** Build a completed-candle series from an explicit close path with wicks.
 *  `barMinutes` controls the timeframe spacing (default: M1). */
export function seriesFromCloses(
  closes: readonly number[],
  options: { startTime?: Date; wick?: number; barMinutes?: number } = {},
): StructureCandleInput[] {
  const start = options.startTime ?? new Date('2026-11-20T10:00:00Z');
  const wick = options.wick ?? 0.00008;
  const stepMs = (options.barMinutes ?? 1) * MINUTE_MS;
  const out: StructureCandleInput[] = [];
  for (let index = 0; index < closes.length; index += 1) {
    const open = index === 0 ? closes[0]! - wick : closes[index - 1]!;
    const close = closes[index]!;
    const high = Math.max(open, close) + wick;
    const low = Math.min(open, close) - wick;
    out.push(candleFromOHLC(open, high, low, close, new Date(start.getTime() + index * stepMs)));
  }
  return out;
}

/** Steady sawtooth uptrend: 5 rising bars then a 2-bar pullback (HH + HL). */
export function uptrendSeries(
  bars: number,
  options: { startTime?: Date; step?: number; barMinutes?: number } = {},
): StructureCandleInput[] {
  const s = options.step ?? 0.00012;
  const cycle = [s, s, s, s, s, -1.7 * s, -1.1 * s]; // net +1.2s per 7 bars
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    closes.push((closes[index - 1] ?? 1.1) + cycle[index % cycle.length]!);
  }
  return seriesFromCloses(closes, {
    startTime: options.startTime,
    barMinutes: options.barMinutes,
  });
}

/** Steady sawtooth downtrend: 5 falling bars then a 2-bar rally (LH + LL). */
export function downtrendSeries(
  bars: number,
  options: { startTime?: Date; step?: number; barMinutes?: number } = {},
): StructureCandleInput[] {
  const s = options.step ?? 0.00012;
  const cycle = [-s, -s, -s, -s, -s, 1.7 * s, 1.1 * s]; // net -1.2s per 7 bars
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    closes.push((closes[index - 1] ?? 1.1) + cycle[index % cycle.length]!);
  }
  return seriesFromCloses(closes, {
    startTime: options.startTime,
    barMinutes: options.barMinutes,
  });
}

/** Flat range series. */
export function rangeSeries(
  bars: number,
  options: { startTime?: Date; amplitude?: number; barMinutes?: number } = {},
): StructureCandleInput[] {
  const amplitude = options.amplitude ?? 0.00006;
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    closes.push(1.1 + amplitude * Math.sin((index / 5) * Math.PI));
  }
  return seriesFromCloses(closes, {
    startTime: options.startTime,
    wick: 0.00003,
    barMinutes: options.barMinutes,
  });
}

/**
 * Downtrend that reverses: last candles break the most recent lower-high and
 * displace upward (bullish CHoCH), with a failed downside breakout at the
 * final bar (wick below the prior low, close back inside) as corroboration.
 */
export function bullishReversalSeries(
  bars = 60,
  options: { startTime?: Date; barMinutes?: number } = {},
): StructureCandleInput[] {
  const base = downtrendSeries(bars - 4, { startTime: options.startTime, step: 0.00015, barMinutes: options.barMinutes });
  const closes = base.map((row) => Number(row.close));
  const lastClose = closes[closes.length - 1]!;
  const start = options.startTime ?? new Date('2026-11-20T10:00:00Z');
  const minute = (offset: number) => new Date(start.getTime() + offset * MINUTE_MS);
  // Recovery candles: strong bullish displacement closing above the recent swing high.
  const recovery = [lastClose + 0.0002, lastClose + 0.00045, lastClose + 0.00075, lastClose + 0.0011];
  const rows = seriesFromCloses([...closes, ...recovery], {
    startTime: start,
    barMinutes: options.barMinutes,
  });
  // Final candle: sweep of the prior 20-bar low with a close back inside.
  const priorLow = Math.min(...rows.slice(-21, -1).map((row) => Number(row.low)));
  const finalOpen = recovery[recovery.length - 1]!;
  const finalClose = finalOpen + 0.00045;
  const stepMs = (options.barMinutes ?? 1) * MINUTE_MS;
  rows[rows.length - 1] = candleFromOHLC(
    finalOpen,
    finalClose + 0.0001,
    priorLow - 0.00035, // decisive wick below the swept low
    finalClose,
    new Date(start.getTime() + (rows.length - 1) * stepMs),
  );
  return rows;
}

describe('cross-strategy shared fixtures', () => {
  it('produce strictly valid, strictly increasing OHLC rows', () => {
    for (const rows of [
      uptrendSeries(80),
      downtrendSeries(80),
      rangeSeries(80),
      bullishReversalSeries(60),
    ]) {
      let previous = Number.NEGATIVE_INFINITY;
      for (const row of rows) {
        const t = new Date(row.timestamp).getTime();
        expect(t).toBeGreaterThan(previous);
        previous = t;
        const open = Number(row.open);
        const high = Number(row.high);
        const low = Number(row.low);
        const close = Number(row.close);
        expect(high).toBeGreaterThanOrEqual(Math.max(open, close));
        expect(low).toBeLessThanOrEqual(Math.min(open, close));
        expect(high).toBeGreaterThanOrEqual(low);
      }
    }
  });

  it('uptrend and downtrend fixtures actually trend in opposite directions', () => {
    const up = uptrendSeries(60).map((row) => Number(row.close));
    const down = downtrendSeries(60).map((row) => Number(row.close));
    expect(up[up.length - 1]!).toBeGreaterThan(up[0]!);
    expect(down[down.length - 1]!).toBeLessThan(down[0]!);
  });
});
