import { LivePaperMarketDataService } from '../broker/services/live-paper-market-data.service';
import { evaluateEnsembleGovernance } from './ensemble-governance';
import { PlanBEnsembleScore } from './plan-b-multimodel-shadow';

const ensemble: PlanBEnsembleScore = {
  artifact: 'plan-b-multimodel-shadow-v4',
  mode: 'PROSPECTIVE_SHADOW_ONLY',
  modifiesExecution: false,
  regime: 'TREND_HEALTHY',
  regimeAllowed: true,
  strategyRoute: 'TREND_CONTINUATION',
  directionQuality: 0.8,
  expectedR: 0.32,
  tradeQuality: 0.7,
  exitQuality: 0.7,
  pairSideQuality: 0.5,
  pairSideRoute: 'GOVERNANCE',
  sessionQuality: 0.9,
  consensusPassed: 7,
  consensusRequired: 6,
  portfolioQuality: 0.9,
  portfolioRiskScore: 0.1,
  openPositionCount: 0,
  sameInstrumentCount: 0,
  sameInstrumentDirectionalLots: 0,
  metaProbability: 0.6,
  ensembleScore: 0.7,
  paperAdmitted: true,
  admitted: true,
  coreAdmissionPassed: true,
  reasons: ['ADMIT'],
};

const evaluatedAt = new Date('2026-10-07T12:00:00.000Z');
const base = {
  ensemble,
  evaluatedAt,
  executionSpreadEvidence: {
    source: 'BROKER_OBSERVED_P90' as const,
    spreadPrice: 0.0001,
    sampleCount: 40,
    percentile: 0.9,
    windowMinutes: 30,
    latestSampleAt: '2026-10-07T11:59:00.000Z',
  },
  instrument: 'EURUSD',
  direction: 'BUY' as const,
  entryPrice: 1.1,
  stopLoss: 1.098,
  takeProfit: 1.1033,
  confidence: 0.69,
  extensionAtr: 0.8,
  volatilityScore: 0.25,
  emaSeparation: 0.3,
  mtfStrength: 0.4,
  rsi14: 56,
};

