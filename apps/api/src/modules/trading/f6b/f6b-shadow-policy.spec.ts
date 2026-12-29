import {
  evaluateF6b,
  F6B_MINUTE_MS,
  F6bAdmission,
  F6bBar,
  F6bSignal,
  f6bMarkProxy,
  f6bShadowMode,
  firstF6bBucket,
} from './f6b-shadow-policy';

const start = Date.parse('2026-12-01T09:00:00Z');
const admission: F6bAdmission = {
  openedAtMs: start,
  direction: 'BUY',
  entry: 100,
  originalStop: 80,
  originalTarget: 140,
  riskPnl: 20,
  lotSize: 1,
  instrument: 'EURUSD',
  currency: 'USD',
};
function bar(i: number, c: number, h = 112, l = 108): F6bBar {
  return { startMs: start + i * F6B_MINUTE_MS, open: c, high: h, low: l, close: c };
}
const warm = Array.from({ length: 14 }, (_, i) => bar(i, 110));
const breach = (i: number) => bar(i, 100, 105, 99);
const observed = (n: number) => start + n * F6B_MINUTE_MS;

describe('standalone forward F6B policy', () => {
  it('waits for 15 bars and three consecutive breaches; matched C15 acts on the first', () => {
    const bars = [...warm, breach(14), breach(15), breach(16)];
    expect(evaluateF6b(admission, bars, observed(14), 'F6B')).toEqual({ kind: 'WAIT' });
    expect(evaluateF6b(admission, bars, observed(16), 'F6B')).toEqual({ kind: 'WAIT' });
    expect(evaluateF6b(admission, bars, observed(17), 'F6B')).toMatchObject({
      kind: 'SIGNAL',
      reason: 'ATR_TRAIL_CONF_3',
      breachBars: 3,
      signalAtMs: observed(17),
    });
    expect(evaluateF6b(admission, bars, observed(17), 'C15_REF')).toMatchObject({
      reason: 'ATR_TRAIL_CONF_1',
      signalAtMs: observed(15),
    });
  });
  it('resets confirmation on a recovery close and does not count intrabar touches', () => {
    const bars = [
      ...warm,
      breach(14),
      breach(15),
      bar(16, 110),
      breach(17),
      breach(18),
      breach(19),
    ];
    expect(evaluateF6b(admission, bars, observed(19), 'F6B')).toEqual({ kind: 'WAIT' });
    expect(evaluateF6b(admission, bars, observed(20), 'F6B')).toMatchObject({
      reason: 'ATR_TRAIL_CONF_3',
      signalAtMs: observed(20),
    });
  });
  it('is symmetric for SELL and gives SL precedence over TP/confirmation', () => {
    const bars = [...warm, breach(14), breach(15), breach(16)];
    const sell = {
      ...admission,
      direction: 'SELL' as const,
      originalStop: 120,
      originalTarget: 60,
    };
    const inverse = bars.map((b) => ({
      ...b,
      open: 200 - b.open,
      close: 200 - b.close,
      high: 200 - b.low,
      low: 200 - b.high,
    }));
    expect(evaluateF6b(sell, inverse, observed(17), 'F6B')).toMatchObject({
      reason: 'ATR_TRAIL_CONF_3',
      signalAtMs: observed(17),
    });
    expect(evaluateF6b(admission, [bar(0, 100, 145, 75)], observed(1), 'F6B')).toMatchObject({
      reason: 'ORIGINAL_SL',
    });
    expect(evaluateF6b(admission, [bar(0, 110, 145, 99)], observed(1), 'F6B')).toMatchObject({
      reason: 'ORIGINAL_TP',
    });
  });
  it('rejects missing, duplicate, invalid bars, ignores future bars and the partial opening minute', () => {
    expect(evaluateF6b(admission, [...warm, breach(15)], observed(16), 'F6B')).toEqual({
      kind: 'DATA_GAP',
    });
    expect(evaluateF6b(admission, [warm[0], warm[0]], observed(1), 'F6B')).toEqual({
      kind: 'DATA_GAP',
    });
    expect(evaluateF6b(admission, [bar(0, 110, 109, 108)], observed(1), 'F6B')).toEqual({
      kind: 'DATA_GAP',
    });
    expect(firstF6bBucket(start + 1)).toBe(start + F6B_MINUTE_MS);
    expect(
      evaluateF6b(
        { ...admission, openedAtMs: start + 1 },
        [bar(0, 100, 145, 75), warm[1]],
        observed(2),
        'F6B',
      ),
    ).toEqual({ kind: 'WAIT' });
  });
  it('uses a contemporaneous broker mark, never the optimistic trail stop', () => {
    const signal = evaluateF6b(
      admission,
      [...warm, breach(14), breach(15), breach(16)],
      observed(17),
      'F6B',
    ) as F6bSignal;
    const mark = { observedAtMs: observed(17) + 3000, stale: false, price: 98, netPnl: -3 };
    expect(f6bMarkProxy(admission, signal, mark, observed(17) + 5000)).toMatchObject({
      price: 98,
      netR: -0.15,
      basis: 'BROKER_NET_UNREALISED_MARK_PROXY',
    });
    expect(
      f6bMarkProxy(admission, signal, { ...mark, stale: true }, observed(17) + 5000),
    ).toBeNull();
    expect(
      f6bMarkProxy(
        admission,
        signal,
        { ...mark, observedAtMs: observed(17) - 1 },
        observed(17) + 5000,
      ),
    ).toBeNull();
    expect(f6bMarkProxy(admission, signal, mark, observed(17) + 21000)).toBeNull();
  });
  it('caps the actual cohort and never enables execution', () => {
    const bars = Array.from({ length: 240 }, (_, i) => bar(i, 110));
    expect(evaluateF6b(admission, bars, observed(241), 'F6B')).toEqual({ kind: 'HORIZON_END' });
    expect(['LIVE', 'DEMO_ACTIVE', 'typo', 'DISABLED'].map(f6bShadowMode)).toEqual([
      'DISABLED',
      'DISABLED',
      'DISABLED',
      'DISABLED',
    ]);
    expect(f6bShadowMode(undefined)).toBe('SHADOW');
  });
});
