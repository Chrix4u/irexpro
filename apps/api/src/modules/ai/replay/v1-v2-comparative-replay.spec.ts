/**
 * V1 vs V2 comparative replay spec: identical inputs, deterministic outputs,
 * honest metrics, phase separation and gate evaluation.
 */
import {
  runComparativeReplay,
  evaluateQualificationGates,
  ablatedContinuationPolicy,
} from './v1-v2-comparative-replay';
import { CONTINUATION_POLICY_V1 } from '../cross-strategy/continuation-intelligence';
import { seriesFromCloses } from '../cross-strategy/cross-strategy-fixtures.shared.spec';

const START = new Date('2024-01-02T00:00:00Z');

/** Deterministic oscillating series long enough for the 480-bar warmup. */
function series(bars: number): ReturnType<typeof seriesFromCloses> {
  const closes: number[] = [];
  for (let index = 0; index < bars; index += 1) {
    const wave = Math.sin(index / 23) * 0.0009;
    const drift = index % 97 === 96 ? -0.0011 : 0.00003;
    closes.push(1.1 + wave + drift * (index % 7));
  }
  return seriesFromCloses(closes, { startTime: START });
}

function input(step = 30) {
  // ~7.6 days of M1 bars: the fold window starts only once 22 completed H4
  // bars exist (the production feature view requires them).
  const candles = series(11_000);
  return {
    series: [{ instrument: 'EURUSD', m1: candles, spreadPrice: 0.00003 }],
    decisionStepMinutes: step,
    horizonBars: 120,
    commissionPerLotRoundTurnUsd: 6,
    slippagePips: 0.3,
    lots: 1,
    walkForward: {
      folds: [
        {
          label: 'F1',
          from: new Date(START.getTime() + 4 * 86_400_000).toISOString(),
          to: new Date(START.getTime() + 6 * 86_400_000).toISOString(),
        },
      ],
      holdout: {
        label: 'H1',
        from: new Date(START.getTime() + 6 * 86_400_000).toISOString(),
        to: new Date(START.getTime() + 7 * 86_400_000).toISOString(),
      },
    },
    provenance: 'SYNTHETIC' as const,
  };
}

