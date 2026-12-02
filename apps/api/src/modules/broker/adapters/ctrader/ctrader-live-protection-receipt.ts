import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import type { LiveRelativeProtectionReceipt } from '../../interfaces/broker-adapter.interface';
import {
  CtraderExecutionEventPayload,
  CtraderDealStatus,
  CtraderExecutionType,
  CtraderPositionStatus,
  CtraderTradeSide,
  volumeCentsToLotString,
  wirePriceToDecimalString,
} from './ctrader-message-types';

export type RelativeRequestEvidence = Pick<
  LiveRelativeProtectionReceipt,
  | 'accountId'
  | 'symbolId'
  | 'symbolDigits'
  | 'instrument'
  | 'direction'
  | 'lotSize'
  | 'quote'
  | 'quoteObservedAt'
  | 'requestObservedAt'
  | 'modelStopLoss'
  | 'modelTakeProfit'
  | 'relativeStopPoints'
  | 'relativeTargetPoints'
> & {
  volumeCents: number;
  symbolLotSizeCents: number;
  clientOrderId: string;
};

const id = (v: unknown): boolean => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const positive = (v: unknown): ExactDecimal | null =>
  typeof v === 'string' && ExactDecimal.tryParse(v)?.isPositive() ? ExactDecimal.parse(v) : null;

/** Reconstruct both the request geometry and the broker echo, without
 * approximate equal-shift inference. A receipt does NOT grant exit authority. */
export function exactRelativeProtectionGeometry(r: LiveRelativeProtectionReceipt): boolean {
  if (!r || typeof r !== 'object') return false;
  const q = positive(r.quote),
    sl = positive(r.modelStopLoss),
    tp = positive(r.modelTakeProfit),
    fill = positive(r.fillPrice),
    nativeSl = positive(r.nativeStopLoss),
    nativeTp = positive(r.nativeTakeProfit);
  if (
    !q ||
    !sl ||
    !tp ||
    !fill ||
    !nativeSl ||
    !nativeTp ||
    !positive(r.lotSize) ||
    !['BUY', 'SELL'].includes(r.direction) ||
    !Number.isInteger(r.symbolDigits) ||
    r.symbolDigits < 0 ||
    r.symbolDigits > 8 ||
    ![
      r.accountId,
      r.symbolId,
      r.nativeOrderId,
      r.nativePositionId,
      r.nativeDealId,
      r.relativeStopPoints,
      r.relativeTargetPoints,
    ].every((v) => typeof v === 'string' && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)))
  )
    return false;
  if (
    ![r.quoteObservedAt, r.requestObservedAt, r.filledAt].every(
      (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v),
    )
  )
    return false;
  const qAt = Date.parse(r.quoteObservedAt),
    sent = Date.parse(r.requestObservedAt),
    filled = Date.parse(r.filledAt);
  if (
    ![qAt, sent, filled].every(Number.isFinite) ||
    qAt > sent ||
    sent - qAt > 10_000 ||
    filled < qAt ||
    filled > sent + 30_000
  )
    return false;
  const stop = ExactDecimal.parse(r.relativeStopPoints).div(ExactDecimal.parse('100000'), {
    scale: 5,
  });
  const target = ExactDecimal.parse(r.relativeTargetPoints).div(ExactDecimal.parse('100000'), {
    scale: 5,
  });
  const buy = r.direction === 'BUY';
  if (
    !(buy ? sl.lt(q) && tp.gt(q) : sl.gt(q) && tp.lt(q)) ||
    !q.sub(sl).abs().eq(stop) ||
    !q.sub(tp).abs().eq(target)
  )
    return false;
  const expectedSl = buy ? fill.sub(stop) : fill.add(stop);
  const expectedTp = buy ? fill.add(target) : fill.sub(target);
  if (!expectedSl.isPositive() || !expectedTp.isPositive()) return false;
  // Only exact representable broker-grid results are admitted. Do not infer
  // the broker's rounding policy or accept a widened native stop.
  return (
    expectedSl.eq(nativeSl) &&
    expectedTp.eq(nativeTp) &&
    expectedSl.eq(ExactDecimal.parse(expectedSl.toFixed(r.symbolDigits))) &&
    expectedTp.eq(ExactDecimal.parse(expectedTp.toFixed(r.symbolDigits)))
  );
}

/** Capture only a full, immediate, correlated native fill. ACK-only,
 * partial or missing echo is deliberately not receipt-grade evidence. */
