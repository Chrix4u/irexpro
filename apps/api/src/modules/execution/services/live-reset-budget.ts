import { ExactDecimal } from '../../../common/utils/exact-decimal';

export interface LiveResetBudgetEvidence {
  readonly fullDayGrossLoss: string;
  readonly postResetGrossLoss: string;
  readonly projectedCostInclusiveRisk: string;
  readonly postResetLossLimit: string;
  readonly approvedFullDayGrossLossLimit: string | null;
}

export type LiveResetBudgetResult =
  | 'UNVERIFIABLE'
  | 'FULL_DAY_STOP'
  | 'RESET_WINDOW_STOP'
  | 'WITHIN_BOTH_LIMITS';

/**
 * Arithmetic only. Caller must first verify the account, reset receipt, risk
 * period, expiry, revocation, approved policy and fresh exposure inside the
 * account allocation transaction. A positive result grants no authority.
 */
export function checkLiveResetBudget(evidence: LiveResetBudgetEvidence): LiveResetBudgetResult {
  const parse = (value: unknown): ExactDecimal | null =>
    typeof value === 'string' && value.length <= 128 && /^\d+(\.\d+)?$/.test(value)
      ? ExactDecimal.tryParse(value)
      : null;
  const fullDay = parse(evidence.fullDayGrossLoss);
  const sinceReset = parse(evidence.postResetGrossLoss);
  const projected = parse(evidence.projectedCostInclusiveRisk);
  const resetCap = parse(evidence.postResetLossLimit);
  const dayCap = parse(evidence.approvedFullDayGrossLossLimit);
  if (
    !fullDay ||
    !sinceReset ||
    !projected ||
    !resetCap ||
    !dayCap ||
    !projected.gt(ExactDecimal.ZERO) ||
    !resetCap.gt(ExactDecimal.ZERO) ||
    !dayCap.gt(ExactDecimal.ZERO) ||
    sinceReset.gt(fullDay)
  ) {
    return 'UNVERIFIABLE';
  }
  if (fullDay.add(projected).gte(dayCap)) return 'FULL_DAY_STOP';
  if (sinceReset.add(projected).gte(resetCap)) return 'RESET_WINDOW_STOP';
  return 'WITHIN_BOTH_LIMITS';
}
