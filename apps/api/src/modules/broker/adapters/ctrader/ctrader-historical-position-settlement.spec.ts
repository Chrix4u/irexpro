import { inspectHistoricalPositionSettlement } from './ctrader-historical-position-settlement';

const anchor = {
  positionId: 10,
  openingOrderId: 20,
  symbolId: 30,
  openingSide: 1,
  volumeCents: 1000000,
  entryPrice: '1.1',
  observedAt: 2000000,
  localClosedAt: 2000,
  economics: { exitPrice: null, realisedPnl: null, commission: null, swap: null },
};
const entry = {
  positionId: 10,
  orderId: 20,
  dealId: 21,
  symbolId: 30,
  tradeSide: 1,
  volume: 1000000,
  filledVolume: 1000000,
  dealStatus: 2,
  executionPrice: 1.1,
  executionTimestamp: 1000,
  commission: -7,
  moneyDigits: 2,
};
const close = {
  ...entry,
  orderId: 40,
  dealId: 41,
  tradeSide: 2,
  executionPrice: 1.2,
  executionTimestamp: 900000,
  commission: -130,
  moneyDigits: 3,
  closePositionDetail: {
    closedVolume: 1000000,
    entryPrice: 1.1,
    grossProfit: 200,
    commission: -20,
    swap: -10,
    moneyDigits: 2,
    pnlConversionFee: 0,
  },
};
const openOrder = {
  positionId: 10,
  orderId: 20,
  orderStatus: 2,
  orderType: 1,
  executedVolume: 1000000,
  executionPrice: 1.1,
  tradeData: { symbolId: 30, tradeSide: 1 },
};
const closeOrder = {
  ...openOrder,
  orderId: 40,
  orderType: 4,
  closingOrder: true,
  executionPrice: 1.2,
  tradeData: { symbolId: 30, tradeSide: 2 },
  utcLastUpdateTimestamp: 900000,
};

describe('historical native position settlement diagnostics', () => {
  it('distinguishes a delayed protective closure from a local close-request fill', () => {
    expect(
      inspectHistoricalPositionSettlement(anchor, [entry, close], [openOrder, closeOrder]),
    ).toMatchObject({
      matched: true,
      closeKind: 'PROTECTIVE',
      closeTimeDeltaMs: 898000,
      missing: ['exitPrice', 'realisedPnl', 'commission', 'swap'],
      conflicting: [],
      providerEconomics: {
        exitPrice: '1.2',
        realisedPnl: '2.00',
        commission: '-0.20',
        swap: '-0.10',
      },
      commissionEvidence: {
        openingCommission: '-0.07',
        closingCommission: '-0.130',
        totalCommission: '-0.20',
      },
      localCloseRequestAttribution: 'UNPROVEN',
      accountingWriteAuthorized: false,
    });
  });

  it('reports conflicting values without replacing them', () => {
    expect(
      inspectHistoricalPositionSettlement(
        { ...anchor, economics: { ...anchor.economics, exitPrice: '1.3' } },
        [entry, close],
        [openOrder, { ...closeOrder, orderType: 1 }],
      ),
    ).toMatchObject({
      matched: true,
      closeKind: 'MARKET',
      conflicting: ['exitPrice'],
      accountingWriteAuthorized: false,
    });
  });

  it.each([
    { positionId: 99 },
    { orderId: 99 },
    { dealId: 21 },
    { filledVolume: 500000 },
    { tradeSide: 1 },
    { executionTimestamp: 999 },
    { executionPrice: 1.3 },
    { commission: undefined },
    { commission: -131 },
    { moneyDigits: 9 },
    { commission: 130 },
    { closePositionDetail: { ...close.closePositionDetail, moneyDigits: 9 } },
    { closePositionDetail: { ...close.closePositionDetail, pnlConversionFee: undefined } },
  ])('rejects contradictory native close evidence %j', (override) => {
    expect(
      inspectHistoricalPositionSettlement(
        anchor,
        [entry, { ...close, ...override }],
        [openOrder, closeOrder],
      ).matched,
    ).toBe(false);
  });

  it('does not infer an opening commission when the native field is missing', () => {
    expect(
      inspectHistoricalPositionSettlement(
        anchor,
        [{ ...entry, commission: undefined }, close],
        [openOrder, closeOrder],
      ),
    ).toMatchObject({ matched: false, reason: 'NATIVE_DEAL_COMMISSION_INCOMPLETE' });
  });

  it('rejects multiple deal records and an unfilled native closing order', () => {
    expect(
      inspectHistoricalPositionSettlement(anchor, [entry, close, close], [openOrder, closeOrder])
        .matched,
    ).toBe(false);
    expect(
      inspectHistoricalPositionSettlement(
        anchor,
        [entry, close],
        [openOrder, { ...closeOrder, orderStatus: 1 }],
      ).matched,
    ).toBe(false);
  });
});
