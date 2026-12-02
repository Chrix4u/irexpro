import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import type { LiveTerminalCloseFingerprint } from '../../interfaces/broker-adapter.interface';
import {
  CtraderDeal,
  CtraderDealStatus,
  CtraderTradeSide,
  volumeCentsToLotString,
  wirePriceToDecimalString,
} from './ctrader-message-types';

const positiveId = (value: number): boolean => Number.isSafeInteger(value) && value > 0;
const equalDecimal = (left: string, right: string): boolean => {
  const a = ExactDecimal.tryParse(left);
  const b = ExactDecimal.tryParse(right);
  return a !== null && b !== null && a.eq(b);
};
const canonicalFx = (value: string): string =>
  /^[A-Za-z]{3}\/?[A-Za-z]{3}$/.test(value) ? value.replace('/', '').toUpperCase() : value;

/** Pure proof over a COMPLETE account-scoped page. Caller must authenticate
 * the account, verify currency, page boundaries/completeness and take a
 * fresh native position/order snapshot before accepting this result. */
export function proveSingleLiveTerminalDeal(
  input: LiveTerminalCloseFingerprint,
  deals: readonly CtraderDeal[],
  symbol: { id: number; name: string; lotSize: number },
  observedAt: Date,
): { opening: CtraderDeal; closing: CtraderDeal } | null {
  const opened = input.openedAt instanceof Date ? input.openedAt.getTime() : NaN;
  const now = observedAt.getTime();
  if (
    ![input.accountId, input.positionId, input.openingReference].every((v) =>
      /^[1-9]\d*$/.test(v),
    ) ||
    !/^[A-Z]{3}$/.test(input.currency) ||
    !['BUY', 'SELL'].includes(input.direction) ||
    !ExactDecimal.tryParse(input.lotSize)?.isPositive() ||
    !ExactDecimal.tryParse(input.fillPrice)?.isPositive() ||
    !Number.isSafeInteger(opened) ||
    !Number.isSafeInteger(now) ||
    opened <= 0 ||
    now < opened ||
    !positiveId(symbol.id) ||
    !positiveId(symbol.lotSize) ||
    canonicalFx(symbol.name) !== canonicalFx(input.instrument)
  )
    return null;
  // Native position identity, not economic similarity, establishes the
  // cohort. A second entry/close, even with identical economics, is ambiguous.
  const same = deals.filter((d) => String(d.positionId) === input.positionId);
  if (same.length !== 2 || new Set(same.map((d) => d.dealId)).size !== 2) return null;
  const opening = same.find((d) => d.closePositionDetail == null);
  const closing = same.find((d) => d.closePositionDetail != null);
  if (!opening || !closing) return null;
  const detail = closing.closePositionDetail!;
  const side = input.direction === 'BUY' ? CtraderTradeSide.BUY : CtraderTradeSide.SELL;
  const validFill = (d: CtraderDeal): boolean =>
    positiveId(d.dealId) &&
    positiveId(d.orderId) &&
    positiveId(d.positionId) &&
    d.symbolId === symbol.id &&
    d.dealStatus === CtraderDealStatus.FILLED &&
    positiveId(d.filledVolume) &&
    d.volume === d.filledVolume &&
    Number.isFinite(d.executionPrice) &&
    Number(d.executionPrice) > 0 &&
    Number.isSafeInteger(d.executionTimestamp);
  if (
    !validFill(opening) ||
    !validFill(closing) ||
    opening.orderId === closing.orderId ||
    deals.some(
      (d) =>
        String(d.positionId) !== input.positionId &&
        (d.orderId === opening.orderId ||
          d.orderId === closing.orderId ||
          d.dealId === opening.dealId ||
          d.dealId === closing.dealId),
    ) ||
    ![String(opening.orderId), String(opening.positionId)].includes(input.openingReference) ||
    opening.tradeSide !== side ||
    closing.tradeSide !==
      (side === CtraderTradeSide.BUY ? CtraderTradeSide.SELL : CtraderTradeSide.BUY) ||
    Math.abs(opening.executionTimestamp - opened) > 60_000 ||
    closing.executionTimestamp < opening.executionTimestamp ||
    closing.executionTimestamp > now ||
    closing.filledVolume !== opening.filledVolume ||
    detail.closedVolume !== opening.filledVolume ||
    !Number.isFinite(detail.entryPrice) ||
    detail.entryPrice <= 0 ||
    ![detail.grossProfit, detail.commission, detail.swap].every(Number.isSafeInteger) ||
    !Number.isInteger(detail.moneyDigits) ||
    Number(detail.moneyDigits) < 0 ||
    Number(detail.moneyDigits) > 8 ||
    !equalDecimal(volumeCentsToLotString(opening.filledVolume, symbol.lotSize), input.lotSize) ||
    !equalDecimal(wirePriceToDecimalString(opening.executionPrice), input.fillPrice) ||
    !equalDecimal(wirePriceToDecimalString(detail.entryPrice), input.fillPrice)
  )
    return null;
  return { opening, closing };
}
