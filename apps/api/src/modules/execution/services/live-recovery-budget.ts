import { ExactDecimal } from '../../../common/utils/exact-decimal';

/** Do not turn missing, invalid or rebased evidence into available capacity. */
export function isWithinLiveRecoveryBudget(
  lossText: string,
  baselineText: string,
  budgetText: string,
  projectedRiskText: string,
): boolean {
  const loss = ExactDecimal.tryParse(lossText);
  const baseline = ExactDecimal.tryParse(baselineText);
  const budget = ExactDecimal.tryParse(budgetText);
  const projected = ExactDecimal.tryParse(projectedRiskText);
  if (
    !loss ||
    !baseline ||
    !budget ||
    !projected ||
    baseline.lt(ExactDecimal.ZERO) ||
    loss.lt(baseline) ||
    !budget.isPositive() ||
    !projected.isPositive()
  )
    return false;
  return loss.sub(baseline).add(projected).lte(budget);
}
