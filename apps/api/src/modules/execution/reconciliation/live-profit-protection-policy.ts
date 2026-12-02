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

/**
 * Barrier-verification tolerances (broker points — cTrader prices carry a
 * fixed 1e-5 scale; symbol-digit rounding of absolute barriers moves a price
 * by at most half a point; wire-double formatting artifacts stay below one
 * point). Mirrors the DEMO net-profit-lock evaluator's tolerance so LIVE and
 * DEMO verify broker barriers on the same point scale.
 */
export function liveBarrierPointTolerance(price: number): number {
  return Math.max(1e-5, Math.abs(price) * 1e-7);
}

/**
 * Verify that the broker-native position barriers still are the barriers the
 * system placed — WITHOUT exact float equality against the locally stored
 * model values.
 *
 * Why exact equality is wrong for LIVE (V1 stabilization finding): a LIVE
 * cTrader MARKET entry converts the model's ABSOLUTE stop/target into broker
 * RELATIVE point distances measured from the dispatch-time quote, and the
 * broker anchors those distances at the ACTUAL fill price. Any entry
 * slippage therefore shifts BOTH native barriers by the same signed offset
 * (fill − quote), and symbol-digit rounding of absolute barriers shifts each
 * by at most half a point. Exact `native === model` equality silently
 * disarmed LIVE profit protection for every slipped entry — the exact
 * "unnecessary condition" investigated in the V1 stabilization directive.
 *
 * What is still refused (tamper-evidence preserved):
 *  - a missing native barrier (removed at the broker, or not yet installed);
 *  - a SINGLE-SIDED barrier shift (the two offsets diverge — someone moved
 *    the stop but not the target, or vice versa);
 *  - a symmetric shift larger than the entry-deviation bound the
 *    market-safety gate itself enforces at dispatch (1% of price);
 *  - wrong-side geometry vs the position's own open price, a lot mismatch,
 *    or a fill/open price identity break.
 */
export function verifyLiveProtectionBarriers(input: {
  direction: 'BUY' | 'SELL';
  tradeLotSize: number;
  positionLotSize: number | null;
  modelEntryFill: number;
  positionOpenPrice: number | null;
  modelStopLoss: number;
  modelTakeProfit: number;
  nativeStopLoss: number | null;
  nativeTakeProfit: number | null;
}): { ok: boolean; reason: string | null } {
  const {
    direction,
    tradeLotSize,
    positionLotSize,
    modelEntryFill,
    positionOpenPrice,
    modelStopLoss,
    modelTakeProfit,
    nativeStopLoss,
    nativeTakeProfit,
  } = input;
  if (
    !Number.isFinite(tradeLotSize) ||
    tradeLotSize <= 0 ||
    positionLotSize === null ||
    !Number.isFinite(positionLotSize) ||
    !Number.isFinite(modelEntryFill) ||
    modelEntryFill <= 0 ||
    positionOpenPrice === null ||
    !Number.isFinite(positionOpenPrice) ||
    !Number.isFinite(modelStopLoss) ||
    modelStopLoss <= 0 ||
    !Number.isFinite(modelTakeProfit) ||
    modelTakeProfit <= 0 ||
    nativeStopLoss === null ||
    !Number.isFinite(nativeStopLoss) ||
    nativeStopLoss <= 0 ||
    nativeTakeProfit === null ||
    !Number.isFinite(nativeTakeProfit) ||
    nativeTakeProfit <= 0
  )
    return { ok: false, reason: 'BARRIER_VALUE_UNPROVEN' };
  // Lot identity: both sides are exact decimal strings; the epsilon only
  // absorbs float parsing. A genuinely different position differs by ≥ lot step.
  if (Math.abs(positionLotSize - tradeLotSize) > 1e-9)
    return { ok: false, reason: 'LOT_IDENTITY_MISMATCH' };
  // Fill identity: trade.fill_price is stored at numeric(18,8); the position
  // echo is a wire double of the same fill. Compare at the storage scale.
  if (Math.abs(positionOpenPrice - modelEntryFill) > 5e-9)
    return { ok: false, reason: 'FILL_IDENTITY_MISMATCH' };
  // Protective geometry against the position's own open price (like-for-like
  // broker values; the model geometry can legitimately differ under slippage).
  if (
    direction === 'BUY'
      ? !(nativeStopLoss < positionOpenPrice && positionOpenPrice < nativeTakeProfit)
      : !(nativeTakeProfit < positionOpenPrice && positionOpenPrice < nativeStopLoss)
  )
    return { ok: false, reason: 'BARRIER_GEOMETRY_UNPROVEN' };
  const pointTol = liveBarrierPointTolerance(modelStopLoss);
  const stopOffset = nativeStopLoss - modelStopLoss;
  const targetOffset = nativeTakeProfit - modelTakeProfit;
  // Atomic-placement consistency: both barriers were placed by one order, so
  // their offsets from the model values must agree (relative placement shifts
  // both by exactly the slippage; digit rounding shifts each ≤ half a point).
  if (Math.abs(stopOffset - targetOffset) > 2 * pointTol)
    return { ok: false, reason: 'BARRIER_SHIFT_SINGLE_SIDED' };
  // Slippage bound: the offset equals the entry slippage (fill − dispatch
  // quote). The market-safety gate already bounds entry deviation at 1% of
  // price; accept exactly that bound, never more.
  const slippageBound = Math.max(pointTol, Math.abs(modelStopLoss) * 0.01);
  if (Math.abs(stopOffset) > slippageBound || Math.abs(targetOffset) > slippageBound)
    return { ok: false, reason: 'BARRIER_SHIFT_OUT_OF_BOUND' };
  return { ok: true, reason: null };
}