describe('evaluateEnsembleGovernance', () => {
  it.each(['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'])(
    'budgets the executable PAPER quote spread for %s in both directions',
    (instrument) => {
      const live = new LivePaperMarketDataService();
      const mid = instrument === 'USDJPY' ? 158 : 1.1;
      live.updateClosedCandles(instrument, [
        {
          timestamp: new Date('2026-10-07T11:50:00Z'),
          open: String(mid),
          high: String(mid),
          low: String(mid),
          close: String(mid),
        },
        {
          timestamp: new Date('2026-10-07T11:55:00Z'),
          open: String(mid),
          high: String(mid),
          low: String(mid),
          close: String(mid),
        },
      ]);
      const quote = live.getQuote(instrument, Number.MAX_SAFE_INTEGER);
      const executableSpread = Number(quote.ask) - Number(quote.bid);
      const stopDistance = instrument === 'USDJPY' ? 0.051 : 0.00051;
      for (const direction of ['BUY', 'SELL'] as const) {
        const result = evaluateEnsembleGovernance({
          ...base,
          instrument,
          direction,
          entryPrice: mid,
          stopLoss: mid + (direction === 'SELL' ? 1 : -1) * stopDistance,
          takeProfit: mid + (direction === 'BUY' ? 1 : -1) * stopDistance * 2,
          executionSpreadEvidence: {
            ...base.executionSpreadEvidence,
            spreadPrice: executableSpread / 12,
          },
        });
        expect(result.estimatedExecutionCostR).toBeCloseTo(
          (1.25 * (executableSpread / 12)) / stopDistance,
          8,
        );
        const wider = evaluateEnsembleGovernance({
          ...base,
          instrument,
          entryPrice: mid,
          stopLoss: mid - stopDistance,
          executionSpreadEvidence: {
            ...base.executionSpreadEvidence,
            spreadPrice: executableSpread * 2,
          },
        });
        expect(wider.estimatedExecutionCostR).toBeCloseTo(
          (1.25 * executableSpread * 2) / stopDistance,
          8,
        );
      }
    },
  );

  it('does not replace fresh observed execution spread with a wider static PAPER assumption', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      instrument: 'USDCAD',
      direction: 'SELL',
      entryPrice: 1.42523,
      stopLoss: 1.42574,
      ensemble: { ...ensemble, expectedR: 0.12963357838064193 },
      executionSpreadEvidence: { ...base.executionSpreadEvidence, spreadPrice: 0.00001 },
      eventRisk: 'CLEAR',
    });
    expect(result.estimatedExecutionCostR).toBeCloseTo(0.024509803921568627, 8);
    expect(result.netExpectedR).toBeCloseTo(0.1051237744590733, 8);
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
  });

  it('records a wide-spread predicted net loss in shadow without creating a forecast veto', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      instrument: 'USDCAD',
      direction: 'SELL',
      entryPrice: 1.42523,
      stopLoss: 1.42574,
      ensemble: { ...ensemble, expectedR: 0.12963357838064193 },
      executionSpreadEvidence: { ...base.executionSpreadEvidence, spreadPrice: 0.00012 },
      eventRisk: 'CLEAR',
    });
    expect(result.estimatedExecutionCostR).toBeCloseTo(0.29411764705882354, 8);
    expect(result.netExpectedR).toBeLessThan(0);
    expect(result.paperNetExpectedRPassed).toBe(false);
    expect(result.predictedCostShadow).toMatchObject({
      mode: 'SHADOW_ONLY',
      paperWouldHaveBlocked: true,
      modifiesExecution: false,
    });
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
  });

  it('keeps shadow admission separate from PAPER promotion governance', () => {
    const result = evaluateEnsembleGovernance(base);
    expect(ensemble.admitted).toBe(true);
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperPromotionEligible).toBe(false);
    expect(result.sleeveState).toBe('COLLECTING');
    expect(result.eventRisk).toBe('UNVERIFIED');
    expect(result.blockers).toEqual(
      expect.arrayContaining(['SLEEVE_COLLECTING', 'EVENT_RISK_UNVERIFIED']),
    );
  });

  it('allows safe PAPER execution while sleeve evidence is still collecting', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
    });
    expect(result.sleeveState).toBe('COLLECTING');
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperExecutionBlockers).toEqual([]);
    expect(result.paperPromotionEligible).toBe(false);
    expect(result.blockers).toContain('SLEEVE_COLLECTING');
  });

  it('scores the same forecast floor for PAPER and promotion but applies no cost-only veto', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: { ...ensemble, expectedR: 0.1 },
      eventRisk: 'CLEAR',
    });
    expect(result.netExpectedR).toBeCloseTo(0.0375, 6);
    expect(result.paperNetExpectedRPassed).toBe(false);
    expect(result.netExpectedRPassed).toBe(false);
    expect(result.predictedCostShadow).toMatchObject({
      mode: 'SHADOW_ONLY',
      paperRequiredNetR: 0.08,
      promotionRequiredNetR: 0.08,
      paperWouldHaveBlocked: true,
      promotionWouldHaveBlocked: true,
      modifiesExecution: false,
    });
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperPromotionEligible).toBe(false); // sleeve evidence still COLLECTING
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
    expect(result.blockers).not.toContain('NET_EXPECTED_R');
  });

  it('keeps a strong extended/stressed setup shadow-only because it is not promotable', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'TREND_EXTENDED',
        regimeAllowed: false,
        expectedR: 0.33593365,
        paperAdmitted: true,
        admitted: false,
        reasons: ['REGIME_TREND_EXTENDED'],
      },
      instrument: 'AUDUSD',
      entryPrice: 0.69599,
      stopLoss: 0.69548,
      takeProfit: 0.69684,
      confidence: 0.74892924,
      extensionAtr: 1.4139681489950369,
      volatilityScore: 0.2671723076211882,
      emaSeparation: 0.755431308825067,
      mtfStrength: 1,
      rsi14: 66.02630845628374,
      eventRisk: 'CLEAR',
    });
    expect(result.driftState).toBe('STRESSED');
    expect(result.paperDriftPassed).toBe(false);
    expect(result.driftPassed).toBe(false);
    expect(result.netExpectedR).toBeGreaterThan(0.08);
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperExecutionBlockers).toEqual(
      expect.arrayContaining(['ENSEMBLE_NOT_PROMOTABLE_ADMISSION', 'DRIFT_STRESSED']),
    );
    expect(result.paperPromotionEligible).toBe(false);
    expect(result.blockers).toEqual(
      expect.arrayContaining(['ENSEMBLE_NOT_ADMITTED', 'DRIFT_STRESSED', 'SLEEVE_COLLECTING']),
    );
  });

  it('deducts conservative execution friction from expected R', () => {
    const result = evaluateEnsembleGovernance(base);
    expect(result.estimatedExecutionCostR).toBeCloseTo(0.0625, 6);
    expect(result.netExpectedR).toBeCloseTo(0.2575, 6);
    expect(result.paperNetExpectedRPassed).toBe(true);
    expect(result.netExpectedRPassed).toBe(true);
  });

  it('uses the conservative observed spread directly after provider execution alignment', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: { ...ensemble, expectedR: 0.12 },
      eventRisk: 'CLEAR',
      executionSpreadEvidence: {
        ...base.executionSpreadEvidence,
        spreadPrice: 0.00001,
      },
    });
    expect(result.executionCostSource).toBe('BROKER_OBSERVED_P90');
    expect(result.estimatedExecutionCostR).toBeCloseTo(0.00625, 6);
    expect(result.netExpectedR).toBeCloseTo(0.11375, 6);
    expect(result.paperNetExpectedRPassed).toBe(true);
    expect(result.paperExecutionEligible).toBe(true);
  });

  it('uses a dedicated fail-closed reversal envelope instead of the continuation drift envelope', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'REVERSAL_CONFIRMED',
        strategyRoute: 'CONFIRMED_REVERSAL',
        expectedR: 0.55,
      },
      instrument: 'USDCAD',
      direction: 'SELL',
      entryPrice: 1.426,
      stopLoss: 1.4245,
      takeProfit: 1.4285,
      confidence: 0.642,
      extensionAtr: 1.047,
      volatilityScore: 0.098,
      emaSeparation: 0.153,
      mtfStrength: 0,
      rsi14: 43.5,
      shortHorizonMomentumAtr: -0.789,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: {
        ...base.executionSpreadEvidence,
        spreadPrice: 0.00003,
      },
    });
    expect(result.driftState).toBe('NORMAL');
    expect(result.paperDriftPassed).toBe(true);
    expect(result.netExpectedR).toBeGreaterThan(0.08);
    expect(result.paperExecutionEligible).toBe(true);
  });

  it('uses the reversal drift envelope for paired-reversal PAPER research without weakening continuation drift', () => {
    const countertrend = {
      ...base,
      instrument: 'EURUSD',
      direction: 'SELL' as const,
      entryPrice: 1.1,
      stopLoss: 1.101,
      takeProfit: 1.0983,
      confidence: 0.66,
      extensionAtr: 0.5,
      volatilityScore: 0.2,
      emaSeparation: 0,
      mtfStrength: 0,
      rsi14: 44,
      shortHorizonMomentumAtr: -0.6,
      eventRisk: 'CLEAR' as const,
    };

    const continuation = evaluateEnsembleGovernance(countertrend);
    expect(continuation.driftState).toBe('OUT_OF_DISTRIBUTION');

    const pairedReversal = evaluateEnsembleGovernance({
      ...countertrend,
      driftRoute: 'PAIRED_REVERSAL_RESEARCH',
    } as any);
    expect(pairedReversal.driftState).toBe('NORMAL');
    expect(pairedReversal.paperDriftPassed).toBe(true);
  });

  it('fails a reversal closed when its short-horizon impulse is outside the reversal envelope', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'REVERSAL_CONFIRMED',
        strategyRoute: 'CONFIRMED_REVERSAL',
        expectedR: 0.55,
      },
      confidence: 0.66,
      extensionAtr: 0.8,
      volatilityScore: 0.2,
      emaSeparation: 0.12,
      mtfStrength: 0,
      rsi14: 44,
      shortHorizonMomentumAtr: 2.2,
      eventRisk: 'CLEAR',
    });
    expect(result.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperExecutionBlockers).toContain('DRIFT_OUT_OF_DISTRIBUTION');
  });

  it('allows a PAPER-only early transition with strong net edge and route-specific drift', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'TRANSITION_EARLY',
        strategyRoute: 'EARLY_TRANSITION',
        expectedR: 0.47546005,
        paperAdmitted: true,
        admitted: false,
        reasons: ['PAPER_ADMIT_EARLY_TRANSITION'],
      },
      instrument: 'USDCAD',
      direction: 'SELL',
      entryPrice: 1.4,
      stopLoss: 1.3985,
      takeProfit: 1.4025,
      confidence: 0.64115498,
      extensionAtr: 0.5036534883754534,
      volatilityScore: 0.08680744442421073,
      emaSeparation: 0.18806938253200653,
      mtfStrength: 0.0825608930811788,
      rsi14: 44.88867106850082,
      shortHorizonMomentumAtr: -0.8240406424358264,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: { ...base.executionSpreadEvidence, spreadPrice: 0.00003 },
    });
    expect(result.driftState).toBe('NORMAL');
    expect(result.netExpectedR).toBeGreaterThanOrEqual(0.2);
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperExecutionBlockers).toEqual([]);
    expect(result.paperPromotionEligible).toBe(false);
    expect(result.blockers).toContain('ENSEMBLE_NOT_ADMITTED');
  });

  it('records the stronger early-transition predicted-cost requirement in shadow', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'TRANSITION_EARLY',
        strategyRoute: 'EARLY_TRANSITION',
        expectedR: 0.22,
        paperAdmitted: true,
        admitted: false,
        reasons: ['PAPER_ADMIT_EARLY_TRANSITION'],
      },
      instrument: 'USDCAD',
      entryPrice: 1.4,
      stopLoss: 1.3985,
      takeProfit: 1.4025,
      confidence: 0.65,
      extensionAtr: 0.5,
      volatilityScore: 0.1,
      emaSeparation: 0.18,
      mtfStrength: 0.08,
      rsi14: 44,
      shortHorizonMomentumAtr: 0.2,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: { ...base.executionSpreadEvidence, spreadPrice: 0.00003 },
    });
    expect(result.netExpectedR).toBeLessThan(0.2);
    expect(result.predictedCostShadow).toMatchObject({
      mode: 'SHADOW_ONLY',
      paperRequiredNetR: 0.2,
      paperWouldHaveBlocked: true,
    });
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
  });

  it('supports an explicit caller-scoped PAPER net-R floor without changing the early-transition default', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        regime: 'TRANSITION_EARLY',
        strategyRoute: 'EARLY_TRANSITION',
        expectedR: 0.24885575,
        paperAdmitted: true,
        admitted: false,
        reasons: ['PAPER_ADMIT_EARLY_TRANSITION'],
      },
      instrument: 'EURUSD',
      entryPrice: 1.1,
      stopLoss: 1.09945,
      takeProfit: 1.10088,
      confidence: 0.734505,
      extensionAtr: 0.4,
      volatilityScore: 0.28,
      emaSeparation: 0.2,
      mtfStrength: 0.11,
      rsi14: 58,
      shortHorizonMomentumAtr: 0.5,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: { ...base.executionSpreadEvidence, spreadPrice: 0.00004 },
      paperNetExpectedRFloorOverride: 0.08,
    });

    expect(result.netExpectedR).toBeGreaterThanOrEqual(0.08);
    expect(result.netExpectedR).toBeLessThan(0.2);
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
  });

  it('fails PAPER execution closed when broker spread evidence is unavailable', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: null,
    });
    expect(result.executionCostSource).toBe('STATIC_DIAGNOSTIC_FALLBACK');
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperExecutionBlockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
    expect(result.blockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
  });

  it('allows PAPER-only simulation cost fallback without granting promotion evidence', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: null,
      paperSimulationSpreadPrice: 0.0001,
    });

    expect(result.executionCostSource).toBe('PAPER_SIMULATION_SPREAD');
    expect(result.executionSpreadEvidenceValid).toBe(false);
    expect(result.paperSpreadFloorApplied).toBe(true);
    expect(result.paperFillSpreadPrice).toBe(0.0001);
    expect(result.paperNetExpectedRPassed).toBe(true);
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperExecutionBlockers).not.toContain('EXECUTION_SPREAD_UNAVAILABLE');
    expect(result.paperPromotionEligible).toBe(false);
    expect(result.blockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
  });

  it('fails PAPER execution closed when broker spread evidence is stale', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      executionSpreadEvidence: {
        ...base.executionSpreadEvidence,
        latestSampleAt: '2026-10-07T11:50:00.000Z',
      },
    });
    expect(result.executionCostSource).toBe('STATIC_DIAGNOSTIC_FALLBACK');
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperExecutionBlockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
  });

  it('keeps a tight-stop predicted cost veto shadow-only while preserving stop geometry evidence', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      stopLoss: 1.09965,
    });
    expect(result.paperNetExpectedRPassed).toBe(false);
    expect(result.netExpectedRPassed).toBe(false);
    expect(result.predictedCostShadow).toMatchObject({
      paperWouldHaveBlocked: true,
      promotionWouldHaveBlocked: true,
      modifiesExecution: false,
    });
    expect(result.paperExecutionBlockers).not.toContain('PAPER_NET_EXPECTED_R');
    expect(result.blockers).not.toContain('NET_EXPECTED_R');
  });

  it('continues to reject impossible stop-loss geometry and stale/unverified broker costs', () => {
    const invalidStop = evaluateEnsembleGovernance({
      ...base,
      stopLoss: base.entryPrice,
      eventRisk: 'CLEAR',
    });
    expect(invalidStop.predictedCostShadow?.mode).toBe('SHADOW_ONLY');
    expect(invalidStop.paperExecutionEligible).toBe(false);
    expect(invalidStop.paperExecutionBlockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
    expect(invalidStop.blockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');
  });

  it('fails closed when the current feature vector is outside the frozen envelope', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      confidence: 0.9,
    });
    expect(result.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(result.paperDriftPassed).toBe(false);
    expect(result.driftPassed).toBe(false);
    expect(result.paperExecutionEligible).toBe(false);
    expect(result.paperExecutionBlockers).toContain('DRIFT_OUT_OF_DISTRIBUTION');
    expect(result.blockers).toContain('DRIFT_OUT_OF_DISTRIBUTION');
  });

  it('permits PAPER promotion only with qualified sleeve evidence and clear event risk', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      sleeveEvidence: {
        closedTrades: 140,
        profitFactor: 1.28,
        sharpe: 1.3,
        maxDrawdown: 0.08,
        positiveWindowFraction: 0.7,
      },
    });
    expect(result.sleeveState).toBe('CORE');
    expect(result.paperExecutionEligible).toBe(true);
    expect(result.paperPromotionEligible).toBe(true);
    expect(result.blockers).toEqual([]);
  });

  it('places deteriorating qualified sleeves into probation or blocked state', () => {
    const probation = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      sleeveEvidence: {
        closedTrades: 120,
        profitFactor: 1.1,
        sharpe: 1.2,
        maxDrawdown: 0.08,
        positiveWindowFraction: 0.65,
      },
    });
    expect(probation.sleeveState).toBe('PROBATION');
    expect(probation.paperExecutionEligible).toBe(true);
    expect(probation.paperPromotionEligible).toBe(false);

    const blocked = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      sleeveEvidence: {
        closedTrades: 120,
        profitFactor: 0.9,
        sharpe: 0.5,
        maxDrawdown: 0.13,
        positiveWindowFraction: 0.4,
      },
    });
    expect(blocked.sleeveState).toBe('BLOCKED');
    expect(blocked.paperExecutionEligible).toBe(false);
    expect(blocked.paperExecutionBlockers).toContain('SLEEVE_BLOCKED');
    expect(blocked.paperPromotionEligible).toBe(false);
  });
});

