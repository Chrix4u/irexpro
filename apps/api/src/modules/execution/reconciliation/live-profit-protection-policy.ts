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
 * Storage-scale tolerance only (numeric(18,8) vs wire double).
 * A symmetric shift is NOT proof of the original submitted relative
 * protection. A durable dispatch receipt is required before accepting it.
 */
export function liveBarrierPointTolerance(_price: number): number {
  return 5e-9;
}

/** Verify exact native position identity and storage-scale barrier equality.
 * A separate durable receipt must prove fill-relative distances before
 * allowing materially shifted barriers. Never use quote deviation as a
 * substitute for actual fill slippage evidence.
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
  if (
    Math.abs(nativeStopLoss - modelStopLoss) > liveBarrierPointTolerance(modelStopLoss) ||
    Math.abs(nativeTakeProfit - modelTakeProfit) > liveBarrierPointTolerance(modelTakeProfit)
  ) {
    return { ok: false, reason: 'BARRIER_SHIFT_UNPROVEN' };
  }
  return { ok: true, reason: null };
}
