import { ExactDecimal } from '../../../../common/utils/exact-decimal';
import {
  CtraderDealStatus,
  CtraderOrderStatus,
  CtraderOrderType,
  CtraderTradeSide,
  moneyToDecimalString,
  wirePriceToDecimalString,
} from './ctrader-message-types';

type Row = Readonly<Record<string, unknown>>;
type Field = 'exitPrice' | 'realisedPnl' | 'commission' | 'swap';

export interface HistoricalPositionAnchor {
  positionId: number;
  openingOrderId: number;
  symbolId: number;
  openingSide: number;
  volumeCents: number;
  entryPrice: string;
  observedAt: number;
  localClosedAt: number;
  economics: Readonly<Record<Field, string | null>>;
}

const object = (value: unknown): Row | null =>
  value != null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : null;
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const price = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

function equalDecimal(a: string, b: string): boolean {
  const x = ExactDecimal.tryParse(a);
  const y = ExactDecimal.tryParse(b);
  return x !== null && y !== null && x.eq(y);
}

/**
 * Diagnostic only. The caller must first authenticate the DEMO account,
 * validate complete position-scoped pages, and prove the local opening
 * order/position/symbol identity. This cannot authorize an accounting write
 * or identify which local close request caused a provider execution.
 *
 * Preserve local observation time separately from broker execution time.
 * In particular, a protective SL/TP execution is not a local MARKET fill.
 */
