import { CTRADER_HISTORICAL_PAYLOAD_TYPES, CTRADER_PAYLOAD_TYPE } from './ctrader-message-types';
import { readDemoPositionHistory, validatePositionHistoryPage } from './ctrader-position-history';

const scope = { accountId: 1, positionId: 2, fromTimestamp: 100, toTimestamp: 200 };
const deal = { dealId: 3, orderId: 4, positionId: 2, executionTimestamp: 150 };
const order = { orderId: 4, positionId: 2, utcLastUpdateTimestamp: 150 };
const dealPage = {
  payloadType: CTRADER_PAYLOAD_TYPE.DEAL_LIST_BY_POSITION_ID_RES,
  payload: { ctidTraderAccountId: 1, hasMore: false, deal: [deal] },
};
const orderPage = {
  payloadType: CTRADER_PAYLOAD_TYPE.ORDER_LIST_BY_POSITION_ID_RES,
  payload: { ctidTraderAccountId: 1, hasMore: false, order: [order] },
};

describe('cTrader DEMO position history evidence', () => {
  it('uses only read-only historical requests and returns linked native evidence', async () => {
    const request = jest.fn().mockResolvedValueOnce(dealPage).mockResolvedValueOnce(orderPage);
    await expect(readDemoPositionHistory(request, scope)).resolves.toEqual({
      deals: [deal],
      orders: [order],
    });
    expect(request.mock.calls.map(([mode, type]) => [mode, type])).toEqual([
      ['DEMO', 2179],
      ['DEMO', 2183],
    ]);
    expect(CTRADER_HISTORICAL_PAYLOAD_TYPES.has(2179)).toBe(true);
    expect(CTRADER_HISTORICAL_PAYLOAD_TYPES.has(2183)).toBe(true);
  });

  it.each([
    { ctidTraderAccountId: 9 },
    { hasMore: true },
    { hasMore: undefined },
    { deal: undefined },
    { deal: [deal, deal] },
    { deal: [{ ...deal, positionId: 9 }] },
    { deal: [{ ...deal, executionTimestamp: 99 }] },
    { deal: [{ ...deal, orderId: 0 }] },
    { deal: [{ ...deal, dealId: Number.MAX_SAFE_INTEGER + 1 }] },
  ])('refuses incomplete or wrong-scope page %j', (override) => {
    expect(() =>
      validatePositionHistoryPage('deal', scope, {
        ...dealPage,
        payload: { ...dealPage.payload, ...override },
      }),
    ).toThrow('POSITION_HISTORY_');
  });

  it('refuses a deal with no matching native order', async () => {
    const request = jest
      .fn()
      .mockResolvedValueOnce(dealPage)
      .mockResolvedValueOnce({ ...orderPage, payload: { ...orderPage.payload, order: [] } });
    await expect(readDemoPositionHistory(request, scope)).rejects.toThrow(
      'POSITION_HISTORY_DEAL_ORDER_UNLINKED',
    );
  });

  it('rejects invalid scopes before transport', async () => {
    const request = jest.fn();
    await expect(readDemoPositionHistory(request, { ...scope, positionId: 0 })).rejects.toThrow(
      'POSITION_HISTORY_INVALID_SCOPE',
    );
    expect(request).not.toHaveBeenCalled();
  });
});