export function captureRelativeProtectionReceipt(
  req: RelativeRequestEvidence,
  event: CtraderExecutionEventPayload,
): LiveRelativeProtectionReceipt | null {
  const d = event.deal,
    p = event.position,
    o = event.order;
  const side = req.direction === 'BUY' ? CtraderTradeSide.BUY : CtraderTradeSide.SELL;
  if (
    event.executionType !== CtraderExecutionType.ORDER_FILLED ||
    String(event.ctidTraderAccountId) !== req.accountId ||
    !d ||
    !p ||
    !o ||
    !id(d.dealId) ||
    !id(d.orderId) ||
    !id(d.positionId) ||
    d.orderId !== o.orderId ||
    d.positionId !== p.positionId ||
    o.positionId !== p.positionId ||
    o.clientOrderId !== req.clientOrderId ||
    d.closePositionDetail != null ||
    d.dealStatus !== CtraderDealStatus.FILLED ||
    p.positionStatus !== CtraderPositionStatus.POSITION_STATUS_OPEN ||
    !id(req.volumeCents) ||
    !id(req.symbolLotSizeCents) ||
    d.volume !== req.volumeCents ||
    d.filledVolume !== req.volumeCents ||
    o.executedVolume !== req.volumeCents ||
    p.tradeData.volume !== req.volumeCents ||
    o.tradeData.volume !== req.volumeCents ||
    [d.symbolId, p.tradeData.symbolId, o.tradeData.symbolId].some(
      (v) => String(v) !== req.symbolId,
    ) ||
    [d.tradeSide, p.tradeData.tradeSide, o.tradeData.tradeSide].some((v) => v !== side) ||
    !Number.isSafeInteger(d.executionTimestamp) ||
    ![d.executionPrice, p.price, p.stopLoss, p.takeProfit].every(
      (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
    )
  )
    return null;
  if (
    !ExactDecimal.parse(volumeCentsToLotString(req.volumeCents, req.symbolLotSizeCents)).eq(
      ExactDecimal.parse(req.lotSize),
    ) ||
    !ExactDecimal.parse(wirePriceToDecimalString(d.executionPrice)).eq(
      ExactDecimal.parse(wirePriceToDecimalString(p.price)),
    )
  )
    return null;
  // Explicit allowlist: retain only the observation fields in the durable
  // receipt, not the internal transport correlation or volume helpers.
  const result: LiveRelativeProtectionReceipt = {
    accountId: req.accountId,
    symbolId: req.symbolId,
    symbolDigits: req.symbolDigits,
    instrument: req.instrument,
    direction: req.direction,
    lotSize: req.lotSize,
    quote: req.quote,
    quoteObservedAt: req.quoteObservedAt,
    requestObservedAt: req.requestObservedAt,
    modelStopLoss: req.modelStopLoss,
    modelTakeProfit: req.modelTakeProfit,
    relativeStopPoints: req.relativeStopPoints,
    relativeTargetPoints: req.relativeTargetPoints,
    nativeOrderId: String(d.orderId),
    nativePositionId: String(d.positionId),
    nativeDealId: String(d.dealId),
    fillPrice: wirePriceToDecimalString(d.executionPrice),
    filledAt: new Date(d.executionTimestamp).toISOString(),
    nativeStopLoss: wirePriceToDecimalString(p.stopLoss),
    nativeTakeProfit: wirePriceToDecimalString(p.takeProfit),
  };
  return exactRelativeProtectionGeometry(result) ? result : null;
}

/** Compare the captured request/fill against the current durable allocation
 * and native mark. Only a non-widened stop distance is eligible. */
export function verifyRelativeProtectionAgainstAllocation(
  receipt: LiveRelativeProtectionReceipt,
  scope: {
    accountId: string;
    instrument: string;
    direction: 'BUY' | 'SELL';
    positionId: string;
    openingReference: string;
    lotSize: string;
    fillPrice: string;
    modelStopLoss: string;
    modelTakeProfit: string;
    nativeStopLoss: string;
    nativeTakeProfit: string;
    nativeFillPrice: string;
    nativeLotSize: string;
    openedAt: Date;
    initialRisk: string;
  },
  sizing: Record<string, unknown>,
): boolean {
  if (!exactRelativeProtectionGeometry(receipt) || !sizing || typeof sizing !== 'object')
    return false;
  const eq = (a: unknown, b: unknown) => {
    const x = positive(a),
      y = positive(b);
    return !!x && !!y && x.eq(y);
  };
  const canonical = (v: string) =>
    /^[A-Za-z]{3}\/?[A-Za-z]{3}$/.test(v) ? v.replace('/', '').toUpperCase() : v;
  const opened = scope.openedAt instanceof Date ? scope.openedAt.getTime() : NaN;
  if (
    receipt.accountId !== scope.accountId ||
    receipt.nativePositionId !== scope.positionId ||
    ![receipt.nativeOrderId, receipt.nativePositionId].includes(scope.openingReference) ||
    canonical(receipt.instrument) !== canonical(scope.instrument) ||
    receipt.direction !== scope.direction ||
    !eq(receipt.lotSize, scope.lotSize) ||
    !eq(receipt.lotSize, scope.nativeLotSize) ||
    !eq(receipt.fillPrice, scope.fillPrice) ||
    !eq(receipt.fillPrice, scope.nativeFillPrice) ||
    !eq(receipt.modelStopLoss, scope.modelStopLoss) ||
    !eq(receipt.modelTakeProfit, scope.modelTakeProfit) ||
    !eq(receipt.nativeStopLoss, scope.nativeStopLoss) ||
    !eq(receipt.nativeTakeProfit, scope.nativeTakeProfit) ||
    !Number.isFinite(opened) ||
    Math.abs(opened - Date.parse(receipt.filledAt)) > 60_000 ||
    sizing.accountCurrency !== 'USD' ||
    !eq(sizing.allocatedLots, scope.lotSize) ||
    !eq(sizing.finalRiskAtStop, scope.initialRisk)
  )
    return false;
  const riskRef = positive(sizing.riskReferenceEntryPrice),
    riskDistance = positive(sizing.stopLossDistance),
    sl = positive(receipt.modelStopLoss);
  if (
    !riskRef ||
    !riskDistance ||
    !sl ||
    !(scope.direction === 'BUY' ? sl.lt(riskRef) : sl.gt(riskRef)) ||
    !riskRef.sub(sl).abs().eq(riskDistance)
  )
    return false;
  const actual = ExactDecimal.parse(receipt.relativeStopPoints).div(ExactDecimal.parse('100000'), {
    scale: 5,
  });
  return actual.lte(riskDistance);
}
