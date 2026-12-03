import { replayPairedDirection } from './paired-direction-replay';

const start = Date.UTC(2024, 0, 2);
const bar = (n: number, open: number, high: number, low: number, close: number) => ({
  timestamp: new Date(start + n * 60_000),
  open,
  high,
  low,
  close,
});
const base = {
  instrument: 'EURUSD',
  direction: 'BUY' as const,
  decisionIndex: 0,
  m1: [bar(0, 1.1, 1.1, 1.1, 1.1), bar(1, 1.1, 1.1, 1.1, 1.1)],
  stopDistance: 0.001,
  targetDistance: 0.002,
  spreadPrice: 0.0001,
  horizonBars: 1,
  commissionPerLotRoundTurnUsd: 6,
  slippagePips: 0.3,
  lots: 1,
};

describe('offline paired direction replay', () => {
  it('charges spread, slippage and commission only once on each flat round turn', () => {
    const result = replayPairedDirection(base)!;
    expect(result.original.direction).toBe('BUY');
    expect(result.reversed.direction).toBe('SELL');
    expect(result.original.netUsd).toBeCloseTo(-22, 8);
    expect(result.reversed.netUsd).toBeCloseTo(-22, 8);
    expect(result.original.netR).toBeCloseTo(-0.22, 8);
  });

  it('recomputes barriers for each direction rather than negating a loss', () => {
    const result = replayPairedDirection({
      ...base,
      m1: [base.m1[0]!, bar(1, 1.1, 1.1, 1.097, 1.098)],
    })!;
    expect(result.original.exitReason).toBe('STOP');
    expect(result.reversed.exitReason).toBe('TARGET');
    expect(result.original.netUsd).toBeCloseTo(-109, 8);
    expect(result.reversed.netUsd).toBeCloseTo(191, 8);
  });

  it('does not fabricate a matched result across a missing minute', () => {
    expect(
      replayPairedDirection({ ...base, m1: [base.m1[0]!, bar(2, 1.1, 1.1, 1.1, 1.1)] }),
    ).toBeNull();
  });

  it('uses the correct USDJPY conversion for one standard lot', () => {
    const result = replayPairedDirection({
      ...base,
      instrument: 'USDJPY',
      m1: [bar(0, 150, 150, 150, 150), bar(1, 150, 150, 150, 150)],
      stopDistance: 0.8,
      targetDistance: 1.6,
      spreadPrice: 0.012,
    })!;
    expect(result.original.netUsd).toBeCloseTo(-18, 8);
    expect(result.reversed.netUsd).toBeCloseTo(-18, 8);
  });
});
