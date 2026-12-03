import { randomUUID } from 'node:crypto';
import {
  historicalSettlementHash,
  HistoricalSettlementApproval,
  HistoricalSettlementPlan,
  validateHistoricalSettlementPlan,
} from './ctrader-historical-settlement-repair';

function fixture() {
  const now = Date.now();
  const ownerId = randomUUID();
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
    executionTimestamp: now - 900000,
    commission: -7,
    moneyDigits: 2,
  };
  const close = {
    ...entry,
    orderId: 40,
    dealId: 41,
    tradeSide: 2,
    executionPrice: 1.2,
    executionTimestamp: now - 1000,
    commission: -13,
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
  const opening = {
    positionId: 10,
    orderId: 20,
    orderStatus: 2,
    orderType: 1,
    executedVolume: 1000000,
    executionPrice: 1.1,
    tradeData: { symbolId: 30, tradeSide: 1 },
  };
  const plan: HistoricalSettlementPlan = {
    schema: 1,
    ownerId,
    completedAt: now,
    rows: [
      {
        tradeId: randomUUID(),
        tradeVersion: '1',
        connectionId: randomUUID(),
        accountVersion: '2',
        accountId: '3',
        currency: 'USD',
        instrument: 'EURUSD',
        providerInstrument: 'EURUSD',
        symbolLotSizeCents: 10000000,
        snapshotAt: now - 100,
        openPositions: 0,
        workingOrders: 0,
        anchor: {
          positionId: 10,
          openingOrderId: 20,
          symbolId: 30,
          openingSide: 1,
          volumeCents: 1000000,
          entryPrice: '1.1',
          observedAt: now,
          localClosedAt: now - 300000,
          economics: { exitPrice: null, realisedPnl: null, commission: null, swap: null },
        },
        localOpenedAt: now - 900000,
        historyFrom: now - 1000000,
        historyTo: now - 100,
        dealPage: {
          payloadType: 2180,
          payload: { ctidTraderAccountId: 3, hasMore: false, deal: [entry, close] },
        },
        orderPage: {
          payloadType: 2184,
          payload: {
            ctidTraderAccountId: 3,
            hasMore: false,
            order: [
              { ...opening, utcLastUpdateTimestamp: now - 900000 },
              {
                ...opening,
                orderId: 40,
                orderType: 4,
                closingOrder: true,
                executionPrice: 1.2,
                tradeData: { symbolId: 30, tradeSide: 2 },
                utcLastUpdateTimestamp: now - 1000,
              },
            ],
          },
        },
      },
    ],
  };
  const approval: HistoricalSettlementApproval = {
    ownerId,
    count: 1,
    revision: '2',
    token: randomUUID(),
    receiptHash: historicalSettlementHash(plan),
  };
  return { plan, approval, now };
}

describe('historical DEMO settlement repair plan', () => {
  it('accepts a complete NULL-only protective settlement without order attribution', () => {
    const { plan, approval, now } = fixture();
    expect(validateHistoricalSettlementPlan(plan, approval, now)[0].proof).toMatchObject({
      matched: true,
      closeKind: 'PROTECTIVE',
      localCloseRequestAttribution: 'UNPROVEN',
      accountingWriteAuthorized: false,
    });
  });

  it('rejects stale and digest-mismatched plans', () => {
    const { plan, approval, now } = fixture();
    expect(() => validateHistoricalSettlementPlan(plan, approval, now + 60001)).toThrow(
      'SETTLEMENT_PLAN_STALE',
    );
    expect(() =>
      validateHistoricalSettlementPlan(plan, { ...approval, receiptHash: '0'.repeat(64) }, now),
    ).toThrow('SETTLEMENT_APPROVAL_MISMATCH');
  });

  it('rejects exposure and non-null economics even with a new digest', () => {
    const { plan, approval, now } = fixture();
    const row = plan.rows[0];
    for (const changed of [
      { ...row, openPositions: 1 },
      { ...row, providerInstrument: 'GBPUSD' },
      { ...row, localOpenedAt: now - 700000 },
      {
        ...row,
        anchor: { ...row.anchor, economics: { ...row.anchor.economics, swap: '0' } },
      },
    ]) {
      const modified = { ...plan, rows: [changed] };
      expect(() =>
        validateHistoricalSettlementPlan(
          modified,
          { ...approval, receiptHash: historicalSettlementHash(modified) },
          now,
        ),
      ).toThrow('SETTLEMENT_');
    }
  });

  it('rejects incomplete commission evidence even when the receipt digest is recomputed', () => {
    const { plan, approval, now } = fixture();
    const row = plan.rows[0];
    const page = row.dealPage.payload;
    if (!page || !Array.isArray(page.deal)) throw Error('invalid fixture');
    const deals = page.deal as Array<Record<string, unknown>>;
    const modified: HistoricalSettlementPlan = {
      ...plan,
      rows: [
        {
          ...row,
          dealPage: {
            ...row.dealPage,
            payload: { ...page, deal: [{ ...deals[0], commission: undefined }, deals[1]] },
          },
        },
      ],
    };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });

  it('rejects repeated trade/native evidence', () => {
    const { plan, approval, now } = fixture();
    const modified = { ...plan, rows: [plan.rows[0], plan.rows[0]] };
    expect(() =>
      validateHistoricalSettlementPlan(
        modified,
        { ...approval, count: 2, receiptHash: historicalSettlementHash(modified) },
        now,
      ),
    ).toThrow('SETTLEMENT_NOT_UNIQUE_NULL_ONLY');
  });
});
