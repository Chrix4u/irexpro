import { evaluatePaperProfitLock } from '../../broker/adapters/paper-broker.adapter';
import { PEPPERSTONE_LIVE_PILOT_COST_RESERVE_PER_LOT_USD } from '../services/pepperstone-live-micro-risk';

/**
 * Separately authorized existing-position protection. This never grants entry,
 * changes a broker barrier, uses a DEMO trial, or promises a fill at a floor.
 * Reuse the existing route-specific policy; reserve the established conservative
 * LIVE per-lot cost estimate AGAINST the already-net broker P&L. Actual
 * commission, slippage and settlement may differ.
 */
export function evaluateLiveProfitProtection(input: {
  peak: number;
  current: number;
  initialRisk: number;
  lots: number;
  strategyRoute: string | null;
  isM1Strategy: boolean;
}): { armed: boolean; shouldClose: boolean; floor: number | null; costReserve: number | null } {
  const hold = { armed: false, shouldClose: false, floor: null, costReserve: null };
  if (
    !input.isM1Strategy ||
    ![input.peak, input.current, input.initialRisk, input.lots].every(Number.isFinite) ||
    input.initialRisk <= 0 ||
    input.lots <= 0 ||
    input.peak <= 0 ||
    input.current > input.peak ||
    !['TREND_CONTINUATION', 'EARLY_TRANSITION', 'CONFIRMED_REVERSAL'].includes(
      input.strategyRoute ?? '',
    )
  ) {
    return hold;
  }
  const route = input.strategyRoute as
    | 'TREND_CONTINUATION'
    | 'EARLY_TRANSITION'
    | 'CONFIRMED_REVERSAL';
  const verdict = evaluatePaperProfitLock({
    maxFavorablePnl: input.peak.toFixed(8),
    currentPnl: input.current.toFixed(8),
    initialRiskPnl: input.initialRisk.toFixed(8),
    isM1Strategy: input.isM1Strategy,
    strategyRoute: route,
  });
  const floor = Number(verdict.protectedFloorPnl);
  const costReserve = Number(PEPPERSTONE_LIVE_PILOT_COST_RESERVE_PER_LOT_USD) * input.lots;
  if (!verdict.armed || !Number.isFinite(floor) || floor <= costReserve) return hold;
  return { armed: true, shouldClose: verdict.shouldClose, floor, costReserve };
}

/** Strict native mark freshness at the point of use, not at the scan timestamp. */
export function isFreshLiveProtectionMark(
  mark: { markObservedAt?: Date | null; markSource?: string | null; markIsStale?: boolean },
  nowMs: number,
): boolean {
  const time = mark.markObservedAt instanceof Date ? mark.markObservedAt.getTime() : NaN;
  const age = nowMs - time;
  return (
    mark.markSource === 'PROVIDER' &&
    mark.markIsStale === false &&
    Number.isFinite(age) &&
    age >= 0 &&
    age <= 10_000
  );
}
