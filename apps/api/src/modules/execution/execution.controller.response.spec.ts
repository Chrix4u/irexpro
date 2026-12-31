import { ExecutionController } from './execution.controller';
import { ExecutionReadService } from './execution-read.service';
import { ExecutionService } from './execution.service';
import { AllocationService } from './services/allocation.service';
import { Trade, TradeCloseReason, TradeDirection, TradeStatus } from './entities/trade.entity';

function makeTrade(overrides: Partial<Trade> = {}): Trade {
  const trade = new Trade();
  Object.assign(trade, {
    id: '22222222-2222-4222-8222-222222222222',
    userId: '11111111-1111-4111-8111-111111111111',
    brokerConnectionId: '33333333-3333-4333-8333-333333333333',
    signalId: '44444444-4444-4444-8444-444444444444',
    idempotencyKey: 'internal-idempotency-key',
    instrument: 'EURUSD',
    direction: TradeDirection.BUY,
    lotSize: '0.1000',
    requestedEntryPrice: '1.10000000',
    fillPrice: '1.10010000',
    stopLoss: '1.09500000',
    takeProfit: '1.11000000',
    trailingStopPips: null,
    externalOrderId: 'broker-order-secret-ish-id',
    externalPositionId: 'paper-position-1',
    status: TradeStatus.OPEN,
    exitPrice: null,
    accountCurrency: 'USD',
    realisedPnl: null,
    commission: '0.20',
    swap: '0',
    closeReason: null,
    brokerRejectionReason: null,
    openedAt: new Date('2026-08-28T12:00:00.000Z'),
    closedAt: null,
    createdAt: new Date('2026-08-28T11:59:00.000Z'),
    updatedAt: new Date('2026-08-28T12:00:00.000Z'),
    ...overrides,
  });
  return trade;
}