describe('ensemble drift diagnostics', () => {
  it('names the exact continuation-envelope features that force OOD without changing the decision', () => {
    const result = evaluateEnsembleGovernance({
      ...base,
      ensemble: {
        ...ensemble,
        paperAdmitted: false,
        admitted: false,
        regime: 'TREND_WEAK',
        strategyRoute: 'TREND_CONTINUATION',
      },
      direction: 'SELL',
      confidence: 0.66,
      extensionAtr: 0.5,
      volatilityScore: 0.2,
      emaSeparation: 0,
      mtfStrength: 0,
      rsi14: 44,
      shortHorizonMomentumAtr: -0.6,
      eventRisk: 'CLEAR',
    });

    expect(result.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(result.driftDiagnostics).toEqual(
      expect.arrayContaining(['emaSeparation:HARD_LOW', 'mtfStrength:HARD_LOW']),
    );
  });

  it('returns no violations for a normal continuation vector', () => {
    const result = evaluateEnsembleGovernance({ ...base, eventRisk: 'CLEAR' });
    expect(result.driftState).toBe('NORMAL');
    expect(result.driftDiagnostics).toEqual([]);
  });
});

describe('V1 drift feature validity', () => {
  const early = {
    ...base,
    ensemble: {
      ...ensemble,
      regime: 'TRANSITION_EARLY' as const,
      strategyRoute: 'EARLY_TRANSITION' as const,
      admitted: false,
    },
    mtfStrength: 0.08,
    shortHorizonMomentumAtr: 0.8,
    eventRisk: 'CLEAR' as const,
  };
  const reversal = {
    ...base,
    ensemble: {
      ...ensemble,
      regime: 'REVERSAL_CONFIRMED' as const,
      strategyRoute: 'CONFIRMED_REVERSAL' as const,
    },
    shortHorizonMomentumAtr: 0.8,
    eventRisk: 'CLEAR' as const,
  };
  it.each([
    'confidence',
    'extensionAtr',
    'volatilityScore',
    'emaSeparation',
    'mtfStrength',
    'rsi14',
    'shortHorizonMomentumAtr',
  ] as const)('rejects non-finite %s consistently in route-specific drift checks', (feature) => {
    for (const input of [early, reversal]) {
      for (const value of [NaN, Infinity, -Infinity]) {
        const result = evaluateEnsembleGovernance({ ...input, [feature]: value });
        expect(result.driftState).toBe('OUT_OF_DISTRIBUTION');
        expect(result.driftQuality).toBe(0.1);
        expect(result.paperDriftPassed).toBe(false);
        expect(result.paperExecutionEligible).toBe(false);
        expect(result.paperExecutionBlockers).toContain('DRIFT_FEATURE_INVALID');
        expect(result.blockers).toContain('DRIFT_FEATURE_INVALID');
        expect(result.driftDiagnostics).toContain(
          (feature === 'shortHorizonMomentumAtr' ? 'directionalMomentumAtr' : feature) + ':INVALID',
        );
      }
    }
  });
  it('distinguishes missing momentum from observed zero on momentum-dependent routes', () => {
    for (const input of [early, reversal]) {
      const result = evaluateEnsembleGovernance({ ...input, shortHorizonMomentumAtr: undefined });
      expect(result.paperExecutionBlockers).toContain('DRIFT_FEATURE_INVALID');
      expect(result.driftDiagnostics).toContain('directionalMomentumAtr:INVALID');
    }
  });

  it.each([
    'confidence',
    'extensionAtr',
    'volatilityScore',
    'emaSeparation',
    'mtfStrength',
    'rsi14',
  ] as const)('keeps non-finite continuation feature %s explicitly invalid', (feature) => {
    const result = evaluateEnsembleGovernance({ ...base, eventRisk: 'CLEAR', [feature]: NaN });
    expect(result.driftState).toBe('OUT_OF_DISTRIBUTION');
    expect(result.paperExecutionBlockers).toContain('DRIFT_FEATURE_INVALID');
    expect(result.driftDiagnostics).toContain(feature + ':INVALID');
  });

  it('preserves valid route inputs and explicit zero momentum', () => {
    expect(evaluateEnsembleGovernance(early).driftState).toBe('NORMAL');
    expect(evaluateEnsembleGovernance({ ...early, shortHorizonMomentumAtr: 0 }).driftState).toBe(
      'NORMAL',
    );
    expect(evaluateEnsembleGovernance(reversal).driftState).toBe('NORMAL');
    expect(evaluateEnsembleGovernance({ ...base, eventRisk: 'CLEAR' }).driftState).toBe('NORMAL');
  });
});

describe('extended-continuation band governance (paper evidence, no promotion)', () => {
  // A paper-admitted (1.15, 1.4] band record: paperAdmitted=true, admitted=false
  // (deliberately not promotable), admissionSleeve=EXTENDED_CONTINUATION_BAND.
  const bandEnsemble: PlanBEnsembleScore = {
    ...ensemble,
    regime: 'TREND_EXTENDED',
    regimeAllowed: true,
    strategyRoute: 'TREND_CONTINUATION',
    paperAdmitted: true,
    admitted: false,
    admissionSleeve: 'EXTENDED_CONTINUATION_BAND',
    reasons: ['PAPER_ADMIT_EXTENDED_CONTINUATION_BAND'],
  };
  const bandInput = { ...base, ensemble: bandEnsemble, eventRisk: 'CLEAR' as const };

  it('allows PAPER execution for the band so the sleeve can collect realised evidence', () => {
    const decision = evaluateEnsembleGovernance(bandInput);
    expect(decision.paperExecutionEligible).toBe(true);
    expect(decision.paperExecutionBlockers).not.toContain('ENSEMBLE_NOT_PROMOTABLE_ADMISSION');
    expect(decision.paperExecutionBlockers).toEqual([]);
  });

  it('never marks the band promotion-eligible while admitted stays false', () => {
    const decision = evaluateEnsembleGovernance(bandInput);
    expect(decision.paperPromotionEligible).toBe(false);
    expect(decision.blockers).toContain('ENSEMBLE_NOT_ADMITTED');
  });

  it('keeps every other governance veto binding on the band', () => {
    // Drift veto (beyond the drift envelope hard high)
    const drifted = evaluateEnsembleGovernance({
      ...bandInput,
      ensemble: { ...bandEnsemble, expectedR: 0.32 },
      extensionAtr: 1.9,
    });
    expect(drifted.paperExecutionEligible).toBe(false);
    expect(drifted.paperExecutionBlockers).toContain('DRIFT_OUT_OF_DISTRIBUTION');

    // Event risk veto
    const event = evaluateEnsembleGovernance({ ...bandInput, eventRisk: 'HIGH_IMPACT_BLOCK' });
    expect(event.paperExecutionBlockers).toContain('EVENT_RISK_HIGH_IMPACT_BLOCK');

    // Spread evidence veto
    const noSpread = evaluateEnsembleGovernance({ ...bandInput, executionSpreadEvidence: null });
    expect(noSpread.paperExecutionBlockers).toContain('EXECUTION_SPREAD_UNAVAILABLE');

    // Empirically BLOCKED sleeve veto
    const blockedSleeve = evaluateEnsembleGovernance({
      ...bandInput,
      sleeveEvidence: {
        closedTrades: 250,
        profitFactor: 0.8,
        sharpe: 0.2,
        maxDrawdown: 0.3,
        positiveWindowFraction: 0.3,
      },
    });
    expect(blockedSleeve.paperExecutionBlockers).toContain('SLEEVE_BLOCKED');
    expect(blockedSleeve.paperExecutionEligible).toBe(false);
  });

  it('keeps the promotable blocker for legacy records that lack the sleeve marker', () => {
    const legacy = { ...bandInput, ensemble: { ...bandEnsemble, admissionSleeve: undefined } };
    const decision = evaluateEnsembleGovernance(legacy);
    expect(decision.paperExecutionBlockers).toContain('ENSEMBLE_NOT_PROMOTABLE_ADMISSION');
    expect(decision.paperExecutionEligible).toBe(false);
  });

  it('keeps the promotable blocker for non-band records that are not promotable', () => {
    const coreNotPromotable = evaluateEnsembleGovernance({
      ...base,
      eventRisk: 'CLEAR',
      ensemble: { ...ensemble, admitted: false, admissionSleeve: 'CORE' },
    });
    expect(coreNotPromotable.paperExecutionBlockers).toContain('ENSEMBLE_NOT_PROMOTABLE_ADMISSION');
  });
});
