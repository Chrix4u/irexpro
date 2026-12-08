import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Trade, TradeCloseReason, TradeStatus, TradeDirection } from '../entities/trade.entity';
import { Order } from '../orders/order.entity';
import { OrderKind, OrderStatus } from '../orders/order.enums';
import { OrderService } from '../orders/order.service';
import { TradeStateMachine } from '../orders/trade-state-machine';
import { AuditService } from '../../audit/audit.service';
import { DomainEventBus } from '../../events/event-bus.service';
import { DomainEventType } from '../../events/enums/domain-event-type.enum';
import {
  BrokerClosedTrade,
  BrokerOrderState,
  VerifiedLiveTerminalClose,
} from '../../broker/interfaces/broker-adapter.interface';
import {
  ReconciliationResolutionService,
  reconcileDurableProfitPathAtClose,
} from './reconciliation-resolution.service';
import { AuditAction } from '../../../common/enums/audit-action.enum';

const TRADE_REPO = getRepositoryToken(Trade);

const baseTrade = (overrides: Partial<Trade> = {}): Trade =>
  ({
    id: 'trade-1',
    userId: 'user-1',
    brokerConnectionId: 'conn-1',
    signalId: null,
    idempotencyKey: 'k',
    instrument: 'EURUSD',
    direction: TradeDirection.BUY,
    lotSize: '1.0000',
    requestedEntryPrice: '1.10000',
    fillPrice: '1.10000',
    stopLoss: '0',
    takeProfit: '0',
    trailingStopPips: null,
    externalOrderId: 'pos-1',
    externalPositionId: null,
    commission: null,
    swap: null,
    status: TradeStatus.OPEN,
    exitPrice: null,
    realisedPnl: null,
    closeReason: null,
    brokerRejectionReason: null,
    openedAt: new Date('2025-01-01T00:00:00Z'),
    closedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as Trade;

const baseOrder = (overrides: Partial<Order> = {}): Order =>
  ({
    id: 'order-1',
    userId: 'user-1',
    brokerConnectionId: 'conn-1',
    tradeId: null,
    signalId: null,
    clientOrderId: 'client-1',
    providerOrderId: 'ticket-1',
    idempotencyKey: 'k',
    orderKind: 'LIMIT',
    timeInForce: 'GTC',
    instrument: 'EURUSD',
    direction: TradeDirection.BUY,
    requestedQuantity: '1.0000',
    requestedPrice: '1.10000',
    stopPrice: null,
    filledQuantity: '0.0000',
    avgFillPrice: null,
    status: OrderStatus.RECONCILIATION_PENDING,
    rejectReason: null,
    submittedAt: new Date('2025-01-01T00:00:00Z'),
    finalizedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }) as Order;

const providerClosedTrade = (overrides: Partial<BrokerClosedTrade> = {}): BrokerClosedTrade => ({
  externalOrderId: 'pos-1',
  instrument: 'EURUSD',
  direction: TradeDirection.BUY,
  lotSize: '1.0000',
  openPrice: '1.10000',
  closePrice: '1.12000',
  stopLoss: '0',
  takeProfit: '0',
  realisedPnl: '20.00',
  openedAt: new Date('2025-01-01T00:00:00Z'),
  closedAt: new Date('2025-01-02T00:00:00Z'),
  commission: '0.00',
  swap: '0.00',
  closeReason: 'UNKNOWN',
  ...overrides,
});

const providerOrder = (overrides: Partial<BrokerOrderState> = {}): BrokerOrderState => ({
  providerOrderId: 'ticket-1',
  clientOrderId: 'client-1',
  status: 'FILLED',
  instrument: 'EURUSD',
  direction: TradeDirection.BUY,
  requestedQuantity: '1.0000',
  filledQuantity: '1.0000',
  avgFillPrice: '1.10000',
  orderKind: 'LIMIT',
  limitPrice: '1.10000',
  stopPrice: null,
  timeInForce: 'GTC',
  placedAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

describe('ReconciliationResolutionService', () => {
  let service: ReconciliationResolutionService;
  let tradeRepo: { manager: { transaction: jest.Mock }; update: jest.Mock };
  let orderService: {
    resolveReconciliation: jest.Mock;
    resolveReconciliationFillState: jest.Mock;
    applyFill: jest.Mock;
    findByTradeId: jest.Mock;
    findReconcilableByTradeId: jest.Mock;
  };
  let auditService: { log: jest.Mock; logInTransaction: jest.Mock };
  let eventBus: { publish: jest.Mock };

  beforeEach(async () => {
    tradeRepo = {
      manager: { transaction: jest.fn(async (fn: any) => fn({ getRepository: () => tradeRepo })) },
      update: jest.fn().mockResolvedValue({ affected: 1 }),
    };
    orderService = {
      resolveReconciliation: jest.fn().mockResolvedValue(baseOrder()),
      resolveReconciliationFillState: jest.fn().mockResolvedValue(baseOrder()),
      applyFill: jest.fn().mockResolvedValue(baseOrder()),
      findByTradeId: jest.fn().mockResolvedValue(null),
      findReconcilableByTradeId: jest.fn().mockResolvedValue([]),
    };
    auditService = {
      log: jest.fn().mockResolvedValue(undefined),
      logInTransaction: jest.fn().mockResolvedValue(undefined),
    };
    eventBus = { publish: jest.fn() };

    const module = await Test.createTestingModule({
      providers: [
        ReconciliationResolutionService,
        { provide: TRADE_REPO, useValue: tradeRepo },
        { provide: OrderService, useValue: orderService },
        { provide: AuditService, useValue: auditService },
        { provide: DomainEventBus, useValue: eventBus },
      ],
    }).compile();

    service = module.get(ReconciliationResolutionService);
  });

  describe('terminal broker economics and sampled profit path', () => {
    const snapshot = {
      maxFavorablePnl: '208.00000000',
      maxAdversePnl: '-84.00000000',
      profitGiveback: '224.00000000',
      observationCount: 546,
      peakObservedAt: new Date('2026-11-10T13:20:00Z'),
      lastObservedAt: new Date('2026-11-10T13:29:55Z'),
    };

    it('makes an actual TP profit the terminal best observed gross P&L without adding fictitious samples', () => {
      const closedAt = new Date('2026-11-10T13:30:01Z');
      const result = reconcileDurableProfitPathAtClose(snapshot, '396.00000000', closedAt);
      expect(result).toMatchObject({
        maxFavorablePnl: '396.00000000',
        maxAdversePnl: '-84.00000000',
        profitGiveback: '0.00000000',
        observationCount: 546,
        peakObservedAt: closedAt,
        lastObservedAt: snapshot.lastObservedAt,
      });
    });

    it('makes a broker-confirmed loss the terminal adverse P&L and measured final giveback', () => {
      const result = reconcileDurableProfitPathAtClose(
        {
          ...snapshot,
          maxFavorablePnl: '124.95000000',
          maxAdversePnl: '-207.48000000',
          profitGiveback: '288.47000000',
        },
        '-307.80000000',
        new Date('2026-11-10T09:00:04Z'),
      );
      expect(result).toMatchObject({
        maxFavorablePnl: '124.95000000',
        maxAdversePnl: '-307.80000000',
        profitGiveback: '432.75000000',
        peakObservedAt: snapshot.peakObservedAt,
      });
    });

    it('preserves durable path if provider economics are absent or malformed', () => {
      expect(reconcileDurableProfitPathAtClose(snapshot, null, new Date())).toBe(snapshot);
      expect(reconcileDurableProfitPathAtClose(snapshot, 'bad', new Date())).toBe(snapshot);
    });

    it('uses exact decimal arithmetic for small account-currency fractions', () => {
      const result = reconcileDurableProfitPathAtClose(
        { ...snapshot, maxFavorablePnl: '0.30000000', maxAdversePnl: '-0.01000000' },
        '0.10000000',
        new Date('2026-11-10T13:30:01Z'),
      );
      expect(result.profitGiveback).toBe('0.20000000');
    });
  });

  // ─── closeTradeFromProvider ────────────────────────────────────────────────

  describe('closeTradeFromVerifiedLiveProof', () => {
    const make = () => {
      const now = Date.now();
      const trade = baseTrade({
        externalOrderId: '101',
        externalPositionId: '77',
        accountCurrency: 'USD',
        openedAt: new Date(now - 120_000),
        updatedAt: new Date(now - 10_000),
      });
      const proof: VerifiedLiveTerminalClose = {
        externalOrderId: '77',
        providerNativeOrderId: '102',
        providerDealId: '202',
        instrument: 'EUR/USD',
        direction: 'SELL',
        lotSize: '1',
        openPrice: '1.1',
        closePrice: '1.12',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '20.00',
        commission: '-1.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        openedAt: trade.openedAt!,
        closedAt: new Date(now - 30_000),
        nativeProof: {
          accountId: '1234',
          currency: 'USD',
          openingOrderId: '101',
          openingDealId: '201',
          verifiedAt: new Date(now),
        },
      };
      return { trade, proof };
    };
    it('records native terminal economics only under exact ownership and trade-version CAS', async () => {
      const { trade, proof } = make();
      expect(await service.closeTradeFromVerifiedLiveProof(trade, proof, '100')).toBe(true);
      const predicate = tradeRepo.update.mock.calls[0][0].id;
      expect(predicate.getSql('id')).toContain('xmin::text = :strictRowVersion');
      expect(predicate.objectLiteralParameters).toEqual({
        strictTradeId: trade.id,
        strictRowVersion: '100',
      });
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: expect.objectContaining({ _type: 'raw' }),
          userId: trade.userId,
          brokerConnectionId: trade.brokerConnectionId,
          externalPositionId: '77',
          status: TradeStatus.OPEN,
        }),
        expect.objectContaining({
          status: TradeStatus.CLOSED,
          realisedPnl: '20.00',
          commission: '-1.00',
          swap: '0.00',
          closedAt: proof.closedAt,
        }),
      );
    });
    it('does not route a partially settled CLOSED record through the LIVE terminal transition', async () => {
      const { trade, proof } = make();
      Object.assign(trade, {
        status: TradeStatus.CLOSED,
        closedAt: proof.closedAt,
        exitPrice: proof.closePrice,
        realisedPnl: null,
        commission: null,
        swap: null,
      });
      expect(await service.closeTradeFromVerifiedLiveProof(trade, proof, '100')).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
      expect(eventBus.publish).not.toHaveBeenCalled();
    });
    it.each([
      'expired',
      'currency',
      'position',
      'side',
      'zero-volume',
      'wrong-price',
      'duplicate-deal',
      'partial-volume',
      'already-settled',
      'missing-version',
    ] as const)(
      'rejects mismatched proof without changing financial state (%s)',
      async (scenario) => {
        const { trade, proof } = make();
        if (scenario === 'expired') proof.nativeProof.verifiedAt = new Date(Date.now() - 10_001);
        if (scenario === 'currency') proof.nativeProof.currency = 'EUR';
        if (scenario === 'position') proof.externalOrderId = '78';
        if (scenario === 'side') proof.direction = 'BUY';
        if (scenario === 'zero-volume') {
          trade.lotSize = '0';
          proof.lotSize = '0';
        }
        if (scenario === 'wrong-price') proof.openPrice = '1.2';
        if (scenario === 'duplicate-deal') proof.providerDealId = '201';
        if (scenario === 'partial-volume') proof.lotSize = '0.5';
        if (scenario === 'already-settled') trade.realisedPnl = '20';
        expect(
          await service.closeTradeFromVerifiedLiveProof(
            trade,
            proof,
            scenario === 'missing-version' ? '' : '100',
          ),
        ).toBe(false);
        expect(tradeRepo.update).not.toHaveBeenCalled();
      },
    );
  });

  describe('closeTradeFromProvider', () => {
    it('closes an OPEN trade with provider exit economics (guarded update)', async () => {
      const closed = await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '20.00',
        openedAt: new Date(),
        closedAt: new Date(),
        commission: '0.00',
        swap: '0.00',
        closeReason: 'TP',
        pathDiagnostics: {
          maxFavorablePnl: '31.00',
          maxAdversePnl: '-4.00',
          latestUnrealisedPnl: '20.00',
          profitGiveback: '11.00',
          observationCount: 17,
          sameBarProtectionAmbiguityCount: 1,
          lastSameBarProtectionAmbiguityAt: new Date('2026-10-02T12:34:00.000Z'),
          peakObservedAt: new Date('2026-10-02T12:30:00.000Z'),
          lastObservedAt: new Date('2026-10-02T12:35:00.000Z'),
        },
      });

      expect(closed).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.OPEN },
        expect.objectContaining({
          status: TradeStatus.CLOSED,
          exitPrice: '1.12000',
          realisedPnl: '20.00',
          closeReason: 'TAKE_PROFIT_HIT',
          maxFavorablePnl: '31.00',
          maxAdversePnl: '-4.00',
          profitGiveback: '11.00',
          pathObservationCount: 17,
          sameBarProtectionAmbiguityCount: 1,
          lastSameBarProtectionAmbiguityAt: new Date('2026-10-02T12:34:00.000Z'),
        }),
      );
    });

    it('preserves provider SL provenance as STOP_LOSS_HIT', async () => {
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.09000',
        stopLoss: '1.09000',
        takeProfit: '1.12000',
        realisedPnl: '-10.00',
        openedAt: new Date(),
        closedAt: new Date(),
        commission: '0.00',
        swap: '0.00',
        closeReason: 'SL',
      });
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.OPEN },
        expect.objectContaining({ closeReason: TradeCloseReason.STOP_LOSS_HIT }),
      );
    });

    it('preserves provider TIME_TO_WORK as its own research close reason, not AI_CLOSE_SIGNAL', async () => {
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '0.2000',
        openPrice: '1.10000',
        closePrice: '1.10020',
        stopLoss: '1.09000',
        takeProfit: '1.12000',
        realisedPnl: '0.20',
        openedAt: new Date('2026-11-03T10:00:00Z'),
        closedAt: new Date('2026-11-03T10:12:00Z'),
        commission: '0.05',
        swap: '0.00',
        closeReason: 'TIME_TO_WORK',
      });
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.OPEN },
        expect.objectContaining({ closeReason: TradeCloseReason.TIME_TO_WORK }),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            closeReason: TradeCloseReason.TIME_TO_WORK,
            providerCloseReason: 'TIME_TO_WORK',
            closeReasonSource: 'PROVIDER_CLOSE_REASON',
          }),
        }),
      );
    });

    it('preserves PAPER profit-lock provenance as PROFIT_PROTECTION', async () => {
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.10600',
        stopLoss: '1.09000',
        takeProfit: '1.12000',
        realisedPnl: '6.00',
        openedAt: new Date(),
        closedAt: new Date(),
        commission: '0.00',
        swap: '0.00',
        closeReason: 'PROFIT_LOCK',
      });
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.OPEN },
        expect.objectContaining({ closeReason: TradeCloseReason.PROFIT_PROTECTION }),
      );
    });

    it('preserves an app-initiated PROFIT_PROTECTION close across asynchronous provider reconciliation and reuses durable path telemetry', async () => {
      const peakAt = new Date('2026-10-28T10:36:08.871Z');
      const lastAt = new Date('2026-10-28T10:37:24.733Z');
      const pending = baseTrade({
        status: TradeStatus.RECONCILIATION_PENDING,
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
        maxFavorablePnl: '10.60000000',
        maxAdversePnl: '0.00000000',
        profitGiveback: '2.15000000',
        pathObservationCount: 54,
        pathPeakObservedAt: peakAt,
        pathLastObservedAt: lastAt,
      });

      await service.closeTradeFromProvider(pending, {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '0.2000',
        openPrice: '1.11180',
        closePrice: '1.11283',
        stopLoss: '1.11180',
        takeProfit: '1.11310',
        realisedPnl: '9.53',
        openedAt: new Date('2026-10-28T01:10:17.589Z'),
        closedAt: new Date('2026-10-28T10:37:26.675Z'),
        commission: '-1.80',
        swap: '0.00',
        closeReason: 'UNKNOWN',
      });

      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.RECONCILIATION_PENDING },
        expect.objectContaining({
          closeReason: TradeCloseReason.PROFIT_PROTECTION,
          maxFavorablePnl: '10.60000000',
          maxAdversePnl: '0.00000000',
          profitGiveback: '1.07000000',
          pathObservationCount: 54,
          pathPeakObservedAt: peakAt,
          pathLastObservedAt: lastAt,
        }),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_CLOSED,
          metadata: expect.objectContaining({
            closeReason: TradeCloseReason.PROFIT_PROTECTION,
            providerCloseReason: 'UNKNOWN',
            closeReasonSource: 'APP_CLOSE_INTENT_FALLBACK',
            pathDiagnostics: expect.objectContaining({
              maxFavorablePnl: '10.60000000',
              profitGiveback: '1.07000000',
              observationCount: 54,
            }),
          }),
        }),
      );
    });

    it('lets explicit provider SL evidence override a pending app close intent', async () => {
      const pending = baseTrade({
        status: TradeStatus.RECONCILIATION_PENDING,
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
      });
      await service.closeTradeFromProvider(pending, {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '0.2000',
        openPrice: '1.10000',
        closePrice: '1.09000',
        stopLoss: '1.09000',
        takeProfit: '1.12000',
        realisedPnl: '-10.00',
        openedAt: new Date(),
        closedAt: new Date(),
        commission: '0.00',
        swap: '0.00',
        closeReason: 'SL',
      });
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.RECONCILIATION_PENDING },
        expect.objectContaining({ closeReason: TradeCloseReason.STOP_LOSS_HIT }),
      );
    });

    it('keeps a trade RECONCILIATION_PENDING when the provider close record is absent', async () => {
      const closed = await service.closeTradeFromProvider(baseTrade(), null);

      expect(closed).toBe(false);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'trade-1',
          status: TradeStatus.OPEN,
          userId: 'user-1',
          brokerConnectionId: 'conn-1',
        }),
        { status: TradeStatus.RECONCILIATION_PENDING },
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_CLOSE_UNCONFIRMED,
          severity: 'CRITICAL',
          metadata: expect.objectContaining({
            status: TradeStatus.RECONCILIATION_PENDING,
            reason: 'PROVIDER_CLOSE_ECONOMICS_UNAVAILABLE',
            providerCloseRecordAvailable: false,
            missingProviderFields: ['closingDeal'],
          }),
        }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.TRADE_RECONCILIATION_PENDING,
        'user-1',
        expect.objectContaining({
          tradeId: 'trade-1',
          status: TradeStatus.RECONCILIATION_PENDING,
        }),
      );
      expect(eventBus.publish).not.toHaveBeenCalledWith(
        DomainEventType.TRADE_CLOSED,
        expect.anything(),
        expect.anything(),
      );
      expect(orderService.applyFill).not.toHaveBeenCalled();
    });

    it.each([
      ['closePrice', { closePrice: '0' }],
      ['realisedPnl', { realisedPnl: '' }],
      ['commission', { commission: '' }],
      ['swap', { swap: '' }],
      ['closedAt', { closedAt: new Date(Number.NaN) }],
      [
        'closedAtBeforeOpenedAt',
        {
          openedAt: new Date('2025-01-03T00:00:00Z'),
          closedAt: new Date('2025-01-02T00:00:00Z'),
        },
      ],
    ] as const)(
      'does not close when provider economics or execution time are invalid (%s)',
      async (field, overrides) => {
        const closed = await service.closeTradeFromProvider(
          baseTrade(),
          providerClosedTrade(overrides as Partial<BrokerClosedTrade>),
        );

        expect(closed).toBe(false);
        expect(tradeRepo.update).toHaveBeenCalledWith(
          expect.objectContaining({ id: 'trade-1', status: TradeStatus.OPEN }),
          { status: TradeStatus.RECONCILIATION_PENDING },
        );
        expect(auditService.log).toHaveBeenCalledWith(
          expect.objectContaining({
            action: AuditAction.TRADE_CLOSE_UNCONFIRMED,
            metadata: expect.objectContaining({
              missingProviderFields: expect.arrayContaining([field]),
            }),
          }),
        );
        expect(eventBus.publish).not.toHaveBeenCalledWith(
          DomainEventType.TRADE_CLOSED,
          expect.anything(),
          expect.anything(),
        );
      },
    );

    it('does not rewrite or re-audit a trade already awaiting close reconciliation', async () => {
      const pending = baseTrade({ status: TradeStatus.RECONCILIATION_PENDING });
      const closed = await service.closeTradeFromProvider(pending, null);

      expect(closed).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
      expect(auditService.log).not.toHaveBeenCalled();
      expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('returns false (no double mutation) when the guarded update loses the race', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      const closed = await service.closeTradeFromProvider(baseTrade(), null);
      expect(closed).toBe(false);
      expect(auditService.log).not.toHaveBeenCalled();
      expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('rejects an invalid transition loudly (state machine guard)', async () => {
      // CLOSED → CLOSED is illegal; reconciliation must surface, not swallow.
      const alreadyClosed = baseTrade({ status: TradeStatus.CLOSED });
      await expect(service.closeTradeFromProvider(alreadyClosed, null)).rejects.toThrow(
        /Invalid trade transition/,
      );
      expect(tradeRepo.update).not.toHaveBeenCalled();
    });

    it('audits TRADE_CLOSED with source state-reconciliation and emits trade.closed', async () => {
      await service.closeTradeFromProvider(baseTrade(), providerClosedTrade());
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: AuditAction.TRADE_CLOSED }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.TRADE_CLOSED,
        'user-1',
        expect.objectContaining({ tradeId: 'trade-1', status: 'CLOSED' }),
      );
    });

    it('converges the stranded ENTRY order from the trade fill facts via applyFill', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          providerOrderId: null,
          direction: TradeDirection.BUY,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), providerClosedTrade());
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ quantity: '1.0000', price: '1.10000' }),
        // Entry convergence is unidentified evidence — fenced on the
        // observed state premise (no fabricated identifier to dedup on).
        { expectedFilledQuantity: '0.0000' },
      );
      expect(orderService.resolveReconciliation).not.toHaveBeenCalled();
    });

    it('converges the stranded CLOSE order from the provider closed deal via applyFill', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
      });
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'close-order-1',
        {
          quantity: '1.0000',
          price: '1.12000',
          // Closing-order identity: native order id and deal id stay explicitly
          // unknown (this provider deal surfaced neither) — never synthesized.
          providerOrderId: null,
          providerPositionId: 'pos-1',
          providerDealId: null,
        },
        // Unidentified close convergence: fenced on the state premise.
        { expectedFilledQuantity: '0.0000' },
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.ORDER_RECONCILED,
          resourceId: 'close-order-1',
          metadata: expect.objectContaining({
            leg: 'CLOSE',
            evidence: 'PROVIDER_CLOSED_DEAL_EXACT_QUANTITY_AND_PRICE',
          }),
        }),
      );
    });

    it('leaves the stranded CLOSE order pending when the deal quantity is not the full close', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '2.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
      });
      expect(orderService.applyFill).not.toHaveBeenCalled();
    });

    it('never fabricates a close-order fill without a provider closed deal', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), null);
      expect(orderService.applyFill).not.toHaveBeenCalled();
      expect(orderService.resolveReconciliation).not.toHaveBeenCalled();
    });

    it('skips convergence for orders with a provider id or an existing recorded fill', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-with-id',
          providerOrderId: 'ticket-9',
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
        }),
        baseOrder({
          id: 'close-prefilled',
          providerOrderId: null,
          filledQuantity: '1.0000',
          avgFillPrice: '1.12000',
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
      });
      expect(orderService.applyFill).not.toHaveBeenCalled();
    });

    it('does not break the evidenced trade close when the stranded-order lookup throws', async () => {
      orderService.findReconcilableByTradeId.mockRejectedValue(new Error('db read failed'));
      const closed = await service.closeTradeFromProvider(baseTrade(), providerClosedTrade());
      expect(closed).toBe(true);
    });

    // ─── native identifier attribution (closing vs opening) ───────────────

    it("attributes the closing order's own native order and deal ids, kept separate from the position id", async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        providerDealId: 'deal-951',
        providerNativeOrderId: 'order-951',
      });
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'close-order-1',
        {
          quantity: '1.0000',
          price: '1.12000',
          // Three SEPARATE native identifiers, each from the provider's own
          // deal record: the closing ORDER id, the POSITION id, the DEAL id.
          providerOrderId: 'order-951',
          providerPositionId: 'pos-1',
          providerDealId: 'deal-951',
        },
        // Deal-grade delivery: deduplicated by the ledger, never fenced.
        {},
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.ORDER_RECONCILED,
          resourceId: 'close-order-1',
          metadata: expect.objectContaining({
            leg: 'CLOSE',
            providerOrderId: 'order-951',
            providerPositionId: 'pos-1',
            providerDealId: 'deal-951',
          }),
        }),
      );
    });

    it('never stamps closing-deal identifiers onto the stranded ENTRY order', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'entry-order-1',
          providerOrderId: null,
          direction: TradeDirection.BUY,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade({ externalPositionId: 'pos-1' }), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        providerDealId: 'deal-951',
        providerNativeOrderId: 'order-951',
      });
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'entry-order-1',
        {
          quantity: '1.0000',
          price: '1.10000',
          // ENTRY identity: only the position this entry opened. The native
          // entry ORDER id and the OPENING deal id stay explicitly unknown;
          // the CLOSING deal/order ids are never assigned to the entry order.
          providerOrderId: null,
          providerPositionId: 'pos-1',
          providerDealId: null,
        },
        { expectedFilledQuantity: '0.0000' },
      );
    });

    it('converges BOTH stranded legs, each with its own identity set', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'entry-order-1',
          providerOrderId: null,
          direction: TradeDirection.BUY,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade({ externalPositionId: 'pos-1' }), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        providerDealId: 'deal-951',
        providerNativeOrderId: 'order-951',
      });
      expect(orderService.applyFill).toHaveBeenCalledTimes(2);
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'entry-order-1',
        {
          quantity: '1.0000',
          price: '1.10000',
          providerOrderId: null,
          providerPositionId: 'pos-1',
          providerDealId: null,
        },
        { expectedFilledQuantity: '0.0000' },
      );
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'close-order-1',
        {
          quantity: '1.0000',
          price: '1.12000',
          providerOrderId: 'order-951',
          providerPositionId: 'pos-1',
          providerDealId: 'deal-951',
        },
        {},
      );
    });

    // ─── duplicate attribution guards (one deal / one open fill → one order) ──

    it('does not credit EITHER of two stranded CLOSE orders from one closing deal (ambiguity surfaced)', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-a',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
        baseOrder({
          id: 'close-order-b',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: 'SELL',
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        providerDealId: 'deal-951',
        providerNativeOrderId: 'order-951',
      });
      // ONE closing deal cannot be credited to two internal orders — crediting
      // either one would be a guess. Nothing is booked; both stay pending.
      expect(orderService.applyFill).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.ORDER_RECONCILIATION_PENDING,
          resourceType: 'Trade',
          resourceId: 'trade-1',
          metadata: expect.objectContaining({
            artifact: 'stranded-convergence-ambiguity-surfaced-v1',
            leg: 'CLOSE',
            candidateOrderIds: ['close-order-a', 'close-order-b'],
            resolution: 'NO_FILL_BOOKED_MANUAL_REVIEW_REQUIRED',
          }),
        }),
      );
    });

    it('does not credit EITHER of two stranded ENTRY orders from one position-open fill', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'entry-order-a',
          providerOrderId: null,
          direction: TradeDirection.BUY,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
        baseOrder({
          id: 'entry-order-b',
          providerOrderId: null,
          direction: TradeDirection.BUY,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      await service.closeTradeFromProvider(baseTrade(), providerClosedTrade());
      expect(orderService.applyFill).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.ORDER_RECONCILIATION_PENDING,
          resourceType: 'Trade',
          resourceId: 'trade-1',
          metadata: expect.objectContaining({
            artifact: 'stranded-convergence-ambiguity-surfaced-v1',
            leg: 'ENTRY',
            candidateOrderIds: ['entry-order-a', 'entry-order-b'],
            resolution: 'NO_FILL_BOOKED_MANUAL_REVIEW_REQUIRED',
          }),
        }),
      );
    });

    it('never credits a close order from a deal executed on the opposite side', async () => {
      orderService.findReconcilableByTradeId.mockResolvedValue([
        baseOrder({
          id: 'close-order-1',
          providerOrderId: null,
          direction: TradeDirection.SELL,
          orderKind: OrderKind.MARKET,
          tradeId: 'trade-1',
          requestedQuantity: '1.0000',
        }),
      ]);
      // A BUY-side deal cannot be the SELL close order's fill — a closed
      // position alone never proves this order filled.
      await service.closeTradeFromProvider(baseTrade(), {
        externalOrderId: 'pos-1',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '1.0000',
        openPrice: '1.10000',
        closePrice: '1.12000',
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '200.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        closedAt: new Date('2025-01-02T00:00:00Z'),
        commission: '-6.00',
        swap: '0.00',
        closeReason: 'UNKNOWN',
        providerDealId: 'deal-951',
        providerNativeOrderId: 'order-951',
      });
      expect(orderService.applyFill).not.toHaveBeenCalled();
    });
  });

  // ─── recoverTradeToOpen ────────────────────────────────────────────────────

  describe('recoverTradeToOpen', () => {
    it('recovers RECONCILIATION_PENDING → OPEN (guarded)', async () => {
      const pending = baseTrade({ status: TradeStatus.RECONCILIATION_PENDING });
      const recovered = await service.recoverTradeToOpen(pending);

      expect(recovered).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.RECONCILIATION_PENDING },
        {
          status: TradeStatus.OPEN,
          closeReason: null,
          brokerRejectionReason: null,
        },
      );
    });

    it('clears a provisional app close intent when reconciliation proves the provider position is still open', async () => {
      const pending = baseTrade({
        status: TradeStatus.RECONCILIATION_PENDING,
        closeReason: TradeCloseReason.PROFIT_PROTECTION,
        brokerRejectionReason: 'Close outcome unresolved: timeout',
      });

      await service.recoverTradeToOpen(pending);

      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.RECONCILIATION_PENDING },
        expect.objectContaining({
          status: TradeStatus.OPEN,
          closeReason: null,
          brokerRejectionReason: null,
        }),
      );
    });

    it('Round 7.1 (P0-5): recovers a WORKING-outcome PENDING trade → OPEN (the restart edge with a live provider position)', async () => {
      const working = baseTrade({ status: TradeStatus.PENDING, externalOrderId: 'pos-1' });
      const recovered = await service.recoverTradeToOpen(working);

      expect(recovered).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.PENDING },
        { status: TradeStatus.OPEN },
      );
      // The audit records the from-state (PENDING recovery is distinct).
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_RECONCILED,
          metadata: expect.objectContaining({ recoveredFrom: TradeStatus.PENDING }),
        }),
      );
    });

    it('persists provider position identity and fill economics when an async fill is recovered', async () => {
      const working = baseTrade({ status: TradeStatus.PENDING, externalOrderId: 'order-777' });
      const recovered = await service.recoverTradeToOpen(working, {
        externalOrderId: 'position-7001',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        lotSize: '1.0000',
        openPrice: '1.08651',
        currentPrice: '1.08700',
        stopLoss: '1.08000',
        takeProfit: '1.09500',
        unrealisedPnl: '4.50',
        openedAt: new Date('2026-10-28T00:25:17.324Z'),
        commission: '-0.90',
        swap: '0.00',
      });

      expect(recovered).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        { id: 'trade-1', status: TradeStatus.PENDING },
        expect.objectContaining({
          status: TradeStatus.OPEN,
          externalPositionId: 'position-7001',
          fillPrice: '1.08651',
          openedAt: new Date('2026-10-28T00:25:17.324Z'),
        }),
      );
    });

    it('Round 7.1 (P0-5): refuses recovery from a state with no legal OPEN transition (fail-closed)', async () => {
      const rejected = baseTrade({ status: TradeStatus.REJECTED });
      await expect(service.recoverTradeToOpen(rejected)).rejects.toThrow();
      expect(tradeRepo.update).not.toHaveBeenCalled();
    });

    it('skips when the trade is no longer pending (race lost)', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      const pending = baseTrade({ status: TradeStatus.RECONCILIATION_PENDING });
      expect(await service.recoverTradeToOpen(pending)).toBe(false);
    });

    it('emits trade.opened recovery event + TRADE_RECONCILED audit', async () => {
      const pending = baseTrade({ status: TradeStatus.RECONCILIATION_PENDING });
      await service.recoverTradeToOpen(pending);
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: AuditAction.TRADE_RECONCILED }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.TRADE_OPENED,
        'user-1',
        expect.anything(),
      );
    });
  });

  // ─── resolveOrderFromProviderState ─────────────────────────────────────────

  describe('resolveOrderFromProviderState', () => {
    it('resolves RECONCILIATION_PENDING order to ACKNOWLEDGED when provider says WORKING', async () => {
      const changed = await service.resolveOrderFromProviderState(
        baseOrder(),
        providerOrder({ status: 'WORKING' }),
      );
      expect(changed).toBe(true);
      expect(orderService.resolveReconciliation).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.ACKNOWLEDGED,
        expect.anything(),
      );
    });

    it('resolves to FILLED when provider terminal FILLED (with fill delta applied)', async () => {
      const order = baseOrder({ filledQuantity: '0.0000' });
      const changed = await service.resolveOrderFromProviderState(
        order,
        providerOrder({ status: 'FILLED', filledQuantity: '1.0000', avgFillPrice: '1.10000' }),
      );
      expect(changed).toBe(true);
      // applyFill is the FILL-BEARING authority: the atomic delta application
      // itself transitions RECONCILIATION_PENDING → FILLED with its economic
      // facts. CORRECTION ROUND 4 (finding 7): the old status-only
      // resolveReconciliation(FILLED) call threw by design in production and
      // is REMOVED — exactly one fill-bearing convergence, no status-only
      // write that could invent a fill.
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'order-1',
        {
          quantity: '1',
          price: '1.10000',
          providerOrderId: 'ticket-1',
        },
        // The state delta is unidentified evidence: fenced on the premise.
        { expectedFilledQuantity: '0.0000' },
      );
      expect(orderService.resolveReconciliation).not.toHaveBeenCalledWith(
        'order-1',
        OrderStatus.FILLED,
        expect.anything(),
      );
      expect(orderService.resolveReconciliationFillState).not.toHaveBeenCalled();
    });

    it('resolves a fill-equal RECONCILIATION_PENDING order through the FILL-BEARING entry point (no invented fill)', async () => {
      // CORRECTION ROUND 4 (finding 7): when the recorded fill already
      // matches the provider (no delta), the provider-observed status is
      // recorded via resolveReconciliationFillState — guarded, never a
      // status-only invention of economic facts.
      const order = baseOrder({
        status: OrderStatus.RECONCILIATION_PENDING,
        filledQuantity: '1.0000',
      });
      const changed = await service.resolveOrderFromProviderState(
        order,
        providerOrder({ status: 'FILLED', filledQuantity: '1.0000' }),
      );
      expect(changed).toBe(true);
      expect(orderService.applyFill).not.toHaveBeenCalled();
      expect(orderService.resolveReconciliationFillState).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.FILLED,
        expect.objectContaining({ providerOrderId: 'ticket-1' }),
      );
    });

    it('applies only the MISSED fill delta (delta math, no floats)', async () => {
      const order = baseOrder({ filledQuantity: '0.2500' });
      await service.resolveOrderFromProviderState(
        order,
        providerOrder({ status: 'PARTIALLY_FILLED', filledQuantity: '0.7500' }),
      );
      expect(orderService.applyFill).toHaveBeenCalledWith(
        'order-1',
        expect.objectContaining({ quantity: '0.5' }),
        { expectedFilledQuantity: '0.2500' },
      );
    });

    for (const providerStatus of ['CANCELLED', 'REJECTED', 'EXPIRED'] as const) {
      it(`resolves provider ${providerStatus} through the order state machine`, async () => {
        const changed = await service.resolveOrderFromProviderState(
          baseOrder(),
          providerOrder({ status: providerStatus }),
        );
        expect(changed).toBe(true);
        const expectedTarget = {
          CANCELLED: OrderStatus.CANCELLED,
          REJECTED: OrderStatus.REJECTED,
          EXPIRED: OrderStatus.EXPIRED,
        }[providerStatus];
        expect(orderService.resolveReconciliation).toHaveBeenCalledWith(
          'order-1',
          expectedTarget,
          expect.anything(),
        );
      });
    }

    it('never mutates on UNKNOWN provider state (fail-closed)', async () => {
      const changed = await service.resolveOrderFromProviderState(
        baseOrder(),
        providerOrder({ status: 'UNKNOWN' }),
      );
      expect(changed).toBe(false);
      expect(orderService.resolveReconciliation).not.toHaveBeenCalled();
    });

    it('never mutates a terminal internal order (nothing to converge)', async () => {
      const filled = baseOrder({ status: OrderStatus.FILLED, filledQuantity: '1.0000' });
      const changed = await service.resolveOrderFromProviderState(
        filled,
        providerOrder({ status: 'CANCELLED' }),
      );
      expect(changed).toBe(false);
    });

    it('does nothing when internal state is already current', async () => {
      const acked = baseOrder({ status: OrderStatus.ACKNOWLEDGED, filledQuantity: '0.0000' });
      const changed = await service.resolveOrderFromProviderState(
        acked,
        providerOrder({ status: 'WORKING' }),
      );
      expect(changed).toBe(false);
    });
  });

  describe('late cTrader DEMO settlement recovery', () => {
    const missing = () =>
      baseTrade({
        status: TradeStatus.CLOSED,
        externalOrderId: '261975747',
        instrument: 'USDCHF',
        direction: TradeDirection.BUY,
        lotSize: '0.2000',
        fillPrice: '0.83310000',
        exitPrice: null,
        realisedPnl: null,
        commission: null,
        openedAt: new Date('2026-11-12T05:07:33.491Z'),
        closedAt: new Date('2026-11-12T05:37:02.825Z'),
      });
    const broker = () => ({
      externalOrderId: '261975747',
      instrument: 'USD/CHF',
      direction: 'SELL' as const,
      lotSize: '0.2',
      openPrice: '0.8331',
      closePrice: '0.83298',
      stopLoss: '0',
      takeProfit: '0',
      realisedPnl: '-2.88',
      commission: '-1.20',
      swap: '0.00',
      openedAt: new Date('2026-11-12T05:37:04.000Z'),
      closedAt: new Date('2026-11-12T05:37:04.000Z'),
      closeReason: 'UNKNOWN' as const,
    });
    const request = (trade = missing(), providerDeals = [broker()]) => ({
      trade,
      providerDeals,
      brokerId: 'pepperstone-ctrader',
      accountType: 'DEMO',
      observedAt: new Date('2026-11-12T07:45:00.000Z'),
    });
    it('backfills three missing economics fields only under a guarded CLOSED+NULL CAS', async () => {
      expect(await service.backfillClosedDemoSettlement(request())).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'trade-1',
          userId: 'user-1',
          brokerConnectionId: 'conn-1',
          status: TradeStatus.CLOSED,
          realisedPnl: expect.objectContaining({ _type: 'isNull' }),
          commission: expect.objectContaining({ _type: 'isNull' }),
          exitPrice: expect.objectContaining({ _type: 'isNull' }),
          swap: expect.objectContaining({ _type: 'isNull' }),
        }),
        expect.objectContaining({
          realisedPnl: '-2.88',
          commission: '-1.20',
          exitPrice: '0.83298',
          swap: '0.00',
        }),
      );
      expect(auditService.logInTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_RECONCILED,
          metadata: expect.objectContaining({
            noBrokerOrder: true,
            noPositionMutation: true,
          }),
        }),
        expect.anything(),
      );
      expect(eventBus.publish).not.toHaveBeenCalled();
    });
    it('keeps broker execution time distinct from the original local observation', async () => {
      const trade = missing();
      const deal = {
        ...broker(),
        closedAt: new Date(trade.closedAt!.getTime() + 60_000),
      };
      expect(await service.backfillClosedDemoSettlement(request(trade, [deal]))).toBe(true);
      expect(tradeRepo.update.mock.calls[0][1]).not.toHaveProperty('closedAt');
      expect(auditService.logInTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_RECONCILED,
          metadata: expect.objectContaining({
            providerClosedAt: deal.closedAt.toISOString(),
          }),
        }),
        expect.anything(),
      );
      expect(eventBus.publish).not.toHaveBeenCalled();
    });

    it('never fabricates sampled profit path metrics during late settlement repair', async () => {
      const trade = baseTrade({
        ...missing(),
        pathObservationCount: 0,
        maxFavorablePnl: null,
        maxAdversePnl: null,
        profitGiveback: null,
      });
      expect(await service.backfillClosedDemoSettlement(request(trade))).toBe(true);
      const patch = tradeRepo.update.mock.calls[0][1];
      for (const key of ['maxFavorablePnl', 'maxAdversePnl', 'profitGiveback']) {
        expect(patch).not.toHaveProperty(key);
      }
    });

    it('never overwrites settled or partially known economics', async () => {
      for (const variant of [
        { realisedPnl: '0.00' },
        { commission: '-1.20' },
        { exitPrice: '0.83298' },
        { status: TradeStatus.OPEN },
      ]) {
        expect(
          await service.backfillClosedDemoSettlement(
            request(baseTrade({ ...missing(), ...variant })),
          ),
        ).toBe(false);
      }
      expect(tradeRepo.update).not.toHaveBeenCalled();
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });
    it('hydrates a manual-close record with an existing exit price, without rewriting it', async () => {
      const trade = baseTrade({
        ...missing(),
        externalPositionId: '261975747',
        externalOrderId: '123456789',
        exitPrice: '0.83298000',
      });
      expect(await service.backfillClosedDemoSettlement(request(trade))).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          externalPositionId: trade.externalPositionId,
          exitPrice: trade.exitPrice,
          realisedPnl: expect.objectContaining({ _type: 'isNull' }),
          commission: expect.objectContaining({ _type: 'isNull' }),
          swap: expect.objectContaining({ _type: 'isNull' }),
          direction: trade.direction,
        }),
        expect.objectContaining({ realisedPnl: '-2.88', commission: '-1.20', swap: '0.00' }),
      );
      expect(tradeRepo.update.mock.calls[0][1]).not.toHaveProperty('exitPrice');
      expect(eventBus.publish).not.toHaveBeenCalled();
    });
    it.each([
      { exitPrice: '0.83299' },
      { realisedPnl: '3.01' },
      { commission: '-1.21' },
      { swap: '0.01' },
    ])('refuses partially known values that contradict evidence: %j', async (changes) => {
      const trade = baseTrade({ ...missing(), externalPositionId: '261975747', ...changes });
      expect(await service.backfillClosedDemoSettlement(request(trade))).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
    });
    it('does not write or audit after a concurrent partial-record update', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      const trade = baseTrade({
        ...missing(),
        externalPositionId: '261975747',
        exitPrice: '0.83298',
      });
      expect(await service.backfillClosedDemoSettlement(request(trade))).toBe(false);
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });
    const missingSwap = () =>
      baseTrade({
        ...missing(),
        externalPositionId: '261975747',
        externalOrderId: '123456789',
        realisedPnl: '-2.88000000',
        commission: '-1.20000000',
        exitPrice: '0.83298000',
      });
    it('fills only missing swap after exact agreement with existing native settlement', async () => {
      const trade = missingSwap();
      expect(await service.backfillClosedDemoSettlement(request(trade))).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({
          externalPositionId: trade.externalPositionId,
          realisedPnl: trade.realisedPnl,
          commission: trade.commission,
          exitPrice: trade.exitPrice,
          closedAt: trade.closedAt,
          swap: expect.objectContaining({ _type: 'isNull' }),
        }),
        { swap: '0.00' },
      );
      expect(eventBus.publish).not.toHaveBeenCalled();
    });
    it.each([
      { realisedPnl: '-2.89' },
      { commission: '-1.21' },
      { exitPrice: '0.83299' },
      { externalPositionId: null },
      { swap: '0.00' },
    ])('does not repair swap with missing or contradictory evidence: %j', async (changes) => {
      expect(
        await service.backfillClosedDemoSettlement(
          request(baseTrade({ ...missingSwap(), ...changes })),
        ),
      ).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });
    it('does not repair swap for LIVE or ambiguous deals', async () => {
      expect(
        await service.backfillClosedDemoSettlement({
          ...request(missingSwap()),
          accountType: 'LIVE',
        }),
      ).toBe(false);
      expect(
        await service.backfillClosedDemoSettlement(request(missingSwap(), [broker(), broker()])),
      ).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
    });
    it('does not audit swap repair after a concurrent write wins the CAS', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      expect(await service.backfillClosedDemoSettlement(request(missingSwap()))).toBe(false);
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });

    it('preserves an existing exactly matching swap while recovering missing economics', async () => {
      const trade = baseTrade({ ...missing(), swap: '-0.12500000' });
      expect(
        await service.backfillClosedDemoSettlement(
          request(trade, [{ ...broker(), swap: '-0.125' }]),
        ),
      ).toBe(true);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ swap: '-0.12500000' }),
        expect.not.objectContaining({ swap: expect.anything() }),
      );
      expect(tradeRepo.update.mock.calls[0][1]).not.toHaveProperty('swap');
    });
    it.each(['-0.01', 'invalid'])(
      'defers recovery when stored swap %s contradicts broker evidence',
      async (swap) => {
        expect(
          await service.backfillClosedDemoSettlement(request(baseTrade({ ...missing(), swap }))),
        ).toBe(false);
        expect(tradeRepo.update).not.toHaveBeenCalled();
        expect(auditService.logInTransaction).not.toHaveBeenCalled();
      },
    );
    it('does not book settlement if the swap compare-and-set loses a race', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      expect(
        await service.backfillClosedDemoSettlement(
          request(baseTrade({ ...missing(), swap: '0.00000000' })),
        ),
      ).toBe(false);
      expect(tradeRepo.update).toHaveBeenCalledWith(
        expect.objectContaining({ swap: '0.00000000' }),
        expect.anything(),
      );
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });
    it('never writes ambiguous, incompatible or unsigned broker settlements', async () => {
      expect(
        await service.backfillClosedDemoSettlement(
          request(missing(), [broker(), { ...broker(), closePrice: '0.83297' }]),
        ),
      ).toBe(false);
      expect(
        await service.backfillClosedDemoSettlement(
          request(missing(), [{ ...broker(), commission: '1.20' }]),
        ),
      ).toBe(false);
      expect(
        await service.backfillClosedDemoSettlement({ ...request(), accountType: 'LIVE' }),
      ).toBe(false);
      expect(tradeRepo.update).not.toHaveBeenCalled();
    });
    it('reports a missing provider match without booking or publishing anything', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        expect(await service.backfillClosedDemoSettlement(request(missing(), []))).toBe(false);
        expect(warn).toHaveBeenCalledWith(
          'DEMO settlement deferred for trade trade-1: NO_EXACT_PROVIDER_POSITION',
        );
        expect(tradeRepo.update).not.toHaveBeenCalled();
        expect(auditService.logInTransaction).not.toHaveBeenCalled();
        expect(eventBus.publish).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });
    it('avoids double reconciliation after another worker wins the update', async () => {
      tradeRepo.update.mockResolvedValueOnce({ affected: 0 });
      expect(await service.backfillClosedDemoSettlement(request())).toBe(false);
      expect(auditService.logInTransaction).not.toHaveBeenCalled();
    });
  });

  // ─── Concurrency proof: state-machine validity of every mutation path ─────

  describe('machine-guard coverage', () => {
    it('every trade mutation the service performs is a legal transition', () => {
      // The mutations this service performs:
      const exercised = [
        [TradeStatus.OPEN, TradeStatus.CLOSED],
        [TradeStatus.RECONCILIATION_PENDING, TradeStatus.CLOSED],
        [TradeStatus.RECONCILIATION_PENDING, TradeStatus.OPEN],
      ] as const;
      for (const [from, to] of exercised) {
        expect(() => TradeStateMachine.assertTransition(from, to)).not.toThrow();
      }
    });

    it('recovers LIVE settlement atomically with conversion-fee metadata and rolls back on audit failure', async () => {
      const liveTrade = baseTrade({
        status: TradeStatus.CLOSED,
        instrument: 'EURGBP',
        direction: TradeDirection.BUY,
        lotSize: '0.5000',
        fillPrice: '0.83310',
        openedAt: new Date('2026-11-12T07:30:00.000Z'),
        closedAt: new Date('2026-11-12T07:44:00.000Z'),
        externalPositionId: '495062701',
        externalOrderId: '495062700',
      });
      const liveDeal = providerClosedTrade({
        externalOrderId: '495062701',
        providerAccountId: '49506270',
        instrument: 'EURGBP',
        lotSize: '0.5000',
        openPrice: '0.83310',
        closePrice: '0.83298',
        realisedPnl: '-2.88',
        commission: '-1.20',
        swap: '0.00',
        closedAt: new Date('2026-11-12T07:44:00.000Z'),
        pnlConversionFee: '-0.15',
      });
      expect(
        await service.backfillClosedSettlement({
          trade: liveTrade,
          providerDeals: [liveDeal],
          brokerId: 'pepperstone-ctrader',
          accountType: 'LIVE',
          observedAt: new Date('2026-11-12T07:45:00.000Z'),
          isolation: {
            expectedProviderAccountId: '49506270',
            expectedCurrency: 'USD',
            actualAccountCurrency: 'USD',
          },
        }),
      ).toBe(true);
      expect(auditService.logInTransaction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.TRADE_RECONCILED,
          metadata: expect.objectContaining({
            accountType: 'LIVE',
            pnlConversionFee: '-0.15',
            hasNonZeroPnlConversionFee: true,
          }),
        }),
        expect.anything(),
      );

      auditService.logInTransaction.mockRejectedValueOnce(new Error('AUDIT_INSERT_FAILED'));
      await expect(
        service.backfillClosedSettlement({
          trade: liveTrade,
          providerDeals: [liveDeal],
          brokerId: 'pepperstone-ctrader',
          accountType: 'LIVE',
          observedAt: new Date('2026-11-12T07:45:00.000Z'),
          isolation: {
            expectedProviderAccountId: '49506270',
            expectedCurrency: 'USD',
            actualAccountCurrency: 'USD',
          },
        }),
      ).rejects.toThrow('AUDIT_INSERT_FAILED');
    });
  });
});
