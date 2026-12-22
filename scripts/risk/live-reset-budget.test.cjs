const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerHooks } = require('node:module');
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith('/exact-decimal')) return nextResolve(specifier + '.ts', context);
    return nextResolve(specifier, context);
  },
});
const { checkLiveResetBudget } = require('../../apps/api/src/modules/execution/services/live-reset-budget.ts');

const example = {
  fullDayGrossLoss: '20', postResetGrossLoss: '1', projectedCostInclusiveRisk: '3',
  postResetLossLimit: '10', approvedFullDayGrossLossLimit: '30',
};
test('permits a projected commitment only when both reviewed budgets leave headroom', () => {
  assert.equal(checkLiveResetBudget(example), 'WITHIN_BOTH_LIMITS');
});
test('missing, zero, malformed, or negative evidence refuses', () => {
  for (const overrides of [
    { approvedFullDayGrossLossLimit: null },
    { approvedFullDayGrossLossLimit: '0' },
    { projectedCostInclusiveRisk: '0' },
    { postResetGrossLoss: '-1' },
    { postResetLossLimit: 'NaN' },
    { postResetGrossLoss: '20.0001' },
    { projectedCostInclusiveRisk: 1.2 },
  ]) assert.equal(checkLiveResetBudget({...example, ...overrides}), 'UNVERIFIABLE');
});
test('reset does not erase whole-day gross loss or allow reaching its ceiling', () => {
  assert.equal(checkLiveResetBudget({...example, fullDayGrossLoss:'27'}), 'FULL_DAY_STOP');
  assert.equal(checkLiveResetBudget({...example, fullDayGrossLoss:'31'}), 'FULL_DAY_STOP');
});
test('checks the post-reset budget independently', () => {
  assert.equal(checkLiveResetBudget({...example, postResetGrossLoss:'7'}), 'RESET_WINDOW_STOP');
});
test('sub-cent math never rounds a boundary into permission', () => {
  const facts = {...example, fullDayGrossLoss:'29.99999998', projectedCostInclusiveRisk:'0.00000001'};
  assert.equal(checkLiveResetBudget(facts), 'WITHIN_BOTH_LIMITS');
  assert.equal(checkLiveResetBudget({...facts, fullDayGrossLoss:'29.99999999'}), 'FULL_DAY_STOP');
});
