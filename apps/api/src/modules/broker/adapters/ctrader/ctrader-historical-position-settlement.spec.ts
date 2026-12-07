import { inspectHistoricalPositionSettlement } from './ctrader-historical-position-settlement';
import { ExactDecimal } from '../../../../common/utils/exact-decimal';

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

  it('reports the missing manual-close economics without authorizing a write', () => {
    const partial = {
      ...anchor,
      economics: { ...anchor.economics, exitPrice: '1.20000000' },
    };
    const result = inspectHistoricalPositionSettlement(
      partial,
      [entry, close],
      [openOrder, { ...closeOrder, orderType: 1 }],
    );
    expect(result).toMatchObject({
      matched: true,
      closeKind: 'MARKET',
      missing: ['realisedPnl', 'commission', 'swap'],
      conflicting: [],
      commissionEvidence: {
        openingCommission: '-0.07',
        closingCommission: '-0.130',
        totalCommission: '-0.20',
      },
      accountingWriteAuthorized: false,
      localCloseRequestAttribution: 'UNPROVEN',
    });
    expect(partial.economics).toEqual({
      exitPrice: '1.20000000',
      realisedPnl: null,
      commission: null,
      swap: null,
    });
  });

  it('does not diagnose a complete settlement when the closing deal has not arrived', () => {
    expect(inspectHistoricalPositionSettlement(anchor, [entry], [openOrder, closeOrder])).toEqual({
      matched: false,
      reason: 'INCOMPLETE_OR_INVALID_TERMINAL_COHORT',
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

  // -------------------------------------------------------------------------
  // Historical settlement exception — EURUSD retained-id regression.
  //
  // SYNTHETIC EQUIVALENTS of the private exceptions review: the real native
  // identity and reported economics stay in the private review record only;
  // public fixtures never carry them. The per-deal commission split, opening
  // order id, symbol id, volume and prices below are synthetic placeholders
  // — the validator reads them from the native page at run time and only the
  // split's exact SUM is pinned here.
  // -------------------------------------------------------------------------
  it('accepts the EURUSD retained-id native cohort with exact reported economics', () => {
    const eurusdAnchor = {
      ...anchor,
      positionId: 300200101,
      openingOrderId: 5001,
    };
    const eurusdEntry = {
      ...entry,
      positionId: 300200101,
      orderId: 5001,
      dealId: 341200201,
      commission: -160,
    };
    const eurusdClose = {
      ...close,
      positionId: 300200101,
      orderId: 325800301,
      dealId: 341200202,
      commission: -160,
      moneyDigits: 2,
      executionTimestamp: 900000,
      closePositionDetail: {
        closedVolume: 1000000,
        entryPrice: 1.1,
        grossProfit: 2541,
        commission: -320,
        swap: 0,
        moneyDigits: 2,
        pnlConversionFee: 0,
      },
    };
    const eurusdOpenOrder = { ...openOrder, positionId: 300200101, orderId: 5001 };
    const eurusdCloseOrder = {
      ...closeOrder,
      positionId: 300200101,
      orderId: 325800301,
      orderType: 1,
    };
    const proof = inspectHistoricalPositionSettlement(
      eurusdAnchor,
      [eurusdEntry, eurusdClose],
      [eurusdOpenOrder, eurusdCloseOrder],
    );
    expect(proof).toMatchObject({
      matched: true,
      closeKind: 'MARKET',
      providerOrderId: '325800301',
      providerDealId: '341200202',
      providerEconomics: {
        realisedPnl: '25.41',
        commission: '-3.20',
        swap: '0.00',
      },
      commissionEvidence: {
        openingCommission: '-1.60',
        closingCommission: '-1.60',
        totalCommission: '-3.20',
      },
    });
    if (!proof.matched) throw new Error('unreachable');
    // Net = gross + commission + swap must reproduce the synthetic reported
    // net exactly (no binary floating point for money).
    expect(
      ExactDecimal.parse(proof.providerEconomics.realisedPnl)
        .add(ExactDecimal.parse(proof.providerEconomics.commission))
        .add(ExactDecimal.parse(proof.providerEconomics.swap))
        .toString(),
    ).toBe('22.21');
  });

  it('refuses the EURUSD native cohort when the per-deal commission split does not sum exactly', () => {
    const eurusdAnchor = { ...anchor, positionId: 300200101, openingOrderId: 5001 };
    const eurusdEntry = {
      ...entry,
      positionId: 300200101,
      orderId: 5001,
      dealId: 341200201,
      commission: -159,
    };
    const eurusdClose = {
      ...close,
      positionId: 300200101,
      orderId: 325800301,
      dealId: 341200202,
      commission: -160,
      closePositionDetail: {
        closedVolume: 1000000,
        entryPrice: 1.1,
        grossProfit: 2541,
        commission: -320,
        swap: 0,
        moneyDigits: 2,
        pnlConversionFee: 0,
      },
    };
    const eurusdOpenOrder = { ...openOrder, positionId: 300200101, orderId: 5001 };
    const eurusdCloseOrder = {
      ...closeOrder,
      positionId: 300200101,
      orderId: 325800301,
      orderType: 1,
    };
    expect(
      inspectHistoricalPositionSettlement(
        eurusdAnchor,
        [eurusdEntry, eurusdClose],
        [eurusdOpenOrder, eurusdCloseOrder],
      ),
    ).toMatchObject({ matched: false, reason: 'NATIVE_COMMISSION_TOTAL_MISMATCH' });
  });
});
