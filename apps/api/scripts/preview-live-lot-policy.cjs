'use strict';

// Offline scenario analysis ONLY. Never imports brokers, execution services,
// credentials, databases or order authority. Margin is a linear estimate,
// not a broker margin quote. Do not use results as executable quantities.
const S = 100000000n;
function decimal(value, field) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,8})?$/.test(value)) {
    throw new Error('Invalid unsigned decimal: ' + field);
  }
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * S + BigInt(fraction.padEnd(8, '0'));
}
function format(value) {
  const whole = value / S;
  const fraction = (value % S).toString().padStart(8, '0').replace(/0+$/, '');
  return whole.toString() + (fraction ? '.' + fraction : '');
}
function min(a, b) { return a < b ? a : b; }
function preview(input) {
  const fields = [
    'equityUsd', 'freeMarginUsd', 'notionalPerLotUsd', 'grossStopRiskPerLotUsd',
    'estimatedMarginPerLotUsd', 'requestedLots', 'brokerMinimumLots',
    'brokerMaximumLots', 'brokerLotStep', 'profileMaximumLots', 'policyMaximumLots',
    'riskPercent', 'leverageCeiling', 'brokerLeverage', 'preferredLots',
    'feeReservePerLotUsd', 'slippageReserveUsd', 'stopBufferMultiple',
    'marginReservePercent',
  ];
  const x = Object.fromEntries(fields.map(k => [k, decimal(input[k], k)]));
  const zeroAllowed = new Set(['freeMarginUsd', 'feeReservePerLotUsd', 'slippageReserveUsd', 'marginReservePercent']);
  for (const k of fields) {
    if (!zeroAllowed.has(k) && x[k] <= 0n) throw new Error('Nonpositive ' + k);
  }
  if (x.riskPercent > 100n * S || x.marginReservePercent >= 100n * S ||
      x.brokerMinimumLots > x.brokerMaximumLots ||
      x.brokerMinimumLots % x.brokerLotStep !== 0n || x.stopBufferMultiple < S) {
    throw new Error('Invalid scenario bounds');
  }
  // All values are fixed point; floor maximum quantities, ceil projected costs.
  const riskBudget = x.equityUsd * x.riskPercent / (100n * S);
  const availableRisk = riskBudget > x.slippageReserveUsd ? riskBudget - x.slippageReserveUsd : 0n;
  const bufferedRiskPerLot = (x.grossStopRiskPerLotUsd * x.stopBufferMultiple + S - 1n) / S;
  const totalVariableRiskPerLot = bufferedRiskPerLot + x.feeReservePerLotUsd;
  const marginCapacity = x.freeMarginUsd * (100n * S - x.marginReservePercent) / (100n * S);
  const effectiveLeverage = min(x.leverageCeiling, x.brokerLeverage);
  // Strict effective leverage < ceiling, matching the application's boundary.
  const leverageNumerator = x.equityUsd * effectiveLeverage;
  const raw = {
    MODEL_REQUEST: x.requestedLots,
    PROFILE_MAXIMUM: x.profileMaximumLots,
    PILOT_MAXIMUM: x.policyMaximumLots,
    BROKER_VOLUME_MAXIMUM: x.brokerMaximumLots,
    GROSS_STOP_RISK: riskBudget * S / x.grossStopRiskPerLotUsd,
    COST_INCLUSIVE_RISK: availableRisk * S / totalVariableRiskPerLot,
    EFFECTIVE_LEVERAGE: (leverageNumerator - 1n) / x.notionalPerLotUsd,
    ESTIMATED_MARGIN: marginCapacity * S / x.estimatedMarginPerLotUsd,
  };
  const grid = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v / x.brokerLotStep * x.brokerLotStep]));
  const gridMax = Object.values(grid).reduce(min);
  const maximum = gridMax >= x.brokerMinimumLots ? gridMax : 0n;
  const projectedRisk = maximum === 0n ? 0n : (maximum * totalVariableRiskPerLot + S - 1n) / S + x.slippageReserveUsd;
  const projectedMargin = (maximum * x.estimatedMarginPerLotUsd + S - 1n) / S;
  return {
    analysisOnly: true,
    brokerMarginVerified: false,
    maximumLotsEstimate: format(maximum),
    preferredLots: format(x.preferredLots),
    preferredTargetReached: maximum >= x.preferredLots,
    belowBrokerMinimum: maximum === 0n,
    bindingConstraints: Object.keys(grid).filter(k => grid[k] === gridMax),
    constraints: Object.fromEntries(Object.entries(grid).map(([k, v]) => [k, format(v)])),
    riskBudgetUsd: format(riskBudget),
    projectedCostInclusiveRiskUsd: format(projectedRisk),
    estimatedMarginUsd: format(projectedMargin),
  };
}
module.exports = { preview };
if (require.main === module) {
  try {
    const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
    console.log(JSON.stringify(preview(input), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
