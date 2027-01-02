import { evaluateEseEntry, type EseCandle } from './ese-entry-policy';
import { evaluateEseExit, eseAdaptiveTargetDistance } from './ese-exit-policy';

function candle(
  openTimeMs: number,
  o: number,
  h: number,
  l: number,
  c: number,
  finalized = true,
): EseCandle {
  return { openTimeMs, open: o, high: h, low: l, close: c, finalized };
}

function uptrendHistory(n: number, start = 1.1, step = 0.0004): EseCandle[] {
  const out: EseCandle[] = [];
  for (let i = 0; i < n; i += 1) {
    const o = start + step * i;
    const c = o + step * 0.8;
    out.push(candle(i * 60_000, o, c + step * 0.4, o - step * 0.3, c));
  }
  return out;
}

describe('ESE entry policy (finalized-candle, confirmation-required)', () => {
  it('qualifies a confirmed uptrend continuation', () => {
    const history = uptrendHistory(14);
    const decision = evaluateEseEntry(history);
    expect(decision.outcome).toBe('QUALIFIED');
    if (decision.outcome === 'QUALIFIED') {
      expect(decision.direction).toBe('BUY');
      expect(decision.evidence.confirmed).toBe(true);
    }
  });

  it('refuses UNFINALIZED candles (finalized-candle discipline preserved)', () => {
    const history = uptrendHistory(14);
    history[history.length - 1] = { ...history[history.length - 1], finalized: false };
    const decision = evaluateEseEntry(history);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('UNFINALIZED_CANDLES');
  });

  it('refuses without confirmation close (independent entry confirmation)', () => {
    const history = uptrendHistory(14);
    // Last candle: a small down-candle closing BELOW the setup close but
    // ABOVE the setup midpoint — no reversal pattern, just no confirmation.
    const setup = history[history.length - 2];
    const setupMid = (setup.high + setup.low) / 2;
    const noConfirmClose = Math.max(setup.close - 0.00005, setupMid + 0.00005);
    history[history.length - 1] = candle(
      history[history.length - 1].openTimeMs,
      setup.close + 0.0002,
      setup.close + 0.0004,
      noConfirmClose - 0.0001,
      noConfirmClose,
    );
    const decision = evaluateEseEntry(history);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('NO_CONFIRMATION');
  });

  it('refuses a bearish reversal pattern (reversal detection)', () => {
    const history = uptrendHistory(13);
    const prev = history[history.length - 1];
    history.push(
      candle(
        prev.openTimeMs + 60_000,
        prev.close + 0.0002,
        prev.close + 0.0006,
        prev.close - 0.0012,
        prev.close - 0.0009,
      ),
    );
    const decision = evaluateEseEntry(history);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('REVERSAL_DETECTED');
  });

  it('refuses range-bound markets (no trend)', () => {
    const history: EseCandle[] = [];
    for (let i = 0; i < 14; i += 1) {
      const o = 1.1 + (i % 2 === 0 ? 0 : 0.0002);
      history.push(
        candle(i * 60_000, o, o + 0.0003, o - 0.0003, o + (i % 2 === 0 ? 0.0001 : -0.0001)),
      );
    }
    const decision = evaluateEseEntry(history);
    expect(decision.outcome).toBe('NO_TRADE');
    if (decision.outcome === 'NO_TRADE') expect(decision.reason).toBe('NO_TREND');
  });

  it('insufficient history refuses', () => {
    expect(evaluateEseEntry(uptrendHistory(5)).outcome).toBe('NO_TRADE');
  });
});

