import { proveSingleLiveTerminalDeal } from './ctrader-live-terminal-proof';
import type { CtraderDeal } from './ctrader-message-types';

describe('exact native LIVE terminal-close deal proof', () => {
  const time = 1_796_230_000_000;
  const input = {
    accountId: '1234',
    currency: 'USD',
    positionId: '77',
    openingReference: '101',
    instrument: 'EURUSD',
    direction: 'BUY' as const,
    lotSize: '0.10',
    fillPrice: '1.08650',
    openedAt: new Date(time),
  };
  const symbol = { id: 12, name: 'EUR/USD', lotSize: 10_000_000 };
  const opened: CtraderDeal = {
    dealId: 201,
    orderId: 101,
    positionId: 77,
    volume: 1_000_000,
    filledVolume: 1_000_000,
    symbolId: 12,
    createTimestamp: time,
    executionTimestamp: time,
    executionPrice: 1.0865,
    tradeSide: 1,
    dealStatus: 2,
  };
  const closed: CtraderDeal = {
    ...opened,
    dealId: 202,
    orderId: 102,
    executionTimestamp: time + 30_000,
    executionPrice: 1.087,
    tradeSide: 2,
    closePositionDetail: {
      entryPrice: 1.0865,
      grossProfit: 500,
      commission: -80,
      swap: 0,
      balance: 10000,
      closedVolume: 1_000_000,
      moneyDigits: 2,
    },
  };
  const now = new Date(time + 60_000);
  const prove = (deals: CtraderDeal[], overrides: Partial<typeof input> = {}) =>
    proveSingleLiveTerminalDeal({ ...input, ...overrides }, deals, symbol, now);
  it('proves unique full entry and close across explicit order and position IDs', () => {
    expect(prove([opened, closed])).toEqual({ opening: opened, closing: closed });
    expect(prove([opened, closed], { openingReference: '77' })).not.toBeNull();
  });
  it('allows the opposite native close side for a SELL position', () => {
    expect(
      proveSingleLiveTerminalDeal(
        { ...input, direction: 'SELL' },
        [
          { ...opened, tradeSide: 2 },
          { ...closed, tradeSide: 1 },
        ],
        symbol,
        now,
      ),
    ).not.toBeNull();
  });
  it.each([
    { dealId: 0 },
    { orderId: 0 },
    { orderId: 101 },
    { dealId: 201 },
    { tradeSide: 1 },
    { executionTimestamp: time - 1 },
    { executionTimestamp: time + 60_001 },
    { symbolId: 13 },
    { filledVolume: 500_000 },
    { volume: 500_000 },
    { dealStatus: 3 },
    { executionPrice: 0 },
    { executionPrice: undefined },
  ])('refuses invalid closing fill %o', (patch) => {
    expect(prove([opened, { ...closed, ...patch }])).toBeNull();
  });
  it.each([
    { closedVolume: 500_000 },
    { closedVolume: undefined },
    { moneyDigits: undefined },
    { commission: undefined },
    { swap: undefined },
    { grossProfit: undefined },
    { moneyDigits: 9 },
    { entryPrice: 1.0866 },
  ])('refuses incomplete closing economics %o', (patch) => {
    expect(
      prove([
        opened,
        {
          ...closed,
          closePositionDetail: { ...closed.closePositionDetail!, ...patch } as NonNullable<
            CtraderDeal['closePositionDetail']
          >,
        },
      ]),
    ).toBeNull();
  });
  it('refuses duplicates, partials, missing deals and foreign order identity', () => {
    for (const deals of [
      [opened],
      [closed],
      [opened, closed, { ...closed, dealId: 203 }],
      [opened, closed, { ...opened, dealId: 203, positionId: 78 }],
      [{ ...opened, tradeSide: 2 }, closed],
      [{ ...opened, executionPrice: 1.0866 }, closed],
      [{ ...opened, executionTimestamp: time - 60_001 }, closed],
    ])
      expect(prove(deals)).toBeNull();
    expect(prove([opened, closed], { openingReference: '999' })).toBeNull();
    expect(prove([opened, closed], { lotSize: '0.2' })).toBeNull();
    expect(prove([opened, closed], { positionId: '0' })).toBeNull();
    expect(prove([opened, closed], { instrument: 'EUR.USD' })).toBeNull();
  });
});
