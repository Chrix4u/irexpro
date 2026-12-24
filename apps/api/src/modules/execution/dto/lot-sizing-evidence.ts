import { ExactDecimal } from '../../../common/utils/exact-decimal';

/** Historical sizing evidence, never a new-order approval or current margin quote. */
export interface LotSizingEvidence {
  observedAt: string | null;
  accountCurrency: string | null;
  requestedLots: string | null;
  schedulerInitialLots: string | null;
  schedulerFinalLots: string | null;
  allocatedLots: string | null;
  recordedTradeLots: string | null;
  preferredLots: string | null;
  riskPercent: string | null;
  equityAtSizing: string | null;
  freeMarginAtSizing: string | null;
  riskBudget: string | null;
  leverageCeiling: string | null;
  lotsByRiskBudget: string | null;
  lotsByLeverageCeiling: string | null;
  estimatedStopRisk: string | null;
  requiredMarginAtSizing: string | null;
  liveCostRiskBudget: string | null;
  liveCostRiskEstimate: string | null;
  liveCostStepDownFrom: string | null;
  bindingConstraints: string[];
  historicalOnly: true;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function decimal(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{1,18}(\.\d{1,18})?$/.test(value)) return null;
  return ExactDecimal.tryParse(value)?.toString() ?? null;
}
function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  const t = new Date(value);
  return Number.isFinite(t.getTime()) ? t.toISOString() : null;
}

export function toLotSizingEvidence(row: Record<string, unknown>): LotSizingEvidence {
  const s = record(row.sizing_inputs);
  const meta = record(row.intent_metadata);
  const schedulerDecimal = (value: unknown) =>
    decimal(typeof value === 'number' && Number.isFinite(value) ? String(value) : value);
  const live = record(s.liveMicroPilotEnvelope);
  const currency =
    typeof row.account_currency === 'string' &&
    /^[A-Z]{3}$/.test(row.account_currency) &&
    row.account_currency === s.accountCurrency
      ? row.account_currency
      : null;
  const usdLive = currency === 'USD' && live.artifact === 'pepperstone-usd-live-micro-pilot-v1';
  const before = decimal(s.lotsBeforeStepNormalization);
  const constraints: string[] = [];
  const candidates = [
    ['MODEL_REQUEST', decimal(s.effectiveRequestedLotUpperBound ?? s.requestedLotUpperBound)],
    ['STOP_RISK', decimal(s.lotsByRiskBudget)],
    ['EFFECTIVE_LEVERAGE', decimal(s.lotsByLeverageCeiling)],
    ['LIVE_LOT_CAP', usdLive ? decimal(live.maxLots) : null],
  ] as const;
  // Only report equality to a recorded pre-normalization volume, not inferred
  // causes for unknown historical policies or broker margin reductions.
  if (before !== null && s.allocationAwarePaper === false) {
    for (const [label, value] of candidates) {
      if (value !== null && ExactDecimal.parse(value).eq(ExactDecimal.parse(before))) {
        constraints.push(label);
      }
    }
  }
  if (decimal(s.brokerMarginStepDownFromLots) !== null) constraints.push('BROKER_MARGIN_STEP_DOWN');
  const liveStepDown = usdLive ? decimal(live.costRiskStepDownFromLots) : null;
  if (liveStepDown !== null) constraints.push('LIVE_COST_INCLUSIVE_STEP_DOWN');
  return {
    observedAt: timestamp(s.computedAt),
    accountCurrency: currency,
    requestedLots: decimal(s.requestedLotUpperBound),
    schedulerInitialLots: schedulerDecimal(meta.m1_scout_requested_volume_cap),
    schedulerFinalLots: schedulerDecimal(meta.m1_scout_execution_volume_cap),
    allocatedLots: decimal(row.allocated_lots),
    recordedTradeLots: decimal(row.trade_lots),
    preferredLots: decimal(s.preferredLotTarget),
    riskPercent: decimal(s.riskPercent),
    equityAtSizing: currency ? decimal(s.equity) : null,
    freeMarginAtSizing: currency ? decimal(s.freeMargin) : null,
    riskBudget: currency ? decimal(s.riskAmount) : null,
    leverageCeiling: decimal(s.maxLeverageAllowed),
    lotsByRiskBudget: decimal(s.lotsByRiskBudget),
    lotsByLeverageCeiling: decimal(s.lotsByLeverageCeiling),
    estimatedStopRisk: currency ? decimal(s.finalRiskAtStop) : null,
    requiredMarginAtSizing: currency ? decimal(s.requiredMargin) : null,
    liveCostRiskBudget: usdLive ? decimal(live.maximumRiskUsd) : null,
    liveCostRiskEstimate: usdLive ? decimal(live.projectedCostInclusiveRiskUsd) : null,
    liveCostStepDownFrom: liveStepDown,
    bindingConstraints: constraints,
    historicalOnly: true,
  };
}