describe('ESE exit policy (adaptive target + dynamic protective exits)', () => {
  const base = {
    direction: 'BUY' as const,
    entryPrice: 1.1,
    currentStop: 1.0988,
    windowSeconds: 120,
    openedAtMs: 1_700_000_000_000,
    nowMs: 1_700_000_000_000 + 30_000,
    atr: 0.0008,
  };

  it('HARVEST when the adaptive price target is reached AND the cost-aware net criterion is met', () => {
    const target = eseAdaptiveTargetDistance(base.atr, 1.0); // ≥ 1×ATR
    const decision = evaluateEseExit({
      ...base,
      currentPrice: base.entryPrice + target + 0.0001,
      costAwareTargetReached: true,
    });
    expect(decision.action).toBe('HARVEST');
  });

  // ── final-review regression 2: cost-aware profit harvest ──────────────────

  it('price target reached WITHOUT the cost-aware net criterion (costs exceed gross profit) → NO profit harvest for BUY and SELL', () => {
    const target = eseAdaptiveTargetDistance(base.atr, 1.0);
    // BUY: price target reached, verified net negative (costs > gross).
    const buy = evaluateEseExit({
      ...base,
      direction: 'BUY',
      currentPrice: base.entryPrice + target + 0.0001,
      costAwareTargetReached: false,
    });
    expect(buy.action).not.toBe('HARVEST');
    expect(buy).toEqual(
      expect.objectContaining({ action: expect.stringMatching(/^(HOLD|TIGHTEN_STOP)$/) }),
    );
    // SELL: price target reached (price fell by the target), net negative.
    const sell = evaluateEseExit({
      ...base,
      direction: 'SELL',
      currentStop: base.entryPrice + 0.004,
      currentPrice: base.entryPrice - target - 0.0001,
      costAwareTargetReached: false,
    });
    expect(sell.action).not.toBe('HARVEST');
    // The HOLD rationale records the cost-aware refusal.
    for (const d of [buy, sell]) {
      if (d.action === 'HOLD') {
        expect(d.priceTargetReachedWithoutNet).toBe(true);
        expect(d.rationale).toContain('cost-aware net target NOT met');
      }
    }
  });

  it('positive net BELOW the configured target at the price target → NO profit harvest (HOLD / protective only)', () => {
    const target = eseAdaptiveTargetDistance(base.atr, 1.0);
    const decision = evaluateEseExit({
      ...base,
      currentPrice: base.entryPrice + target + 0.0001,
      costAwareTargetReached: false, // e.g. net +0.21 < target 0.50
    });
    expect(decision.action).not.toBe('HARVEST');
  });

  it('actual net target reached → HARVEST for both directions (cost-aware criterion satisfied)', () => {
    const target = eseAdaptiveTargetDistance(base.atr, 1.0);
    expect(
      evaluateEseExit({
        ...base,
        direction: 'BUY',
        currentPrice: base.entryPrice + target + 0.0001,
        costAwareTargetReached: true,
      }).action,
    ).toBe('HARVEST');
    expect(
      evaluateEseExit({
        ...base,
        direction: 'SELL',
        currentStop: base.entryPrice + 0.004,
        currentPrice: base.entryPrice - target - 0.0001,
        costAwareTargetReached: true,
      }).action,
    ).toBe('HARVEST');
  });

  it('no verified valuation (criterion absent) is fail-closed: no profit harvest even at the price target', () => {
    const target = eseAdaptiveTargetDistance(base.atr, 1.0);
    const decision = evaluateEseExit({ ...base, currentPrice: base.entryPrice + target + 0.0001 });
    expect(decision.action).not.toBe('HARVEST');
  });

  it('protective exits are INDEPENDENT of the cost-aware gate: a breached tightened stop still closes', () => {
    // 1.5×ATR favorable → trail stop tightened; the price target is NOT
    // reached (so no harvest question) and the tightened stop is respected.
    const tighten = evaluateEseExit({
      ...base,
      currentPrice: base.entryPrice + base.atr * 1.6,
      costAwareTargetReached: false,
    });
    expect(tighten.action).toBe('TIGHTEN_STOP');
  });

  it('TIGHTEN_STOP to breakeven after 1×ATR favorable (never widens)', () => {
    const decision = evaluateEseExit({ ...base, currentPrice: base.entryPrice + base.atr * 1.1 });
    expect(decision.action).toBe('TIGHTEN_STOP');
    if (decision.action === 'TIGHTEN_STOP') {
      expect(decision.newStop).toBe(base.entryPrice);
      expect(decision.newStop).toBeGreaterThan(base.currentStop); // BUY: tighten up only
    }
  });

  it('1-ATR trail after 1.5×ATR favorable (target widened by strong entry trend)', () => {
    const price = base.entryPrice + base.atr * 1.6;
    const decision = evaluateEseExit({
      ...base,
      currentPrice: price,
      currentStop: base.entryPrice,
      trendStrengthAtEntry: 3, // adaptive target = 2.2×ATR > 1.6×ATR favorable
    });
    expect(decision.action).toBe('TIGHTEN_STOP');
    if (decision.action === 'TIGHTEN_STOP') {
      expect(decision.newStop).toBeGreaterThan(base.entryPrice);
      expect(decision.newStop).toBeLessThan(price);
    }
  });

  it('no tighten when the computed stop would WIDEN the existing stop', () => {
    // Current stop already above the trail → HOLD on stop logic.
    const price = base.entryPrice + base.atr * 1.1;
    const decision = evaluateEseExit({
      ...base,
      currentPrice: price,
      currentStop: base.entryPrice + base.atr * 0.8,
    });
    expect(decision.action).toBe('HOLD');
  });

  it('window elapsed without target → HANDOFF_RECOVERY (no auto-close)', () => {
    const decision = evaluateEseExit({
      ...base,
      currentPrice: base.entryPrice + 0.0001,
      nowMs: base.openedAtMs + 121_000,
    });
    expect(decision.action).toBe('HANDOFF_RECOVERY');
  });

  it('SELL direction mirrors the geometry', () => {
    const sellBase = { ...base, direction: 'SELL' as const, currentStop: 1.1012 };
    const decision = evaluateEseExit({
      ...sellBase,
      currentPrice: sellBase.entryPrice - sellBase.atr * 1.1,
    });
    expect(decision.action).toBe('TIGHTEN_STOP');
    if (decision.action === 'TIGHTEN_STOP') {
      expect(decision.newStop).toBe(sellBase.entryPrice);
      expect(decision.newStop).toBeLessThan(sellBase.currentStop); // SELL: tighten down only
    }
  });
});