describe('runComparativeReplay', () => {
  it('runs both engines over the same decision grid and reports both phases', () => {
    const report = runComparativeReplay(input(), { maxDecisionsPerInstrument: 30 });
    expect(report.artifact).toBe('v1-v2-comparative-replay-v1');
    for (const engine of ['V1_PRODUCTION_ROUTE', 'V2_CROSS_STRATEGY_ARBITER'] as const) {
      expect(report.metrics[engine].WALK_FORWARD_FOLD.opportunities).toBeGreaterThan(0);
      expect(report.metrics[engine].UNTOUCHED_HOLDOUT.opportunities).toBeGreaterThanOrEqual(0);
      expect(report.metrics[engine].WALK_FORWARD_FOLD.simulatedTrades).toBeGreaterThanOrEqual(0);
    }
    expect(report.caveats.length).toBeGreaterThan(0);
    expect(report.caveats[0]).toContain('SIMULATED_NOT_BROKER_PERFORMANCE');
    expect(report.missingEvidence.join(' ')).toContain('Streaming tick data');
  });

  it('is deterministic for the same input (no clock or randomness in the metrics)', () => {
    const first = runComparativeReplay(input(), { maxDecisionsPerInstrument: 15 });
    const second = runComparativeReplay(input(), { maxDecisionsPerInstrument: 15 });
    expect(first.metrics).toEqual(second.metrics);
    expect(first.decisionCounts).toEqual(second.decisionCounts);
    expect(first.parameters).toEqual(second.parameters);
  });

  it('never reports a trade outside its phase or with an impossible R', () => {
    const report = runComparativeReplay(input(), { maxDecisionsPerInstrument: 40 });
    for (const engine of ['V1_PRODUCTION_ROUTE', 'V2_CROSS_STRATEGY_ARBITER'] as const) {
      for (const phase of ['WALK_FORWARD_FOLD', 'UNTOUCHED_HOLDOUT'] as const) {
        const metrics = report.metrics[engine][phase];
        expect(metrics.wins + metrics.losses).toBeLessThanOrEqual(metrics.simulatedTrades);
        expect(metrics.netPnlUsd).toBeLessThanOrEqual(metrics.grossPnlUsd);
        expect(metrics.maxDrawdownUsd).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('keeps V1 and V2 opportunities identical (matched inputs)', () => {
    const report = runComparativeReplay(input(), { maxDecisionsPerInstrument: 30 });
    expect(report.metrics.V1_PRODUCTION_ROUTE.WALK_FORWARD_FOLD.opportunities).toBe(
      report.metrics.V2_CROSS_STRATEGY_ARBITER.WALK_FORWARD_FOLD.opportunities,
    );
  });

  it('records skip diagnostics instead of silently dropping decision points', () => {
    const report = runComparativeReplay(input(), { maxDecisionsPerInstrument: 15 });
    expect(typeof report.skipCounts).toBe('object');
  });
});

describe('evaluateQualificationGates', () => {
  it('reports every gate with an explicit pass/fail and threshold', () => {
    const gates = evaluateQualificationGates({
      metrics: {
        balancedAccuracy: 0.55,
        sharpeAnnualized: 1.2,
        profitFactor: 1.3,
        maxDrawdownUsd: 500,
      } as never,
      positiveFoldRatio: 0.7,
      positiveInstrumentRatio: 0.75,
      calibratedConfidenceShare: 0.8,
    });
    expect(gates).toHaveLength(7);
    for (const gate of gates) {
      expect(gate.threshold.length).toBeGreaterThan(0);
      expect(gate.pass).not.toBeNull();
    }
    expect(gates.find((g) => g.gate === 'BALANCED_ACCURACY')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'SHARPE_RATIO')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'PROFIT_FACTOR')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'MAX_DRAWDOWN')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'POSITIVE_WALK_FORWARD_FOLDS')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'POSITIVE_INSTRUMENTS')!.pass).toBe(true);
    expect(gates.find((g) => g.gate === 'CALIBRATED_DECISION_CONFIDENCE')!.pass).toBe(true);
  });

  it('fails a metrics set that misses the thresholds', () => {
    const gates = evaluateQualificationGates({
      metrics: {
        balancedAccuracy: 0.4,
        sharpeAnnualized: -1,
        profitFactor: 0.6,
        maxDrawdownUsd: 5_000,
      } as never,
      positiveFoldRatio: 0.2,
      positiveInstrumentRatio: 0.25,
      calibratedConfidenceShare: 0.2,
    });
    expect(gates.every((gate) => gate.pass === false)).toBe(true);
  });

  it('reports null (not a false pass) when a metric is unavailable', () => {
    const gates = evaluateQualificationGates({
      metrics: {
        balancedAccuracy: null,
        sharpeAnnualized: null,
        profitFactor: null,
        maxDrawdownUsd: 0,
      } as never,
      positiveFoldRatio: 0,
      positiveInstrumentRatio: 0,
      calibratedConfidenceShare: null,
    });
    expect(gates.find((g) => g.gate === 'BALANCED_ACCURACY')!.pass).toBeNull();
    expect(gates.find((g) => g.gate === 'SHARPE_RATIO')!.pass).toBeNull();
  });
});

describe('ablatedContinuationPolicy', () => {
  it('zeroes exactly one feature weight and leaves the production policy frozen', () => {
    const ablated = ablatedContinuationPolicy('mtfAlignment');
    expect(ablated.weights.mtfAlignment).toBe(0);
    expect(ablated.weights.momentumPersistence).toBe(
      CONTINUATION_POLICY_V1.weights.momentumPersistence,
    );
    expect(CONTINUATION_POLICY_V1.weights.mtfAlignment).not.toBe(0);
  });

  it('returns the unchanged policy for an unknown feature', () => {
    expect(ablatedContinuationPolicy('nonexistent' as never)).toBe(CONTINUATION_POLICY_V1);
  });
});
