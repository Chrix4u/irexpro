// Synthetic test data only. No broker credentials, production records or live requests.
import { randomUUID } from 'node:crypto';
import {
  historicalSettlementHash,
  HistoricalSettlementApproval,
  HistoricalSettlementPlan,
} from './ctrader-historical-settlement-repair';

export function historicalSettlementFixture() {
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
