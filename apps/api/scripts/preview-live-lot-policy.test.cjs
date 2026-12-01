'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { preview } = require('./preview-live-lot-policy.cjs');

// Synthetic fixture, not a customer account or broker quote.
const base = {
  equityUsd: '50', freeMarginUsd: '50', notionalPerLotUsd: '100000',
  grossStopRiskPerLotUsd: '37.5', estimatedMarginPerLotUsd: '200',
  requestedLots: '0.03', brokerMinimumLots: '0.01',
  brokerMaximumLots: '100', brokerLotStep: '0.01',
  profileMaximumLots: '4', policyMaximumLots: '1',
  riskPercent: '2', leverageCeiling: '30', brokerLeverage: '500',
  preferredLots: '0.10', feeReservePerLotUsd: '8', slippageReserveUsd: '0.20',
  stopBufferMultiple: '1.20', marginReservePercent: '20',
};
test('old pilot reproduces micro volume with independent risk and leverage constraints', () => {
  const r = preview(base);
  assert.equal(r.maximumLotsEstimate, '0.01');
  assert.deepEqual(r.bindingConstraints, ['COST_INCLUSIVE_RISK', 'EFFECTIVE_LEVERAGE']);
  assert.equal(r.projectedCostInclusiveRiskUsd, '0.73');
  assert.equal(r.riskBudgetUsd, '1');
  assert.equal(r.preferredTargetReached, false);
  assert.equal(r.analysisOnly, true);
  assert.equal(r.brokerMarginVerified, false);
});
test('risk-only change cannot solve the unchanged leverage limit', () => {
  const r = preview({...base, riskPercent: '10'});
  assert.equal(r.maximumLotsEstimate, '0.01');
  assert.deepEqual(r.bindingConstraints, ['EFFECTIVE_LEVERAGE']);
});
test('changing illustrative risk and leverage does not override the model request', () => {
  const r = preview({...base, riskPercent: '10', leverageCeiling: '500'});
  assert.equal(r.maximumLotsEstimate, '0.03');
  assert.deepEqual(r.bindingConstraints, ['MODEL_REQUEST']);
});
test('increased hypothetical model request does not bypass the stop and fee budget', () => {
  const r = preview({...base, riskPercent: '10', leverageCeiling: '500', requestedLots: '0.20'});
  assert.equal(r.maximumLotsEstimate, '0.09');
  assert.deepEqual(r.bindingConstraints, ['COST_INCLUSIVE_RISK']);
});
test('preferred volume can be affordable with different equity under explicit hypothetical assumptions', () => {
  const r = preview({...base, equityUsd: '60', freeMarginUsd: '60', riskPercent: '10', leverageCeiling: '500', requestedLots: '0.20'});
  assert.equal(r.maximumLotsEstimate, '0.10');
  assert.equal(r.preferredTargetReached, true);
});
test('margin capacity can independently block even a broker-minimum lot', () => {
  const r = preview({...base, freeMarginUsd: '1'});
  assert.equal(r.maximumLotsEstimate, '0');
  assert.equal(r.belowBrokerMinimum, true);
  assert.deepEqual(r.bindingConstraints, ['ESTIMATED_MARGIN']);
});
test('strict leverage equality is excluded', () => {
  const r = preview({...base, equityUsd: '100', freeMarginUsd: '100', leverageCeiling: '10'});
  assert.equal(r.maximumLotsEstimate, '0');
  assert.equal(r.constraints.EFFECTIVE_LEVERAGE, '0');
});
test('cannot exceed broker leverage or lot range', () => {
  const r = preview({...base, equityUsd: '1000', freeMarginUsd: '1000', riskPercent: '10', leverageCeiling: '500', brokerLeverage: '30', requestedLots: '1', brokerMaximumLots: '0.2'});
  assert.equal(r.maximumLotsEstimate, '0.2');
  assert.equal(r.constraints.EFFECTIVE_LEVERAGE, '0.29');
  assert.deepEqual(r.bindingConstraints, ['BROKER_VOLUME_MAXIMUM']);
});
test('invalid numeric input fails closed', () => {
  for (const change of [{riskPercent: 'NaN'}, {riskPercent: '101'}, {brokerLotStep: '0'}, {marginReservePercent: '100'}, {equityUsd: '0'}, {stopBufferMultiple: '0.99'}, {requestedLots: 0.2}]) {
    assert.throws(() => preview({...base, ...change}));
  }
});