export function inspectHistoricalPositionSettlement(
  anchor: HistoricalPositionAnchor,
  deals: readonly Row[],
  orders: readonly Row[],
) {
  const refuse = (reason: string) => ({ matched: false as const, reason });
  if (
    !positive(anchor.positionId) ||
    !positive(anchor.openingOrderId) ||
    !positive(anchor.symbolId) ||
    !positive(anchor.volumeCents) ||
    !positive(anchor.observedAt) ||
    !positive(anchor.localClosedAt) ||
    anchor.localClosedAt > anchor.observedAt ||
    ![CtraderTradeSide.BUY, CtraderTradeSide.SELL].includes(
      anchor.openingSide as typeof CtraderTradeSide.BUY | typeof CtraderTradeSide.SELL,
    ) ||
    deals.length !== 2 ||
    orders.length !== 2
  ) {
    return refuse('INCOMPLETE_OR_INVALID_TERMINAL_COHORT');
  }
  const entries = deals.filter((d) => d.closePositionDetail == null);
  const closes = deals.filter((d) => d.closePositionDetail != null);
  if (entries.length !== 1 || closes.length !== 1) return refuse('NOT_SINGLE_FULL_CLOSE');
  const entry = entries[0];
  const close = closes[0];
  const detail = object(close.closePositionDetail);
  const entryOrders = orders.filter((o) => o.orderId === entry.orderId);
  const closeOrders = orders.filter((o) => o.orderId === close.orderId);
  if (
    !detail ||
    entryOrders.length !== 1 ||
    closeOrders.length !== 1 ||
    entry.orderId !== anchor.openingOrderId ||
    !positive(entry.dealId) ||
    !positive(close.dealId) ||
    !positive(close.orderId) ||
    entry.dealId === close.dealId ||
    entry.orderId === close.orderId
  ) {
    return refuse('NATIVE_IDENTITY_UNPROVEN');
  }
  const closing = closeOrders[0];
  const opening = entryOrders[0];
  const closeSide =
    anchor.openingSide === CtraderTradeSide.BUY ? CtraderTradeSide.SELL : CtraderTradeSide.BUY;
  if (
    ![entry, close, opening, closing].every((row) => row.positionId === anchor.positionId) ||
    ![entry, close].every(
      (row) =>
        row.symbolId === anchor.symbolId &&
        row.dealStatus === CtraderDealStatus.FILLED &&
        row.volume === anchor.volumeCents &&
        row.filledVolume === anchor.volumeCents,
    ) ||
    ![opening, closing].every(
      (row) =>
        row.orderStatus === CtraderOrderStatus.ORDER_STATUS_FILLED &&
        row.executedVolume === anchor.volumeCents &&
        object(row.tradeData)?.symbolId === anchor.symbolId,
    ) ||
    entry.tradeSide !== anchor.openingSide ||
    close.tradeSide !== closeSide ||
    object(opening.tradeData)?.tradeSide !== anchor.openingSide ||
    object(closing.tradeData)?.tradeSide !== closeSide ||
    closing.closingOrder !== true ||
    detail.closedVolume !== anchor.volumeCents
  ) {
    return refuse('NATIVE_SIDE_VOLUME_OR_TERMINAL_STATUS_UNPROVEN');
  }
  if (
    !positive(entry.executionTimestamp) ||
    !positive(close.executionTimestamp) ||
    close.executionTimestamp < entry.executionTimestamp ||
    close.executionTimestamp > anchor.observedAt ||
    closing.utcLastUpdateTimestamp !== close.executionTimestamp ||
    !price(entry.executionPrice) ||
    !price(close.executionPrice) ||
    !price(detail.entryPrice) ||
    !equalDecimal(wirePriceToDecimalString(entry.executionPrice), anchor.entryPrice) ||
    !equalDecimal(wirePriceToDecimalString(detail.entryPrice), anchor.entryPrice) ||
    opening.executionPrice !== entry.executionPrice ||
    closing.executionPrice !== close.executionPrice
  ) {
    return refuse('NATIVE_PRICE_OR_TIME_UNPROVEN');
  }
  const digits = detail.moneyDigits;
  if (
    !integer(digits) ||
    digits < 0 ||
    digits > 8 ||
    !integer(detail.grossProfit) ||
    !integer(detail.commission) ||
    detail.commission > 0 ||
    !integer(detail.swap) ||
    !integer(detail.pnlConversionFee)
  ) {
    return refuse('NATIVE_ECONOMICS_INCOMPLETE');
  }
  // The position-level commission includes both opening and closing deals.
  // Do not assume a missing deal fee is zero or double-charge the total.
  if (
    !integer(entry.commission) ||
    entry.commission > 0 ||
    !integer(entry.moneyDigits) ||
    entry.moneyDigits < 0 ||
    entry.moneyDigits > 8 ||
    !integer(close.commission) ||
    close.commission > 0 ||
    !integer(close.moneyDigits) ||
    close.moneyDigits < 0 ||
    close.moneyDigits > 8
  ) {
    return refuse('NATIVE_DEAL_COMMISSION_INCOMPLETE');
  }
  const openingCommission = moneyToDecimalString(entry.commission, entry.moneyDigits);
  const closingCommission = moneyToDecimalString(close.commission, close.moneyDigits);
  const totalCommission = moneyToDecimalString(detail.commission, digits);
  const openingFee = ExactDecimal.tryParse(openingCommission);
  const closingFee = ExactDecimal.tryParse(closingCommission);
  const totalFee = ExactDecimal.tryParse(totalCommission);
  if (!openingFee || !closingFee || !totalFee || !openingFee.add(closingFee).eq(totalFee)) {
    return refuse('NATIVE_COMMISSION_TOTAL_MISMATCH');
  }
  const providerEconomics: Record<Field, string> = {
    exitPrice: wirePriceToDecimalString(close.executionPrice),
    realisedPnl: moneyToDecimalString(detail.grossProfit, digits),
    commission: totalCommission,
    swap: moneyToDecimalString(detail.swap, digits),
  };
  const missing: Field[] = [];
  const conflicting: Field[] = [];
  for (const key of Object.keys(providerEconomics) as Field[]) {
    const local = anchor.economics[key];
    if (local === null) missing.push(key);
    else if (!equalDecimal(local, providerEconomics[key])) conflicting.push(key);
  }
  const closeKind =
    closing.orderType === CtraderOrderType.STOP_LOSS_TAKE_PROFIT
      ? ('PROTECTIVE' as const)
      : closing.orderType === CtraderOrderType.MARKET
        ? ('MARKET' as const)
        : ('OTHER' as const);
  return {
    matched: true as const,
    closeKind,
    providerOrderId: String(close.orderId),
    providerDealId: String(close.dealId),
    brokerExecutedAt: close.executionTimestamp,
    localObservedClosedAt: anchor.localClosedAt,
    closeTimeDeltaMs: close.executionTimestamp - anchor.localClosedAt,
    providerEconomics,
    commissionEvidence: { openingCommission, closingCommission, totalCommission },
    conversionFee: moneyToDecimalString(detail.pnlConversionFee, digits),
    missing,
    conflicting,
    localCloseRequestAttribution: 'UNPROVEN' as const,
    accountingWriteAuthorized: false as const,
  };
}