describe('ExecutionController frontend-safe responses', () => {
  let controller: ExecutionController;
  let readService: Record<string, jest.Mock>;
  let paperStateService: Record<string, jest.Mock>;

  const USER_ID = '11111111-1111-4111-8111-111111111111';

  beforeEach(() => {
    readService = {
      listOpenPositions: jest.fn().mockResolvedValue([makeTrade()]),
      listRecentExecutions: jest.fn().mockResolvedValue([
        makeTrade({
          status: TradeStatus.CLOSED,
          exitPrice: '1.10800000',
          realisedPnl: '80.25',
          closeReason: TradeCloseReason.TAKE_PROFIT_HIT,
          closedAt: new Date('2026-08-28T14:00:00.000Z'),
        }),
      ]),
      listClosedExecutions: jest.fn().mockResolvedValue([
        makeTrade({
          status: TradeStatus.CLOSED,
          exitPrice: '1.10800000',
          realisedPnl: '80.25',
          closeReason: TradeCloseReason.TAKE_PROFIT_HIT,
          closedAt: new Date('2026-08-28T14:00:00.000Z'),
        }),
      ]),
      listClosedTradeReport: jest.fn().mockResolvedValue({
        trades: [
          makeTrade({
            status: TradeStatus.CLOSED,
            exitPrice: '1.10800000',
            realisedPnl: '80.25',
            closeReason: TradeCloseReason.TAKE_PROFIT_HIT,
            closedAt: new Date('2026-08-28T14:00:00.000Z'),
          }),
        ],
        page: 1,
        pageSize: 25,
        total: 1,
        totalPages: 1,
        summary: {
          totalTrades: 1,
          pnlTradeCount: 1,
          unresolvedPnlCount: 0,
          wins: 1,
          losses: 0,
          flats: 0,
          winRate: 1,
          accountCurrency: 'USD',
          grossProfit: '80.25',
          grossLoss: '0',
          netRealisedPnl: '80.25',
          averageWin: '80.25',
          averageLoss: null,
          expectancyPerTrade: '80.25',
          profitFactor: null,
          largestWin: '80.25',
          largestLoss: null,
          totalCommission: '0.20',
          totalSwap: '0',
          averageHoldMinutes: 120,
          currencyBreakdown: [],
        },
      }),
    };
    paperStateService = {
      loadOpenPositionTelemetry: jest.fn().mockResolvedValue([
        {
          externalPositionId: 'paper-position-1',
          currentPrice: '1.10300000',
          markObservedAt: new Date('2026-10-09T20:16:01.076Z'),
          unrealisedPnl: '29.00',
          maxFavorablePnl: '45.00',
          maxAdversePnl: '-12.00',
          profitGiveback: '16.00',
          observationCount: 42,
          peakObservedAt: new Date('2026-10-09T20:15:00.000Z'),
          lastObservedAt: new Date('2026-10-09T20:16:01.076Z'),
        },
      ]),
    };
    controller = new (ExecutionController as unknown as new (
      ...args: unknown[]
    ) => ExecutionController)(
      readService as unknown as ExecutionReadService,
      {} as AllocationService,
      {
        closeTrade: jest.fn(),
        closeAllAiOpenPositions: jest.fn(),
      } as unknown as ExecutionService,
      paperStateService,
    );
  });

  it('routes an authenticated close to the managed owner without local fallback on ambiguous response', async () => {
    const legacy = { closeTrade: jest.fn().mockResolvedValue(makeTrade()) };
    const closed = { id: makeTrade().id, status: TradeStatus.CLOSED };
    const managed = {
      enabled: true,
      closeOwnedTrade: jest
        .fn()
        .mockResolvedValueOnce(closed)
        .mockRejectedValueOnce(Error('RUNTIME_MANUAL_CLOSE_OUTCOME_UNKNOWN')),
    };
    const instance = new ExecutionController(
      readService as never,
      {} as never,
      legacy as never,
      paperStateService as never,
      managed as never,
    );
    expect(await instance.closePosition(USER_ID, closed.id)).toEqual(closed);
    expect(managed.closeOwnedTrade).toHaveBeenCalledWith(USER_ID, closed.id);
    await expect(instance.closePosition(USER_ID, closed.id)).rejects.toThrow(
      'RUNTIME_MANUAL_CLOSE_OUTCOME_UNKNOWN',
    );
    expect(legacy.closeTrade).not.toHaveBeenCalled();
  });
  it('routes close-all through the managed AI-only flatten service', async () => {
    const legacy = { closeAllAiOpenPositions: jest.fn() };
    const managed = {
      enabled: true,
      closeAllAiOpenPositions: jest
        .fn()
        .mockResolvedValue([{ tradeId: makeTrade().id, closed: false, status: TradeStatus.OPEN }]),
    };
    const instance = new ExecutionController(
      readService as never,
      {} as never,
      legacy as never,
      paperStateService as never,
      managed as never,
    );
    expect(await instance.closeAllAiPositions(USER_ID)).toEqual([
      { tradeId: makeTrade().id, closed: false, status: TradeStatus.OPEN },
    ]);
    expect(managed.closeAllAiOpenPositions).toHaveBeenCalledWith(USER_ID);
    expect(legacy.closeAllAiOpenPositions).not.toHaveBeenCalled();
  });
  it('keeps legacy direct close behavior when managed mode is inactive', async () => {
    const trade = makeTrade({ status: TradeStatus.CLOSED });
    const legacy = { closeTrade: jest.fn().mockResolvedValue(trade) };
    const managed = { enabled: false, closeOwnedTrade: jest.fn() };
    const instance = new ExecutionController(
      readService as never,
      {} as never,
      legacy as never,
      paperStateService as never,
      managed as never,
    );
    const result = await instance.closePosition(USER_ID, trade.id);
    expect(result).toMatchObject({ id: trade.id, status: TradeStatus.CLOSED });
    expect(result).not.toHaveProperty('externalOrderId');
    expect(legacy.closeTrade).toHaveBeenCalledWith(
      trade.id,
      USER_ID,
      TradeCloseReason.MANUAL_CLOSE,
    );
    expect(managed.closeOwnedTrade).not.toHaveBeenCalled();
  });
  it('passes only the authenticated user UUID into unscoped open-position reads', async () => {
    await controller.listOpenPositions(USER_ID);
    expect(readService.listOpenPositions).toHaveBeenCalledWith(USER_ID, undefined);
  });

  it('forwards the selected broker connection into all trader execution reads', async () => {
    const brokerConnectionId = '33333333-3333-4333-8333-333333333333';

    await controller.listOpenPositions(USER_ID, brokerConnectionId);
    expect(readService.listOpenPositions).toHaveBeenLastCalledWith(USER_ID, brokerConnectionId);

    await controller.listRecentExecutions(USER_ID, 25, brokerConnectionId);
    expect(readService.listRecentExecutions).toHaveBeenLastCalledWith(
      USER_ID,
      25,
      brokerConnectionId,
    );

    await controller.listClosedExecutions(USER_ID, 25, brokerConnectionId);
    expect(readService.listClosedExecutions).toHaveBeenLastCalledWith(
      USER_ID,
      25,
      brokerConnectionId,
    );
  });

  it('passes user UUID and requested limit into recent execution reads', async () => {
    await controller.listRecentExecutions(USER_ID, 25);
    expect(readService.listRecentExecutions).toHaveBeenCalledWith(USER_ID, 25, undefined);
  });

  it('passes user UUID and requested limit into closed-trade reads', async () => {
    await controller.listClosedExecutions(USER_ID, 25);
    expect(readService.listClosedExecutions).toHaveBeenCalledWith(USER_ID, 25, undefined);
  });

  it('forwards closed-trade report filters and maps rows through the safe response DTO', async () => {
    const response = await controller.getClosedTradeReport(
      USER_ID,
      2,
      25,
      '33333333-3333-4333-8333-333333333333',
      '2026-10-01T00:00:00.000Z',
      '2026-10-29T23:59:59.999Z',
      'USDJPY',
      'SELL',
      'LOSS',
      TradeCloseReason.STOP_LOSS_HIT,
    );

    expect(readService.listClosedTradeReport).toHaveBeenCalledWith(USER_ID, {
      page: 2,
      pageSize: 25,
      brokerConnectionId: '33333333-3333-4333-8333-333333333333',
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-29T23:59:59.999Z',
      instrument: 'USDJPY',
      direction: 'SELL',
      outcome: 'LOSS',
      closeReason: TradeCloseReason.STOP_LOSS_HIT,
    });
    expect(response.trades[0]).toMatchObject({
      instrument: 'EURUSD',
      realisedPnl: '80.25',
      accountCurrency: 'USD',
    });
    expect(Object.keys(response.trades[0])).not.toContain('brokerConnectionId');
    expect(response.summary.netRealisedPnl).toBe('80.25');
  });

  it('forwards closed-trade report filters and maps rows through the safe response DTO', async () => {
    const response = await controller.getClosedTradeReport(
      USER_ID,
      2,
      25,
      '33333333-3333-4333-8333-333333333333',
      '2026-10-01T00:00:00.000Z',
      '2026-10-29T23:59:59.999Z',
      'USDJPY',
      'SELL',
      'LOSS',
      TradeCloseReason.STOP_LOSS_HIT,
    );

    expect(readService.listClosedTradeReport).toHaveBeenCalledWith(USER_ID, {
      page: 2,
      pageSize: 25,
      brokerConnectionId: '33333333-3333-4333-8333-333333333333',
      from: '2026-10-01T00:00:00.000Z',
      to: '2026-10-29T23:59:59.999Z',
      instrument: 'USDJPY',
      direction: 'SELL',
      outcome: 'LOSS',
      closeReason: TradeCloseReason.STOP_LOSS_HIT,
    });
    expect(response.trades[0]).toMatchObject({
      instrument: 'EURUSD',
      realisedPnl: '80.25',
      accountCurrency: 'USD',
    });
    expect(Object.keys(response.trades[0])).not.toContain('brokerConnectionId');
    expect(response.summary.netRealisedPnl).toBe('80.25');
  });

  it('does not expose internal execution entity identifiers', async () => {
    const [response] = await controller.listOpenPositions(USER_ID);
    const keys = Object.keys(response);

    expect(keys).not.toContain('userId');
    expect(keys).not.toContain('brokerConnectionId');
    expect(keys).not.toContain('signalId');
    expect(keys).not.toContain('idempotencyKey');
    expect(keys).not.toContain('externalOrderId');
    expect(keys).not.toContain('externalPositionId');
    expect(keys).not.toContain('brokerRejectionReason');

    expect(response).toMatchObject({
      instrument: 'EURUSD',
      direction: TradeDirection.BUY,
      status: TradeStatus.OPEN,
      fillPrice: '1.10010000',
      accountCurrency: 'USD',
      realisedPnl: null,
    });
  });

  it('enriches PAPER open positions with bounded live path telemetry from durable state', async () => {
    const [response] = await controller.listOpenPositions(USER_ID);

    expect(paperStateService.loadOpenPositionTelemetry).toHaveBeenCalledWith(
      '33333333-3333-4333-8333-333333333333',
    );
    expect(response).toMatchObject({
      currentPrice: '1.10300000',
      unrealisedPnl: '29.00',
      maxFavorablePnl: '45.00',
      maxAdversePnl: '-12.00',
      profitGiveback: '16.00',
      pathObservationCount: 42,
      markObservedAt: new Date('2026-10-09T20:16:01.076Z'),
      pathPeakObservedAt: new Date('2026-10-09T20:15:00.000Z'),
      pathLastObservedAt: new Date('2026-10-09T20:16:01.076Z'),
    });
    expect(JSON.stringify(response)).not.toContain('paper-position-1');
  });

  it('fails soft to persisted open-position data when PAPER telemetry cannot be loaded', async () => {
    paperStateService.loadOpenPositionTelemetry.mockRejectedValueOnce(
      new Error('state unavailable'),
    );

    const [response] = await controller.listOpenPositions(USER_ID);
    const live = response as unknown as Record<string, unknown>;

    expect(live.currentPrice).toBeNull();
    expect(live.unrealisedPnl).toBeNull();
    expect(live.maxFavorablePnl).toBeNull();
    expect(live.profitGiveback).toBeNull();
  });

  it('exposes only a bounded execution reason classification for rejected trades', async () => {
    readService.listRecentExecutions.mockResolvedValue([
      makeTrade({
        status: TradeStatus.REJECTED,
        brokerRejectionReason:
          'MARKET_SAFETY_PRICE_DEVIATION_EXCESSIVE: internal provider detail must not leak',
      }),
    ]);

    const [response] = await controller.listRecentExecutions(USER_ID, 50);

    expect(response.executionReasonCode).toBe('MARKET_SAFETY_PRICE_DEVIATION_EXCESSIVE');
    expect(Object.keys(response)).not.toContain('brokerRejectionReason');
    expect(JSON.stringify(response)).not.toContain('internal provider detail');
  });

  it('distinguishes unsent entry from genuine uncertainty without rewriting durable status', async () => {
    const pending = {
      status: TradeStatus.RECONCILIATION_PENDING,
      dispatchCertainty: 'DEFINITELY_NOT_SENT',
      externalOrderId: null,
      externalPositionId: null,
      fillPrice: null,
      openedAt: null,
      realisedPnl: null,
      closedAt: null,
    };
    readService.listRecentExecutions.mockResolvedValue([
      makeTrade(pending),
      makeTrade({ ...pending, dispatchCertainty: 'MAY_HAVE_REACHED_PROVIDER' }),
      makeTrade({ ...pending, externalPositionId: 'existing-position' }),
    ]);
    const responses = await controller.listRecentExecutions(USER_ID, 50);
    expect(responses.map((row) => row.executionReasonCode)).toEqual([
      'EXECUTION_NOT_SUBMITTED',
      'EXECUTION_UNRESOLVED',
      'EXECUTION_UNRESOLVED',
    ]);
    expect(responses.every((row) => row.status === TradeStatus.RECONCILIATION_PENDING)).toBe(true);
  });

  it('returns authoritative lifecycle fields and currency-bound realized P&L', async () => {
    const [response] = await controller.listRecentExecutions(USER_ID, 50);
    expect(response.exitPrice).toBe('1.10800000');
    expect(response.closeReason).toBe(TradeCloseReason.TAKE_PROFIT_HIT);
    expect(response.accountCurrency).toBe('USD');
    expect(response.realisedPnl).toBe('80.25');
    expect(response.commission).toBe('0.20');
    expect(response.swap).toBe('0');
  });
});
