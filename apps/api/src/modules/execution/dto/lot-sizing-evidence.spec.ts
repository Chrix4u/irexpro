import { toLotSizingEvidence } from './lot-sizing-evidence';

const sample = {
  account_currency: 'USD',
  allocated_lots: '0.0100',
  trade_lots: '0.0100',
  sizing_inputs: {
    accountCurrency: 'USD',
    computedAt: '2026-01-01T00:00:00.000Z',
    equity: '50',
    freeMargin: '50',
    riskPercent: '2',
    riskAmount: '1',
    maxLeverageAllowed: '30',
    requestedLotUpperBound: '0.028',
    effectiveRequestedLotUpperBound: '0.028',
    preferredLotTarget: '0.10',
    lotsByRiskBudget: '0.026',
    lotsByLeverageCeiling: '0.01',
    lotsBeforeStepNormalization: '0.01',
    allocationAwarePaper: false,
    finalRiskAtStop: '0.38',
    requiredMargin: '2',
    privateMetadata: 'never expose',
    liveMicroPilotEnvelope: {
      artifact: 'pepperstone-usd-live-micro-pilot-v1',
      maximumRiskUsd: '1',
      projectedCostInclusiveRiskUsd: '0.74',
      costRiskStepDownFromLots: null,
      secret: 'never expose',
    },
  },
};
describe('historical lot sizing evidence', () => {
  it('returns exact requested, allocated and recorded quantities with a proven leverage bound', () => {
    expect(toLotSizingEvidence(sample)).toMatchObject({
      accountCurrency: 'USD',
      requestedLots: '0.028',
      allocatedLots: '0.01',
      recordedTradeLots: '0.01',
      preferredLots: '0.1',
      bindingConstraints: ['EFFECTIVE_LEVERAGE'],
      liveCostRiskBudget: '1',
      liveCostRiskEstimate: '0.74',
      historicalOnly: true,
    });
    expect(JSON.stringify(toLotSizingEvidence(sample))).not.toContain('never expose');
  });
  it('shows recorded LIVE cap and margin reduction independently', () => {
    const inputs = sample.sizing_inputs;
    expect(
      toLotSizingEvidence({
        ...sample,
        sizing_inputs: {
          ...inputs,
          lotsBeforeStepNormalization: '4',
          brokerMarginStepDownFromLots: '4',
          liveMicroPilotEnvelope: { ...inputs.liveMicroPilotEnvelope, maxLots: '4' },
        },
      }).bindingConstraints,
    ).toEqual(['LIVE_LOT_CAP', 'BROKER_MARGIN_STEP_DOWN']);
  });
  it('never labels a monetary value in the wrong currency', () => {
    expect(toLotSizingEvidence({ ...sample, account_currency: 'EUR' })).toMatchObject({
      accountCurrency: null,
      equityAtSizing: null,
      riskBudget: null,
      liveCostRiskBudget: null,
      liveCostRiskEstimate: null,
      requiredMarginAtSizing: null,
    });
  });
  it('reports a recorded cost step-down independently', () => {
    const s = sample.sizing_inputs;
    expect(
      toLotSizingEvidence({
        ...sample,
        sizing_inputs: {
          ...s,
          liveMicroPilotEnvelope: { ...s.liveMicroPilotEnvelope, costRiskStepDownFromLots: '0.02' },
        },
      }).bindingConstraints,
    ).toEqual(['EFFECTIVE_LEVERAGE', 'LIVE_COST_INCLUSIVE_STEP_DOWN']);
  });
  it('does not infer a binding constraint for allocation-aware paper evidence', () => {
    expect(
      toLotSizingEvidence({
        ...sample,
        sizing_inputs: { ...sample.sizing_inputs, allocationAwarePaper: true },
      }).bindingConstraints,
    ).toEqual([]);
  });
  it('handles legacy, malformed and missing evidence without inventing amounts', () => {
    expect(
      toLotSizingEvidence({ sizing_inputs: { equity: 'not numeric', computedAt: 'bad' } }),
    ).toMatchObject({
      equityAtSizing: null,
      observedAt: null,
      requestedLots: null,
      bindingConstraints: [],
    });
  });
});
