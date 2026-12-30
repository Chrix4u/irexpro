import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull, LessThan, Not } from 'typeorm';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { BrokerAccount } from '../../broker/entities/broker-account.entity';
import { BrokerService } from '../../broker/broker.service';
import { BrokerAdapterRegistry } from '../../broker/adapters/broker-adapter.registry';
import { BrokerAdapterError, BrokerErrorCode } from '../../broker/interfaces/broker-adapter.errors';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { AuditService } from '../../audit/audit.service';
import { DomainEventBus } from '../../events/event-bus.service';
import { DomainEventType } from '../../events/enums/domain-event-type.enum';
import { Trade, TradeDirection, TradeStatus } from '../entities/trade.entity';
import { TradeIntent } from '../entities/trade-intent.entity';
import { RiskGrant } from '../entities/risk-grant.entity';
import { AllocationService } from '../services/allocation.service';
import { Order } from '../orders/order.entity';
import { OrderKind, OrderStatus } from '../orders/order.enums';
import { OrderService } from '../orders/order.service';
import { StateReconciliationService } from './state-reconciliation.service';
import { ReconciliationPersistenceService } from './reconciliation-persistence.service';
import { ReconciliationResolutionService } from './reconciliation-resolution.service';
import { ReconciliationDiscrepancyType, ReconciliationRunStatus } from './reconciliation.enums';
import { AuditAction } from '../../../common/enums/audit-action.enum';

const TRADE_REPO = getRepositoryToken(Trade);
const ORDER_REPO = getRepositoryToken(Order);
const ACCOUNT_REPO = getRepositoryToken(BrokerAccount);

const connection = (): BrokerConnection =>
  ({
    id: 'conn-1',
    userId: 'user-1',
    brokerId: 'paper-broker',
    accountId: 'paper-account-001',
    accountType: 'DEMO',
    status: 'CONNECTED',
    // A3: usable credential lifecycle (tests override for the guard cases)
    credentialStatus: 'VERIFIED',
    encryptedCredentials: null,
    credentialIv: null,
    credentialTag: null,
    encryptionKeyId: null,
  }) as unknown as BrokerConnection;

const openTrade = (): Trade =>
  ({
    id: 'trade-1',
    userId: 'user-1',
    brokerConnectionId: 'conn-1',
    tradeIntentId: 'intent-1',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '1.0000',
    status: TradeStatus.OPEN,
    externalOrderId: 'pos-1',
    externalPositionId: null,
    openedAt: new Date('2025-01-01T00:00:00Z'),
  }) as unknown as Trade;

const pendingOrder = (): Order =>
  ({
    id: 'order-1',
    userId: 'user-1',
    brokerConnectionId: 'conn-1',
    clientOrderId: 'client-1',
    providerOrderId: 'ticket-1',
    status: OrderStatus.RECONCILIATION_PENDING,
    submittedAt: new Date('2025-01-01T00:00:00Z'),
    instrument: 'EURUSD',
    orderKind: 'LIMIT',
    requestedQuantity: '1.0000',
    filledQuantity: '0.0000',
    requestedPrice: '1.10000',
    tradeId: null,
  }) as unknown as Order;

describe('StateReconciliationService — Phase E: credential lifecycle + security model (architect corrections)', () => {
  let service: StateReconciliationService;
  let persistence: {
    createRun: jest.Mock;
    completeRun: jest.Mock;
    failRun: jest.Mock;
    persistDiscrepancies: jest.Mock;
    resolveDiscrepanciesByRef: jest.Mock;
    resolveAbsentUnknownProviderPositions: jest.Mock;
    countOpenDiscrepancies: jest.Mock;
  };
  let adapter: { setMode: jest.Mock; connect: jest.Mock; listOrders: jest.Mock };
  let encryptionService: { decrypt: jest.Mock };
  let auditService: { log: jest.Mock };

  beforeEach(async () => {
    adapter = {
      setMode: jest.fn(),
      connect: jest.fn().mockResolvedValue({ success: true, accountType: 'DEMO' }),
      listOrders: jest.fn().mockResolvedValue([]),
    };
    encryptionService = { decrypt: jest.fn().mockReturnValue({ accountId: 'acc' }) };
    persistence = {
      createRun: jest.fn().mockResolvedValue({ id: 'run-1', status: 'RUNNING' }),
      completeRun: jest.fn().mockResolvedValue(undefined),
      failRun: jest.fn().mockResolvedValue(undefined),
      persistDiscrepancies: jest.fn().mockResolvedValue({ inserted: 0, refreshed: 0, newRows: [] }),
      resolveDiscrepanciesByRef: jest.fn().mockResolvedValue([]),
      resolveAbsentUnknownProviderPositions: jest.fn().mockResolvedValue([]),
      countOpenDiscrepancies: jest.fn().mockResolvedValue(0),
    };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };

    const module = await Test.createTestingModule({
      providers: [
        StateReconciliationService,
        {
          provide: TRADE_REPO,
          useValue: { find: jest.fn().mockResolvedValue([]), createQueryBuilder: jest.fn() },
        },
        {
          provide: ORDER_REPO,
          useValue: { find: jest.fn().mockResolvedValue([]), createQueryBuilder: jest.fn() },
        },
        {
          provide: ACCOUNT_REPO,
          useValue: { findOne: jest.fn().mockResolvedValue(null), createQueryBuilder: jest.fn() },
        },
        {
          provide: BrokerService,
          useValue: {
            applyProviderAccountSnapshot: jest.fn(),
            findConnectionsByIds: jest.fn().mockResolvedValue([]),
            assertConnectionEnvironment: jest.fn().mockResolvedValue(undefined),
          },
        },
        {
          provide: BrokerAdapterRegistry,
          useValue: { getAdapterForConnection: jest.fn().mockReturnValue(adapter) },
        },
        { provide: CredentialEncryptionService, useValue: encryptionService },
        { provide: ReconciliationPersistenceService, useValue: persistence },
        {
          provide: ReconciliationResolutionService,
          useValue: {
            closeTradeFromProvider: jest.fn(),
            recoverTradeToOpen: jest.fn(),
            resolveOrderFromProviderState: jest.fn(),
          },
        },
        { provide: OrderService, useValue: {} },
        // Round 7.1 (P0-5): pre-commitment recovery deps.
        {
          provide: getRepositoryToken(TradeIntent),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(RiskGrant),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: AllocationService,
          useValue: { releaseAllocationForIntent: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: AuditService, useValue: auditService },
        { provide: DomainEventBus, useValue: { publish: jest.fn() } },
      ],
    }).compile();
    service = module.get(StateReconciliationService);
  });

  it.each(['INVALID', 'EXPIRED', 'REVOKED', undefined])(
    'A3: unusable credential lifecycle (%s) fails the run closed — adapter NEVER contacted',
    async (credentialStatus) => {
      const conn = { ...connection(), credentialStatus } as unknown as BrokerConnection;

      await service.runForConnection(conn);

      expect(adapter.connect).not.toHaveBeenCalled();
      expect(adapter.listOrders).not.toHaveBeenCalled();
      expect(encryptionService.decrypt).not.toHaveBeenCalled();
      // The run is recorded FAILED with the honest reason (never fabricated)
      expect(persistence.failRun).toHaveBeenCalledWith(
        'run-1',
        expect.stringContaining('credential lifecycle state'),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'RECONCILIATION_RUN_FAILED' }),
      );
    },
  );

  it('usable credential lifecycle proceeds to the provider read', async () => {
    await service.runForConnection(connection());
    expect(adapter.connect).toHaveBeenCalled();
  });
});

describe('StateReconciliationService', () => {
  let service: StateReconciliationService;
  let tradeRepo: {
    find: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
    manager: { query: jest.Mock };
  };
  let orderRepo: { find: jest.Mock; createQueryBuilder: jest.Mock };
  let accountRepo: { findOne: jest.Mock; createQueryBuilder: jest.Mock };
  let brokerService: {
    applyProviderAccountSnapshot: jest.Mock;
    findConnectionsByIds: jest.Mock;
    findConnectionById: jest.Mock;
    assertConnectionEnvironment: jest.Mock;
  };
  let adapterRegistry: { getAdapterForConnection: jest.Mock };
  let encryptionService: { decrypt: jest.Mock };
  let persistence: {
    createRun: jest.Mock;
    completeRun: jest.Mock;
    failRun: jest.Mock;
    persistDiscrepancies: jest.Mock;
    resolveDiscrepanciesByRef: jest.Mock;
    resolveAbsentUnknownProviderPositions: jest.Mock;
    countOpenDiscrepancies: jest.Mock;
  };
  let resolution: {
    closeTradeFromProvider: jest.Mock;
    closeTradeFromVerifiedLiveProof: jest.Mock;
    recoverTradeToOpen: jest.Mock;
    resolveOrderFromProviderState: jest.Mock;
    backfillClosedDemoSettlement: jest.Mock;
  };
  let auditService: { log: jest.Mock };
  let eventBus: { publish: jest.Mock };
  let allocationService: { releaseAllocationForIntent: jest.Mock };
  let orderService: { applyFill: jest.Mock };
  let adapter: {
    brokerId?: string;
    setMode: jest.Mock;
    connect: jest.Mock;
    listOrders: jest.Mock;
    getOpenPositions: jest.Mock;
    getAccountInfo: jest.Mock;
    getPositionById: jest.Mock;
    getClosedTrades: jest.Mock;
    getCompleteClosedTrades: jest.Mock;
    getVerifiedLiveTerminalClose: jest.Mock;
    getDemoOpeningPositionRef: jest.Mock;
    getOrderById: jest.Mock;
    modifyOrder: jest.Mock;
  };

  beforeEach(async () => {
    adapter = {
      setMode: jest.fn(),
      connect: jest.fn().mockResolvedValue({ success: true, accountType: 'DEMO' }),
      listOrders: jest.fn().mockResolvedValue([]),
      getOpenPositions: jest.fn().mockResolvedValue([]),
      getAccountInfo: jest.fn().mockResolvedValue({
        accountId: 'a',
        currency: 'USD',
        leverage: 100,
        balance: '10000.00',
        equity: '10000.00',
        margin: '0.00',
        freeMargin: '10000.00',
        marginLevel: '0.00',
      }),
      getPositionById: jest.fn().mockResolvedValue(null),
      getClosedTrades: jest.fn().mockResolvedValue([]),
      getCompleteClosedTrades: jest.fn().mockResolvedValue([]),
      getVerifiedLiveTerminalClose: jest.fn().mockResolvedValue(null),
      getDemoOpeningPositionRef: jest.fn().mockResolvedValue(null),
      getOrderById: jest.fn().mockResolvedValue(null),
      modifyOrder: jest.fn().mockResolvedValue({ success: true, status: 'FILLED' }),
    };

    tradeRepo = {
      find: jest.fn().mockResolvedValue([]),
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      }),
      manager: {
        query: jest.fn().mockResolvedValue([]),
      },
    };
    orderRepo = {
      find: jest.fn().mockResolvedValue([]),
      createQueryBuilder: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      }),
    };
    accountRepo = {
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn().mockReturnValue({
        select: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([]),
      }),
    };
    brokerService = {
      applyProviderAccountSnapshot: jest.fn().mockResolvedValue(undefined),
      assertConnectionEnvironment: jest.fn().mockResolvedValue(undefined),
      findConnectionsByIds: jest.fn().mockResolvedValue([]),
      findConnectionById: jest.fn(),
    };
    adapterRegistry = { getAdapterForConnection: jest.fn().mockReturnValue(adapter) };
    encryptionService = { decrypt: jest.fn() };
    persistence = {
      createRun: jest
        .fn()
        .mockResolvedValue({ id: 'run-1', status: ReconciliationRunStatus.RUNNING }),
      completeRun: jest.fn().mockResolvedValue(undefined),
      failRun: jest.fn().mockResolvedValue(undefined),
      persistDiscrepancies: jest.fn().mockResolvedValue({ inserted: 0, refreshed: 0, newRows: [] }),
      resolveDiscrepanciesByRef: jest.fn().mockResolvedValue([]),
      resolveAbsentUnknownProviderPositions: jest.fn().mockResolvedValue([]),
      countOpenDiscrepancies: jest.fn().mockResolvedValue(0),
    };
    resolution = {
      closeTradeFromProvider: jest.fn().mockResolvedValue(true),
      closeTradeFromVerifiedLiveProof: jest.fn().mockResolvedValue(false),
      recoverTradeToOpen: jest.fn().mockResolvedValue(true),
      resolveOrderFromProviderState: jest.fn().mockResolvedValue(false),
      backfillClosedDemoSettlement: jest.fn().mockResolvedValue(true),
    };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };
    eventBus = { publish: jest.fn() };
    allocationService = { releaseAllocationForIntent: jest.fn().mockResolvedValue(undefined) };
    orderService = { applyFill: jest.fn().mockResolvedValue(null) };

    const module = await Test.createTestingModule({
      providers: [
        StateReconciliationService,
        { provide: TRADE_REPO, useValue: tradeRepo },
        { provide: ORDER_REPO, useValue: orderRepo },
        { provide: ACCOUNT_REPO, useValue: accountRepo },
        { provide: BrokerService, useValue: brokerService },
        { provide: BrokerAdapterRegistry, useValue: adapterRegistry },
        { provide: CredentialEncryptionService, useValue: encryptionService },
        { provide: ReconciliationPersistenceService, useValue: persistence },
        { provide: ReconciliationResolutionService, useValue: resolution },
        { provide: OrderService, useValue: orderService },
        // Round 7.1 (P0-5): pre-commitment recovery deps.
        {
          provide: getRepositoryToken(TradeIntent),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: getRepositoryToken(RiskGrant),
          useValue: { findOne: jest.fn().mockResolvedValue(null) },
        },
        {
          provide: AllocationService,
          useValue: allocationService,
        },
        { provide: AuditService, useValue: auditService },
        { provide: DomainEventBus, useValue: eventBus },
      ],
    }).compile();

    service = module.get(StateReconciliationService);
  });

  it('starts a MetaAPI reconciliation cooldown after a provider quota failure', async () => {
    const metaConnection = {
      ...connection(),
      brokerId: 'metatrader5',
      accountId: 'meta-account-1',
    } as unknown as BrokerConnection;
    adapter.connect.mockRejectedValueOnce(
      new Error('The API allows 180000 cpu credits per 1h to avoid overloading our servers'),
    );

    const outcome = await service.runForConnection(metaConnection);
    const cooldownUntil = service.getProviderQuotaCooldownUntil(metaConnection.id);

    expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
    expect(cooldownUntil).toBeInstanceOf(Date);
    expect(cooldownUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(persistence.failRun).toHaveBeenCalledWith(
      'run-1',
      expect.stringContaining('cpu credits'),
    );
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.RECONCILIATION_RUN_FAILED,
        severity: 'WARNING',
        metadata: expect.objectContaining({
          providerQuotaCooldownUntil: expect.any(String),
        }),
      }),
    );
  });

  it('starts a MetaAPI reconciliation cooldown when account deployment is blocked pending provider top-up', async () => {
    const metaConnection = {
      ...connection(),
      brokerId: 'metatrader5',
      accountId: 'meta-account-1',
    } as unknown as BrokerConnection;
    adapter.connect.mockRejectedValueOnce(
      new Error('To allow trading account deployment please top up your account.'),
    );

    const outcome = await service.runForConnection(metaConnection);
    const cooldownUntil = service.getProviderQuotaCooldownUntil(metaConnection.id);

    expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
    expect(cooldownUntil).toBeInstanceOf(Date);
    expect(cooldownUntil!.getTime()).toBeGreaterThan(Date.now());
    expect(persistence.failRun).toHaveBeenCalledWith(
      'run-1',
      expect.stringContaining('top up your account'),
    );
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.RECONCILIATION_RUN_FAILED,
        severity: 'WARNING',
        metadata: expect.objectContaining({
          providerQuotaCooldownUntil: expect.any(String),
        }),
      }),
    );
  });

  it.each([
    { distinct: false, reject: false, unsettled: false },
    { distinct: true, reject: false, unsettled: false },
    { distinct: true, reject: true, unsettled: false },
    { distinct: true, reject: false, unsettled: true },
  ])(
    'Pepperstone DEMO closed-order recovery records proof outcome ($distinct, $reject, $unsettled)',
    async ({ distinct, reject, unsettled }) => {
      const previous = process.env.VPS_FOREX_SCANNER_USER_ID;
      process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
      try {
        const now = Date.now();
        const opened = new Date(now - 10 * 60_000);
        const sent = new Date(now - 2 * 60_000 - 1000);
        const closed = new Date(now - 2 * 60_000);
        const terminal = {
          ...openTrade(),
          id: 'closed-trade-1',
          status: TradeStatus.CLOSED,
          instrument: 'USDCAD',
          direction: TradeDirection.SELL,
          openedAt: opened,
          closedAt: closed,
          externalOrderId: '8422910',
          fillPrice: '1.43798',
          lotSize: '2.8000',
          exitPrice: unsettled ? null : '1.43767000',
          realisedPnl: unsettled ? null : '60.38000000',
          commission: unsettled ? null : '-8.40',
        };
        const orphan = {
          ...pendingOrder(),
          id: 'close-order-1',
          tradeId: 'closed-trade-1',
          providerOrderId: null,
          orderKind: 'MARKET',
          instrument: 'USDCAD',
          direction: TradeDirection.BUY,
          requestedQuantity: '2.8000',
          filledQuantity: '0.0000',
          avgFillPrice: null,
          createdAt: new Date(sent.getTime() - 75),
          submittedAt: sent,
        };
        const deal = {
          externalOrderId: distinct ? '9422910' : '8422910',
          instrument: 'USDCAD',
          direction: 'BUY',
          lotSize: '2.8',
          openPrice: '1.43798',
          closePrice: '1.43767',
          stopLoss: '0',
          takeProfit: '0',
          realisedPnl: '60.38',
          openedAt: closed,
          // A later broker close can prove settlement without proving attribution.
          closedAt: unsettled ? new Date(closed.getTime() + 60_000) : closed,
          commission: '-8.40',
          swap: '0',
          closeReason: 'UNKNOWN',
          providerDealId: '6860122',
          providerNativeOrderId: '7695022',
        };
        const linked = {
          ...pendingOrder(),
          tradeId: terminal.id,
          providerOrderId: terminal.externalOrderId,
          providerPositionId: '9422910',
          orderKind: OrderKind.MARKET,
          status: OrderStatus.FILLED,
          instrument: terminal.instrument,
          direction: terminal.direction,
          filledQuantity: terminal.lotSize,
          avgFillPrice: terminal.fillPrice,
        };
        orderRepo.find.mockResolvedValueOnce([orphan]).mockResolvedValue(distinct ? [linked] : []);
        tradeRepo.findOne.mockResolvedValue(terminal);
        if (unsettled) {
          tradeRepo.findOne.mockResolvedValueOnce(terminal).mockResolvedValueOnce({
            ...terminal,
            exitPrice: deal.closePrice,
            realisedPnl: deal.realisedPnl,
            commission: deal.commission,
            swap: deal.swap,
          });
        }
        adapter.getClosedTrades.mockResolvedValue(reject ? [] : [deal]);
        orderService.applyFill.mockResolvedValue({ ...orphan, status: OrderStatus.FILLED });
        await service.runForConnection({
          ...connection(),
          brokerId: 'pepperstone-ctrader',
        } as BrokerConnection);
        expect(tradeRepo.findOne).toHaveBeenCalledWith({
          where: expect.objectContaining({
            id: 'closed-trade-1',
            status: TradeStatus.CLOSED,
          }),
        });
        expect(adapter.getClosedTrades).toHaveBeenCalledWith(
          new Date(opened.getTime() - 60_000),
          expect.any(Date),
        );
        expect(persistence.completeRun).toHaveBeenCalledWith(
          'run-1',
          expect.objectContaining({
            metadata: expect.objectContaining({
              demoCloseRecovery: {
                recent: {
                  selected: 1,
                  outcomes: reject
                    ? { PROVIDER_DEAL_ABSENT: 1 }
                    : unsettled
                      ? { EXACT_BROKER_CLOSE_DEAL_ECONOMICS_MISMATCH: 1 }
                      : { FILLED_WITH_PROOF: 1 },
                },
                aged: { selected: 0, outcomes: {} },
              },
            }),
          }),
        );
        if (unsettled) {
          expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledWith(
            expect.objectContaining({
              trade: expect.objectContaining({
                externalPositionId: '9422910',
                realisedPnl: null,
                exitPrice: null,
                closedAt: closed,
              }),
              providerDeals: [deal],
            }),
          );
        }
        if (reject || unsettled) {
          expect(orderService.applyFill).not.toHaveBeenCalled();
          expect(adapter.modifyOrder).not.toHaveBeenCalled();
          return;
        }
        expect(orderService.applyFill).toHaveBeenCalledTimes(1);
        expect(orderService.applyFill).toHaveBeenCalledWith(
          'close-order-1',
          {
            quantity: '2.8000',
            price: '1.43767',
            // Closing-order identity, three separate native ids from the proof:
            // the native ORDER id (deal.orderId), the POSITION id and the DEAL id.
            providerOrderId: '7695022',
            providerPositionId: distinct ? '9422910' : '8422910',
            providerDealId: '6860122',
          },
          // Deal-grade delivery (native deal id present): deduplicated by the
          // ledger, never fenced.
          {},
        );
        expect(terminal.externalPositionId).toBeNull();
        expect(adapter.modifyOrder).not.toHaveBeenCalled();
        expect(persistence.resolveDiscrepanciesByRef).toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
        else process.env.VPS_FOREX_SCANNER_USER_ID = previous;
      }
    },
  );

  it.each(['verified', 'missing-deal', 'competing-entry', 'still-open'] as const)(
    'acknowledged DEMO entry recovery uses full position evidence (%s)',
    async (scenario) => {
      const previous = process.env.VPS_FOREX_SCANNER_USER_ID;
      process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
      try {
        const opened = new Date(Date.now() - 10 * 60_000);
        const closed = new Date(Date.now() - 5 * 60_000);
        const terminal = {
          ...openTrade(),
          status: TradeStatus.CLOSED,
          externalOrderId: null,
          externalPositionId: '123456',
          openedAt: opened,
          closedAt: closed,
          fillPrice: '1.10000',
          exitPrice: '1.10100',
          realisedPnl: '100',
          commission: '-6',
          swap: '0',
        };
        const orphan = {
          ...pendingOrder(),
          tradeId: terminal.id,
          orderKind: OrderKind.MARKET,
          status: OrderStatus.ACKNOWLEDGED,
          providerOrderId: null,
          avgFillPrice: null,
          direction: TradeDirection.BUY,
          createdAt: new Date(opened.getTime() - 13_000),
          submittedAt: new Date(opened.getTime() - 12_000),
        };
        const deal = {
          externalOrderId: terminal.externalPositionId,
          instrument: terminal.instrument,
          direction: 'SELL',
          lotSize: '1',
          openPrice: terminal.fillPrice,
          closePrice: terminal.exitPrice,
          realisedPnl: terminal.realisedPnl,
          commission: terminal.commission,
          swap: terminal.swap,
          openedAt: closed,
          closedAt: closed,
          providerDealId: '222222',
          providerNativeOrderId: '333333',
        };
        orderRepo.find
          .mockResolvedValueOnce([orphan])
          .mockResolvedValue(
            scenario === 'competing-entry'
              ? [orphan, { ...orphan, id: 'other-entry', status: OrderStatus.FILLED }]
              : [orphan],
          );
        tradeRepo.findOne.mockResolvedValue(terminal);
        adapter.getCompleteClosedTrades.mockResolvedValue(
          scenario === 'missing-deal' ? [] : [deal],
        );
        if (scenario === 'still-open') {
          adapter.getOpenPositions.mockResolvedValue([{ externalOrderId: '123456' }]);
        }
        orderService.applyFill.mockResolvedValue({ ...orphan, status: OrderStatus.FILLED });
        await service.runForConnection({
          ...connection(),
          brokerId: 'pepperstone-ctrader',
        } as BrokerConnection);
        if (scenario === 'verified') {
          expect(orderService.applyFill).toHaveBeenCalledTimes(1);
          expect(orderService.applyFill).toHaveBeenCalledWith(
            orphan.id,
            {
              quantity: '1.0000',
              price: terminal.fillPrice,
              providerOrderId: null,
              providerPositionId: '123456',
              providerDealId: null,
            },
            { expectedFilledQuantity: '0.0000' },
          );
        } else {
          expect(orderService.applyFill).not.toHaveBeenCalled();
        }
        expect(adapter.modifyOrder).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
        else process.env.VPS_FOREX_SCANNER_USER_ID = previous;
      }
    },
  );

  it.each(['provider-order', 'stored', 'native-opening'] as const)(
    'aged cTrader DEMO close-order recovery converges a two-week-old stranded order (identity source=%s)',
    async (source) => {
      const distinct = source === 'stored';
      const previous = process.env.VPS_FOREX_SCANNER_USER_ID;
      delete process.env.VPS_FOREX_SCANNER_USER_ID; // aged sweep must not need it
      try {
        const now = Date.now();
        const opened = new Date(now - 14 * 86400_000 - 3600_000);
        const sent = new Date(now - 14 * 86400_000);
        const closed = new Date(now - 14 * 86400_000 + 1000);
        const terminal = {
          ...openTrade(),
          id: 'aged-trade-1',
          status: TradeStatus.CLOSED,
          instrument: 'EURUSD',
          direction: TradeDirection.SELL,
          openedAt: opened,
          closedAt: closed,
          externalOrderId: '8422910',
          fillPrice: '1.43798',
          lotSize: '2.8000',
          exitPrice: '1.43767000',
          realisedPnl: '60.38000000',
          commission: '-8.40',
          swap: '0',
        };
        const orphan = {
          ...pendingOrder(),
          id: 'aged-close-order-1',
          tradeId: 'aged-trade-1',
          providerOrderId: null,
          orderKind: 'MARKET',
          instrument: 'EURUSD',
          direction: TradeDirection.BUY,
          requestedQuantity: '2.8000',
          filledQuantity: '0.0000',
          avgFillPrice: null,
          createdAt: new Date(sent.getTime() - 75),
          submittedAt: sent,
        };
        const deal = {
          externalOrderId: distinct ? '9422910' : '9522910',
          instrument: 'EURUSD',
          direction: 'BUY',
          lotSize: '2.8',
          openPrice: '1.43798',
          closePrice: '1.43767',
          stopLoss: '0',
          takeProfit: '0',
          realisedPnl: '60.38',
          openedAt: closed,
          closedAt: closed,
          commission: '-8.40',
          swap: '0',
          closeReason: 'UNKNOWN',
          providerDealId: '6860122',
          providerNativeOrderId: '7695022',
        };
        const linked = {
          ...pendingOrder(),
          tradeId: terminal.id,
          providerOrderId: terminal.externalOrderId,
          providerPositionId: '9422910',
          orderKind: OrderKind.MARKET,
          status: OrderStatus.FILLED,
          instrument: terminal.instrument,
          direction: terminal.direction,
          filledQuantity: terminal.lotSize,
          avgFillPrice: terminal.fillPrice,
        };
        orderRepo.find.mockResolvedValueOnce([orphan]).mockResolvedValue(distinct ? [linked] : []);
        tradeRepo.find.mockResolvedValue([]);
        tradeRepo.findOne.mockResolvedValue(terminal);
        adapter.getOrderById.mockResolvedValue(
          source === 'native-opening'
            ? null
            : {
                providerOrderId: terminal.externalOrderId,
                providerPositionId: '9522910',
                status: 'FILLED',
                instrument: terminal.instrument,
                direction: terminal.direction,
                filledQuantity: terminal.lotSize,
                avgFillPrice: terminal.fillPrice,
              },
        );
        if (source === 'native-opening')
          adapter.getDemoOpeningPositionRef.mockResolvedValue(deal.externalOrderId);
        adapter.getCompleteClosedTrades.mockResolvedValue([deal]);
        orderService.applyFill.mockResolvedValue({ ...orphan, status: OrderStatus.FILLED });
        await service.runForConnection({
          ...connection(),
          brokerId: 'ctrader',
        } as BrokerConnection);
        expect(adapter.getCompleteClosedTrades).toHaveBeenCalledWith(
          new Date(opened.getTime() - 60_000),
          expect.any(Date),
        );
        if (source === 'native-opening')
          expect(adapter.getDemoOpeningPositionRef).toHaveBeenCalledWith(
            expect.objectContaining({
              reference: terminal.externalOrderId,
              lotSize: terminal.lotSize,
              fillPrice: terminal.fillPrice,
            }),
          );
        if (distinct) expect(adapter.getOrderById).not.toHaveBeenCalled();
        else expect(adapter.getOrderById).toHaveBeenCalledWith(terminal.externalOrderId);
        expect(orderService.applyFill).toHaveBeenCalledTimes(1);
        expect(orderService.applyFill).toHaveBeenCalledWith(
          'aged-close-order-1',
          {
            quantity: '2.8000',
            price: '1.43767',
            // Closing-order identity, three separate native ids from the proof.
            providerOrderId: '7695022',
            providerPositionId: distinct ? '9422910' : '9522910',
            providerDealId: '6860122',
          },
          // Deal-grade delivery (native deal id present): deduplicated by the
          // ledger, never fenced.
          {},
        );
        expect(terminal.externalPositionId).toBeNull();
        orderService.applyFill.mockClear();
        adapter.getCompleteClosedTrades.mockResolvedValue([{ ...deal, commission: '-8.41' }]);
        orderRepo.find.mockResolvedValueOnce([orphan]).mockResolvedValue(distinct ? [linked] : []);
        await service.runForConnection({
          ...connection(),
          brokerId: 'ctrader',
        } as BrokerConnection);
        expect(orderService.applyFill).not.toHaveBeenCalled();
        expect(adapter.modifyOrder).not.toHaveBeenCalled();
      } finally {
        if (previous === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
        else process.env.VPS_FOREX_SCANNER_USER_ID = previous;
      }
    },
  );

  it('aged cTrader DEMO recovery leaves the order pending when the deal evidence mismatches', async () => {
    const previous = process.env.VPS_FOREX_SCANNER_USER_ID;
    delete process.env.VPS_FOREX_SCANNER_USER_ID;
    try {
      const now = Date.now();
      const opened = new Date(now - 14 * 86400_000 - 3600_000);
      const sent = new Date(now - 14 * 86400_000);
      const closed = new Date(now - 14 * 86400_000 + 1000);
      const terminal = {
        ...openTrade(),
        id: 'aged-trade-2',
        status: TradeStatus.CLOSED,
        instrument: 'EURUSD',
        direction: TradeDirection.SELL,
        openedAt: opened,
        closedAt: closed,
        externalOrderId: '8422911',
        lotSize: '2.8000',
        exitPrice: '1.43767000',
        realisedPnl: '60.38000000',
      };
      const orphan = {
        ...pendingOrder(),
        id: 'aged-close-order-2',
        tradeId: 'aged-trade-2',
        providerOrderId: null,
        orderKind: 'MARKET',
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        requestedQuantity: '2.8000',
        filledQuantity: '0.0000',
        avgFillPrice: null,
        createdAt: new Date(sent.getTime() - 75),
        submittedAt: sent,
      };
      const deal = {
        externalOrderId: '8422911',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '2.8',
        openPrice: '1.43798',
        closePrice: '1.43768', // one pip off the trade's recorded exit
        stopLoss: '0',
        takeProfit: '0',
        realisedPnl: '60.38',
        openedAt: closed,
        closedAt: closed,
        commission: '-8.40',
        swap: '0',
        closeReason: 'UNKNOWN',
      };
      orderRepo.find.mockResolvedValue([orphan]);
      tradeRepo.find.mockResolvedValue([]);
      tradeRepo.findOne.mockResolvedValue(terminal);
      adapter.getCompleteClosedTrades.mockResolvedValue([deal]);
      await service.runForConnection({
        ...connection(),
        brokerId: 'ctrader',
      } as BrokerConnection);
      expect(adapter.getOrderById).toHaveBeenCalledWith(terminal.externalOrderId);
      expect(adapter.getCompleteClosedTrades).not.toHaveBeenCalled();
      expect(orderService.applyFill).not.toHaveBeenCalled();

      // A proven position still cannot authorize a mismatched closing deal.
      adapter.getOrderById.mockResolvedValue({
        providerOrderId: terminal.externalOrderId,
        providerPositionId: deal.externalOrderId,
        status: 'FILLED',
        instrument: terminal.instrument,
        direction: terminal.direction,
        filledQuantity: terminal.lotSize,
        avgFillPrice: terminal.fillPrice,
      });
      await service.runForConnection({
        ...connection(),
        brokerId: 'ctrader',
      } as BrokerConnection);
      expect(adapter.getCompleteClosedTrades).toHaveBeenCalled();
      expect(orderService.applyFill).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = previous;
    }
  });

  it('backs off only the aged DEMO batch after a typed throttle and preserves warning status', async () => {
    const previous = process.env.VPS_FOREX_SCANNER_USER_ID;
    delete process.env.VPS_FOREX_SCANNER_USER_ID;
    const clock = jest.spyOn(Date, 'now');
    const now = Date.now();
    clock.mockReturnValue(now);
    try {
      const opened = new Date(now - 14 * 86_400_000 - 3600_000);
      const closed = new Date(now - 14 * 86_400_000);
      const terminal = {
        ...openTrade(),
        id: 'old-trade',
        status: TradeStatus.CLOSED,
        openedAt: opened,
        closedAt: closed,
        externalPositionId: '123456',
        lotSize: '1.0000',
        exitPrice: '1.10000',
        realisedPnl: '1.00',
        commission: '0',
        swap: '0',
      };
      const orphan = {
        ...pendingOrder(),
        id: 'aged-a',
        tradeId: 'old-trade',
        providerOrderId: null,
        orderKind: OrderKind.MARKET,
        avgFillPrice: null,
        createdAt: closed,
        submittedAt: closed,
      };
      const second = { ...orphan, id: 'aged-b', tradeId: 'old-trade-2' };
      orderRepo.find.mockResolvedValue([orphan, second]);
      tradeRepo.find.mockResolvedValue([]);
      tradeRepo.findOne.mockResolvedValue(terminal);
      adapter.getCompleteClosedTrades.mockRejectedValue(
        new BrokerAdapterError(BrokerErrorCode.RATE_LIMITED, 'Synthetic throttle'),
      );
      const conn = { ...connection(), brokerId: 'ctrader' } as BrokerConnection;
      const first = await service.runForConnection(conn);
      expect(first.status).toBe(ReconciliationRunStatus.COMPLETED_WITH_WARNINGS);
      expect(adapter.getCompleteClosedTrades).toHaveBeenCalledTimes(1);
      expect(orderService.applyFill).not.toHaveBeenCalled();
      const secondRun = await service.runForConnection(conn);
      expect(secondRun.status).toBe(ReconciliationRunStatus.COMPLETED_WITH_WARNINGS);
      expect(adapter.getCompleteClosedTrades).toHaveBeenCalledTimes(1);
      expect(adapter.getOpenPositions).toHaveBeenCalledTimes(2);
      expect(persistence.completeRun).toHaveBeenLastCalledWith(
        'run-1',
        expect.objectContaining({
          metadata: expect.objectContaining({
            demoCloseRecovery: expect.objectContaining({
              aged: { selected: 0, outcomes: { PROVIDER_RATE_LIMIT_BACKOFF: 1 } },
            }),
          }),
        }),
      );
      expect(orderService.applyFill).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
      if (previous === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = previous;
    }
  });

  describe('runForConnection — clean state', () => {
    it('completes with COMPLETED status and zero discrepancies', async () => {
      // Provider and internal agree: one position each.
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getOpenPositions.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          instrument: 'EURUSD',
          direction: 'BUY',
          lotSize: '1.0000',
          openPrice: '1.10000',
          currentPrice: '1.10500',
          stopLoss: '0',
          takeProfit: '0',
          unrealisedPnl: '0.00',
          openedAt: new Date(),
          commission: '0.00',
          swap: '0.00',
        },
      ]);
      adapter.getPositionById.mockResolvedValue({
        externalOrderId: 'pos-1',
      });

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.COMPLETED);
      expect(outcome.discrepanciesDetected).toBe(0);
      expect(persistence.completeRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({ status: ReconciliationRunStatus.COMPLETED }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.RECONCILIATION_RUN_COMPLETED,
        'user-1',
        expect.objectContaining({ runId: 'run-1', status: 'COMPLETED' }),
      );
    });

    it('resolves stale provider-only position alerts only after a successful complete provider snapshot', async () => {
      adapter.getOpenPositions.mockResolvedValue([
        {
          externalOrderId: 'current-provider-position',
          instrument: 'EURUSD',
          direction: 'BUY',
          lotSize: '1.0000',
          openPrice: '1.10000',
          currentPrice: '1.10500',
          stopLoss: '0',
          takeProfit: '0',
          unrealisedPnl: '0.00',
          openedAt: new Date(),
          commission: '0.00',
          swap: '0.00',
        },
      ]);
      persistence.resolveAbsentUnknownProviderPositions.mockResolvedValue([
        {
          id: 'stale-disc-1',
          type: ReconciliationDiscrepancyType.UNKNOWN_PROVIDER_POSITION,
          internalRefId: null,
          providerRef: 'old-provider-position',
        },
      ]);

      await service.runForConnection(connection());

      expect(persistence.resolveAbsentUnknownProviderPositions).toHaveBeenCalledWith(
        'conn-1',
        ['current-provider-position'],
        expect.any(Date),
      );
      expect(persistence.completeRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          counters: expect.objectContaining({ discrepanciesAutoResolved: 1 }),
        }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.RECONCILIATION_DISCREPANCY_RESOLVED,
        'user-1',
        expect.objectContaining({
          discrepancyId: 'stale-disc-1',
          type: ReconciliationDiscrepancyType.UNKNOWN_PROVIDER_POSITION,
          providerRef: 'old-provider-position',
        }),
      );
    });

    it('never decrypts when no stored credential blob (paper path)', async () => {
      let receivedAtCall: Record<string, unknown> | null = null;
      adapter.connect.mockImplementation(async (c: Record<string, unknown>) => {
        receivedAtCall = { ...c }; // snapshot at call time (zeroing mutates after)
        return { success: true };
      });

      await service.runForConnection(connection());

      expect(encryptionService.decrypt).not.toHaveBeenCalled();
      expect(receivedAtCall).toMatchObject({ accountId: 'paper-account-001' });
    });

    it('connects with decrypted credentials and zeroes them after use', async () => {
      const conn = connection();
      (conn as unknown as Record<string, unknown>).encryptedCredentials = 'ct';
      (conn as unknown as Record<string, unknown>).credentialIv = 'iv';
      (conn as unknown as Record<string, unknown>).credentialTag = 'tag';
      (conn as unknown as Record<string, unknown>).encryptionKeyId = 'key';
      encryptionService.decrypt.mockReturnValue({ accountId: 'meta-uuid', apiKey: 'SECRET' });

      let receivedAtCall: Record<string, unknown> | null = null;
      const receivedRef: Record<string, unknown>[] = [];
      adapter.connect.mockImplementation(async (c: Record<string, unknown>) => {
        receivedAtCall = { ...c }; // snapshot at call time
        receivedRef.push(c); // same reference the service zeroed afterwards
        return { success: true };
      });

      await service.runForConnection(conn);

      expect(encryptionService.decrypt).toHaveBeenCalled();
      expect(receivedAtCall).toMatchObject({ accountId: 'meta-uuid' });
      // The SAME object the adapter received is zeroed after use — secrets
      // never linger in memory.
      expect(receivedRef[0].apiKey).toBeNull();
      expect(receivedRef[0].accountId).toBeNull();
    });

    it('syncs the account snapshot from provider truth (full field set)', async () => {
      const conn = { ...connection(), credentialGeneration: 7 };
      await service.runForConnection(conn);
      expect(brokerService.applyProviderAccountSnapshot).toHaveBeenCalledWith(
        'conn-1',
        expect.objectContaining({ balance: '10000.00', marginLevel: '0.00' }),
        0,
        expect.any(Date),
        [],
        { userId: conn.userId, credentialGeneration: 7 },
      );
    });
  });

  describe('late closed-DEMO settlement recovery', () => {
    it('fetches closed provider deals even with no OPEN trades, and invokes a uniquely proof-gated repair', async () => {
      const lateClosed = {
        ...openTrade(),
        id: 'closed-usdchf-1',
        status: TradeStatus.CLOSED,
        instrument: 'USDCHF',
        lotSize: '0.2000',
        fillPrice: '0.83310000',
        externalOrderId: '261975747',
        openedAt: new Date('2026-11-12T05:07:33Z'),
        closedAt: new Date('2026-11-12T05:37:02Z'),
        realisedPnl: null,
        commission: null,
        exitPrice: null,
      } as Trade;
      const provider = {
        externalOrderId: '261975747',
        instrument: 'USD/CHF',
        direction: 'SELL',
        lotSize: '0.2',
        openPrice: '0.8331',
        closePrice: '0.83298',
        realisedPnl: '-2.88',
        commission: '-1.20',
        swap: '0.00',
        closedAt: new Date('2026-11-12T05:37:03Z'),
      };
      tradeRepo.find
        .mockResolvedValueOnce([]) // currently open/unresolved
        .mockResolvedValueOnce([lateClosed]) // CLOSED but unsettled
        .mockResolvedValueOnce([]); // next sweep, no open trades
      adapter.getClosedTrades.mockResolvedValue([provider]);
      const conn = {
        ...connection(),
        brokerId: 'pepperstone-ctrader',
        encryptedCredentials: 'encrypted-test',
        credentialIv: 'iv-test',
        credentialTag: 'tag-test',
      } as BrokerConnection;
      encryptionService.decrypt.mockReturnValue({ accountId: 'demo-2026' });
      await service.runForConnection(conn);
      expect(adapter.getClosedTrades).toHaveBeenCalledWith(lateClosed.openedAt, expect.any(Date));
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledWith(
        expect.objectContaining({
          trade: expect.objectContaining({ id: 'closed-usdchf-1' }),
          brokerId: 'pepperstone-ctrader',
          accountType: 'DEMO',
          providerDeals: [provider],
        }),
      );
      adapter.getClosedTrades.mockClear();
      await service.runForConnection(conn);
      expect(adapter.getClosedTrades).not.toHaveBeenCalled();
    });

    it('uses authenticated filled order to prove a different closing position id', async () => {
      const lateClosed = {
        ...openTrade(),
        id: 'settlement-only-order-ref',
        status: TradeStatus.CLOSED,
        instrument: 'USDCHF',
        direction: 'BUY',
        externalOrderId: '261975747',
        externalPositionId: null,
        fillPrice: '0.8331',
        lotSize: '0.2000',
        openedAt: new Date('2026-11-12T05:07:33Z'),
        closedAt: new Date('2026-11-12T05:37:02Z'),
        realisedPnl: null,
        commission: null,
        exitPrice: null,
      } as Trade;
      tradeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([lateClosed]);
      const deal = {
        externalOrderId: '28202855',
        instrument: 'USDCHF',
        direction: 'SELL',
        lotSize: '0.2',
        openPrice: '0.8331',
        closePrice: '0.8329',
        realisedPnl: '-2.88',
        commission: '-1.20',
        swap: '0',
        closedAt: new Date('2026-11-12T05:37:03Z'),
      };
      adapter.getClosedTrades.mockResolvedValue([deal]);
      adapter.getOrderById.mockResolvedValue({
        providerOrderId: '261975747',
        providerPositionId: '28202855',
        status: 'FILLED',
        instrument: 'USDCHF',
        direction: 'BUY',
        filledQuantity: '0.2',
        avgFillPrice: '0.8331',
      });
      const conn = {
        ...connection(),
        brokerId: 'pepperstone-ctrader',
        encryptedCredentials: 'encrypted',
        credentialIv: 'iv',
        credentialTag: 'tag',
      } as BrokerConnection;
      encryptionService.decrypt.mockReturnValue({ accountId: 'demo-id' });
      await service.runForConnection(conn);
      expect(adapter.getOrderById).toHaveBeenCalledWith('261975747');
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledWith(
        expect.objectContaining({
          trade: expect.objectContaining({
            id: 'settlement-only-order-ref',
            externalOrderId: '261975747',
            externalPositionId: '28202855',
          }),
          providerDeals: [deal],
        }),
      );
    });

    it.each(['exact', 'wrong-owner', 'wrong-price', 'duplicate'])(
      'uses only the unique verified durable entry-order position link (%s)',
      async (variant) => {
        const lateClosed = {
          ...openTrade(),
          status: TradeStatus.CLOSED,
          externalOrderId: '123456',
          externalPositionId: null,
          fillPrice: '1.09766000',
          lotSize: '3.4400',
          openedAt: new Date('2026-11-25T23:20:22Z'),
          closedAt: new Date('2026-11-25T23:21:07Z'),
          realisedPnl: null,
          commission: null,
          exitPrice: null,
        } as Trade;
        const linked = {
          ...pendingOrder(),
          tradeId: lateClosed.id,
          providerOrderId: '123456',
          providerPositionId: '654321',
          orderKind: OrderKind.MARKET,
          status: OrderStatus.FILLED,
          instrument: lateClosed.instrument,
          direction: TradeDirection.BUY,
          filledQuantity: '3.4400',
          avgFillPrice: '1.09766',
          ...(variant === 'wrong-owner' ? { userId: 'other-user' } : {}),
          ...(variant === 'wrong-price' ? { avgFillPrice: '1.09767' } : {}),
        } as Order;
        const deal = {
          externalOrderId: '654321',
          instrument: 'EURUSD',
          direction: 'SELL',
          lotSize: '3.44',
          openPrice: '1.09766',
          closePrice: '1.09713',
          realisedPnl: '-182.32',
          commission: '-20.64',
          swap: '0',
          closedAt: lateClosed.closedAt,
        };
        tradeRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([lateClosed]);
        orderRepo.find
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce(variant === 'duplicate' ? [linked, linked] : [linked]);
        adapter.getClosedTrades.mockResolvedValue([deal]);
        const conn = {
          ...connection(),
          brokerId: 'pepperstone-ctrader',
          encryptedCredentials: 'encrypted',
          credentialIv: 'iv',
          credentialTag: 'tag',
        } as BrokerConnection;
        encryptionService.decrypt.mockReturnValue({ accountId: 'demo-id' });
        await service.runForConnection(conn);
        expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledWith(
          expect.objectContaining({
            trade: expect.objectContaining({
              externalPositionId: variant === 'exact' ? '654321' : null,
            }),
            providerDeals: [deal],
          }),
        );
        if (variant === 'exact') {
          expect(adapter.getOrderById).not.toHaveBeenCalled();
        } else {
          expect(adapter.getOrderById).toHaveBeenCalledWith('123456');
        }
        expect(lateClosed.externalPositionId).toBeNull();
      },
    );

    it('rotates persistent incomplete settlements without changing scope or the ten-row budget', async () => {
      const now = Date.now();
      const rows = Array.from({ length: 11 }, (_, i) => ({
        ...openTrade(),
        id: `00000000-0000-4000-8000-${String(20 - i).padStart(12, '0')}`,
        status: TradeStatus.CLOSED,
        externalPositionId: String(10000 + i),
        externalOrderId: String(20000 + i),
        openedAt: new Date(now - 120_000),
        closedAt: new Date(now - 60_000),
      }));
      const firstPage = rows.slice(0, 10);
      const secondPage = rows.slice(10);
      tradeRepo.find
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(firstPage)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(secondPage)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(firstPage);
      resolution.backfillClosedDemoSettlement.mockResolvedValue(false);
      const conn = {
        ...connection(),
        brokerId: 'pepperstone-ctrader',
        encryptedCredentials: 'encrypted-test',
        credentialIv: 'iv-test',
        credentialTag: 'tag-test',
      } as BrokerConnection;
      encryptionService.decrypt.mockReturnValue({ accountId: 'demo-test' });
      const where = (cursor?: string) => {
        const scope = {
          brokerConnectionId: conn.id,
          userId: conn.userId,
          status: TradeStatus.CLOSED,
          closedAt: expect.anything(),
          ...(cursor ? { id: LessThan(cursor) } : {}),
        };
        return {
          where: [
            { ...scope, realisedPnl: IsNull(), commission: IsNull(), exitPrice: IsNull() },
            ...(['realisedPnl', 'commission', 'swap', 'exitPrice'] as const).map((field) => ({
              ...scope,
              externalPositionId: Not(IsNull()),
              [field]: IsNull(),
            })),
          ],
          order: { id: 'DESC' },
          take: 10,
        };
      };
      await service.runForConnection(conn);
      expect(tradeRepo.find).toHaveBeenNthCalledWith(2, where());
      expect(tradeRepo.find.mock.calls[1][0].where[0].closedAt.type).toBe('moreThan');
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledTimes(10);
      service['closedEconomicsLookupAtByConnection'].delete(conn.id);
      await service.runForConnection(conn);
      expect(tradeRepo.find).toHaveBeenNthCalledWith(4, where(firstPage[9].id));
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledTimes(11);
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenLastCalledWith(
        expect.objectContaining({ trade: expect.objectContaining({ id: secondPage[0].id }) }),
      );
      service['closedEconomicsLookupAtByConnection'].delete(conn.id);
      await service.runForConnection(conn);
      expect(tradeRepo.find).toHaveBeenNthCalledWith(6, where());
      expect(resolution.backfillClosedDemoSettlement).toHaveBeenCalledTimes(21);
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
      expect(orderService.applyFill).not.toHaveBeenCalled();
    });

    it('probes late economics for a LIVE cTrader connection', async () => {
      const conn = {
        ...connection(),
        brokerId: 'pepperstone-ctrader',
        accountType: 'LIVE',
        encryptedCredentials: 'encrypted-test',
        credentialIv: 'iv-test',
        credentialTag: 'tag-test',
      } as BrokerConnection;
      encryptionService.decrypt.mockReturnValue({ accountId: 'live-2026' });
      adapter.connect.mockResolvedValue({ success: true, accountType: 'LIVE' });
      await service.runForConnection(conn);
      expect(tradeRepo.find).toHaveBeenCalledTimes(2);
      expect(resolution.backfillClosedDemoSettlement).not.toHaveBeenCalled();
    });
  });

  describe('verified stored entry identity contract', () => {
    const identityTrade = (): Trade => ({
      ...openTrade(),
      externalOrderId: '123456',
      fillPrice: '1.10000',
    });
    const identityOrder = (trade: Trade): Order =>
      ({
        ...pendingOrder(),
        tradeId: trade.id,
        providerOrderId: trade.externalOrderId,
        providerPositionId: '654321',
        orderKind: OrderKind.MARKET,
        status: OrderStatus.FILLED,
        instrument: trade.instrument,
        direction: trade.direction,
        filledQuantity: '1.0',
        avgFillPrice: '1.1',
      }) as Order;

    it('requires unique ownership-bound FILLED market evidence with exact economics', async () => {
      const trade = identityTrade();
      orderRepo.find.mockResolvedValue([identityOrder(trade)]);
      await expect(service['findVerifiedStoredPositionRef'](trade)).resolves.toBe('654321');
      expect(orderRepo.find).toHaveBeenCalledWith({
        where: {
          tradeId: trade.id,
          userId: trade.userId,
          brokerConnectionId: trade.brokerConnectionId,
          providerOrderId: trade.externalOrderId,
          orderKind: OrderKind.MARKET,
          status: OrderStatus.FILLED,
        },
        take: 2,
      });
    });

    it('rejects missing and duplicate evidence, including a valid row plus an invalid duplicate', async () => {
      const trade = identityTrade();
      const linked = identityOrder(trade);
      for (const candidates of [
        [],
        [linked, linked],
        [linked, { ...linked, direction: TradeDirection.SELL }],
      ]) {
        orderRepo.find.mockResolvedValue(candidates);
        await expect(service['findVerifiedStoredPositionRef'](trade)).resolves.toBeNull();
      }
    });

    it.each([
      { tradeId: 'another-trade' },
      { userId: 'another-user' },
      { brokerConnectionId: 'another-connection' },
      { providerOrderId: '123457' },
      { providerPositionId: '0' },
      { providerPositionId: 'not-native' },
      { providerPositionId: null },
      { orderKind: OrderKind.LIMIT },
      { status: OrderStatus.RECONCILIATION_PENDING },
      { instrument: 'GBPUSD' },
      { direction: TradeDirection.SELL },
      { filledQuantity: '1.0001' },
      { avgFillPrice: '1.10001' },
      { avgFillPrice: null },
    ])('refuses contradictory stored entry evidence: %j', async (patch) => {
      const trade = identityTrade();
      orderRepo.find.mockResolvedValue([{ ...identityOrder(trade), ...patch }]);
      await expect(service['findVerifiedStoredPositionRef'](trade)).resolves.toBeNull();
      expect(orderService.applyFill).not.toHaveBeenCalled();
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
    });
  });

  describe('LIVE position identity (V1 stabilization — exact bridge)', () => {
    const liveConn = (): BrokerConnection =>
      ({
        ...connection(),
        brokerId: 'pepperstone-ctrader',
        accountType: 'LIVE',
        encryptedCredentials: 'encrypted',
        credentialIv: 'iv',
        credentialTag: 'tag',
      }) as BrokerConnection;

    const livePendingTrade = (overrides: Partial<Trade> = {}): Trade =>
      ({
        ...openTrade(),
        status: TradeStatus.RECONCILIATION_PENDING,
        externalOrderId: '123456',
        externalPositionId: '654321',
        fillPrice: '1.10000',
        lotSize: '1.0000',
        openedAt: new Date('2025-01-01T00:00:00Z'),
        ...overrides,
      }) as Trade;

    const linkedFilledOrder = (trade: Trade): Order =>
      ({
        ...pendingOrder(),
        id: 'order-1',
        tradeId: trade.id,
        providerOrderId: '123456',
        providerPositionId: '654321',
        orderKind: OrderKind.MARKET,
        status: OrderStatus.FILLED,
        instrument: 'EURUSD',
        direction: TradeDirection.BUY,
        filledQuantity: '1.0000',
        avgFillPrice: '1.10000',
      }) as Order;

    beforeEach(() => {
      adapter.connect.mockResolvedValue({ success: true, accountType: 'LIVE' });
      encryptionService.decrypt.mockReturnValue({ accountId: 'live-id' });
      resolution.closeTradeFromProvider.mockResolvedValue(false);
      resolution.recoverTradeToOpen.mockResolvedValue(false);
    });

    it('proves a LIVE RECONCILIATION_PENDING position id through the durable FILLED-order bridge and recovers it under its true identity', async () => {
      service['closedEconomicsLookupAtByConnection'].set('conn-1', Date.now());
      service['closedEconomicsLookupAtByConnection'].set('conn-live', Date.now());
      const trade = livePendingTrade({ externalPositionId: null });
      // Phase 4 internal orders, then the exact bridge lookup.
      orderRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([linkedFilledOrder(trade)]);
      tradeRepo.find.mockResolvedValue([trade]);
      tradeRepo.manager.query.mockResolvedValue([]);
      const providerPosition = {
        externalOrderId: '654321',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '1.0000',
        openPrice: '1.10000',
        currentPrice: '1.10500',
        stopLoss: '1.09500',
        takeProfit: '1.11000',
        unrealisedPnl: '10.00',
        openedAt: new Date('2025-01-01T00:00:00Z'),
      };
      adapter.getPositionById.mockResolvedValue(providerPosition);
      await service.runForConnection(liveConn());
      // The position endpoint is probed with the PROVEN POSITION id — never
      // the native ENTRY ORDER id (the namespace mismatch this fixes).
      expect(adapter.getPositionById).toHaveBeenCalledWith('654321');
      expect(adapter.getPositionById).not.toHaveBeenCalledWith('123456');
      expect(resolution.recoverTradeToOpen).toHaveBeenCalledWith(
        trade,
        expect.objectContaining({ externalOrderId: '654321' }),
      );
    });

    it.each([
      'verified',
      'missing',
      'rotated',
      'outstanding',
      'duplicate',
      'missing-version',
    ] as const)(
      'requires exact LIVE terminal proof and scope before releasing allocation (%s)',
      async (scenario) => {
        const conn = {
          ...liveConn(),
          accountId: '1234',
          accountCurrency: 'USD',
          credentialGeneration: 3,
          deletedAt: null,
        };
        const trade = livePendingTrade({ accountCurrency: 'USD' });
        tradeRepo.find.mockResolvedValue([trade]);
        tradeRepo.createQueryBuilder.mockReturnValue({
          addSelect: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          take: jest.fn().mockReturnThis(),
          getRawAndEntities: jest.fn().mockResolvedValue({
            entities: scenario === 'duplicate' ? [trade, { ...trade, id: 'other' }] : [trade],
            raw:
              scenario === 'duplicate'
                ? [{ strict_row_version: '100' }, { strict_row_version: '101' }]
                : [{ strict_row_version: scenario === 'missing-version' ? null : '100' }],
          }),
        });
        orderRepo.find.mockResolvedValue([]);
        if (scenario === 'outstanding')
          orderRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([pendingOrder()]);
        adapter.getAccountInfo.mockResolvedValue({
          ...(await adapter.getAccountInfo()),
          accountId: '1234',
          currency: 'USD',
        });
        brokerService.findConnectionById.mockResolvedValue(
          scenario === 'rotated' ? { ...conn, credentialGeneration: 4 } : conn,
        );
        const proof = {
          nativeProof: { accountId: '1234', currency: 'USD', verifiedAt: new Date() },
        };
        adapter.getVerifiedLiveTerminalClose.mockResolvedValue(
          scenario === 'missing' ? null : proof,
        );
        resolution.closeTradeFromVerifiedLiveProof.mockResolvedValue(true);
        await service.runForConnection(conn);
        expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
        if (scenario === 'verified') {
          expect(resolution.closeTradeFromVerifiedLiveProof).toHaveBeenCalledWith(
            trade,
            proof,
            '100',
          );
          expect(allocationService.releaseAllocationForIntent).toHaveBeenCalledWith(
            trade.tradeIntentId,
            'PROVIDER_POSITION_CLOSED',
          );
          expect(persistence.resolveDiscrepanciesByRef.mock.calls[0][1]).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                type: ReconciliationDiscrepancyType.POSITION_CLOSED_EXTERNALLY,
                internalRefId: trade.id,
                providerRef: '123456',
                terminalTradeWarning: {
                  userId: trade.userId,
                  observedBefore: proof.nativeProof.verifiedAt,
                },
              }),
              expect.objectContaining({
                type: ReconciliationDiscrepancyType.UNRESOLVED_EXECUTION_RESULT,
                internalRefId: trade.id,
                providerRef: '123456',
              }),
            ]),
          );
        } else {
          expect(resolution.closeTradeFromVerifiedLiveProof).not.toHaveBeenCalled();
          expect(allocationService.releaseAllocationForIntent).not.toHaveBeenCalled();
        }
      },
    );

    it('never hides a pending LIVE warning using an unrelated settlement ledger row', async () => {
      const trade = livePendingTrade();
      tradeRepo.find.mockResolvedValue([trade]);
      orderRepo.find.mockResolvedValue([]);
      tradeRepo.manager.query.mockResolvedValue([
        { broker_trade_id: '654321', instrument: 'EURUSD', direction: 'BUY', volume: '1.0000' },
      ]);
      await service.runForConnection(liveConn());
      expect(tradeRepo.manager.query).not.toHaveBeenCalled();
      expect(persistence.persistDiscrepancies.mock.calls[0][2]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: ReconciliationDiscrepancyType.UNRESOLVED_EXECUTION_RESULT,
            internalRefId: trade.id,
          }),
        ]),
      );
      expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
    });

    it('keeps the warning when the settlement evidence does not exactly match (volume mismatch)', async () => {
      const trade = livePendingTrade();
      tradeRepo.find.mockResolvedValue([trade]);
      orderRepo.find.mockResolvedValue([]);
      tradeRepo.manager.query.mockResolvedValue([
        { broker_trade_id: '654321', instrument: 'EURUSD', direction: 'BUY', volume: '2.0000' },
      ]);
      await service.runForConnection(liveConn());
      const persistedCandidates = persistence.persistDiscrepancies.mock.calls[0][2] as Array<{
        type: string;
        internalRefId: string | null;
      }>;
      expect(
        persistedCandidates.find(
          (c) =>
            c.type === ReconciliationDiscrepancyType.UNRESOLVED_EXECUTION_RESULT &&
            c.internalRefId === trade.id,
        ),
      ).toBeDefined();
      const refs = (persistence.resolveDiscrepanciesByRef.mock.calls[0][1] ?? []) as Array<{
        internalRefId: string | null;
      }>;
      expect(refs.find((r) => r.internalRefId === trade.id)).toBeUndefined();
    });

    it('never treats a native ENTRY ORDER id as the settlement position identity', async () => {
      const trade = livePendingTrade({ externalPositionId: null });
      // No linked order row → the bridge cannot prove a position id.
      orderRepo.find.mockResolvedValue([]);
      tradeRepo.find.mockResolvedValue([trade]);
      tradeRepo.manager.query.mockResolvedValue([
        // A settlement row keyed by the ORDER id must NOT prove the trade —
        // order-id and position-id namespaces are never interchangeable.
        { broker_trade_id: '123456', instrument: 'EURUSD', direction: 'BUY', volume: '1.0000' },
      ]);
      await service.runForConnection(liveConn());
      const persistedCandidates = persistence.persistDiscrepancies.mock.calls[0][2] as Array<{
        type: string;
        internalRefId: string | null;
      }>;
      expect(
        persistedCandidates.find(
          (c) =>
            c.type === ReconciliationDiscrepancyType.UNRESOLVED_EXECUTION_RESULT &&
            c.internalRefId === trade.id,
        ),
      ).toBeDefined();
    });

    it('does not consult the settlement ledger for DEMO connections (DEMO rows converge via the DEMO sweeps)', async () => {
      const trade = livePendingTrade();
      tradeRepo.find.mockResolvedValue([trade]);
      orderRepo.find.mockResolvedValue([]);
      await service.runForConnection(connection());
      expect(tradeRepo.manager.query).not.toHaveBeenCalled();
    });
  });

  describe('runForConnection — mismatches', () => {
    it('uses the exact persisted native DEMO position ID before inferring an external close', async () => {
      const trade = {
        ...openTrade(),
        externalOrderId: '123456',
        externalPositionId: null,
        fillPrice: '1.10000',
      } as Trade;
      const linked = {
        ...pendingOrder(),
        tradeId: trade.id,
        providerOrderId: '123456',
        providerPositionId: '654321',
        orderKind: OrderKind.MARKET,
        status: OrderStatus.FILLED,
        instrument: trade.instrument,
        direction: trade.direction,
        filledQuantity: '1.0000',
        avgFillPrice: '1.10000',
      } as Order;
      const position = {
        externalOrderId: '654321',
        instrument: trade.instrument,
        direction: trade.direction,
        lotSize: '1.0000',
        openPrice: '1.10000',
        currentPrice: '1.10001',
        stopLoss: '1.09000',
        takeProfit: '1.12000',
        unrealisedPnl: '1.00',
        openedAt: trade.openedAt,
        commission: '0.00',
        swap: '0.00',
      };
      tradeRepo.find.mockResolvedValueOnce([trade]).mockResolvedValueOnce([]);
      orderRepo.find.mockResolvedValueOnce([]).mockResolvedValueOnce([linked]);
      adapter.getOpenPositions.mockResolvedValue([position]);
      adapter.getPositionById.mockImplementation(async (id: string) =>
        id === '654321' ? position : null,
      );
      await service.runForConnection({
        ...connection(),
        brokerId: 'pepperstone-ctrader',
      } as BrokerConnection);

      expect(adapter.getPositionById).toHaveBeenCalledWith('654321');
      expect(adapter.getPositionById).not.toHaveBeenCalledWith('123456');
      expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
      expect(allocationService.releaseAllocationForIntent).not.toHaveBeenCalled();
      expect(trade.externalPositionId).toBeNull();
    });

    it('persists detected discrepancies and surfaces NEW ones (events + audits)', async () => {
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getPositionById.mockResolvedValue(null); // position gone
      adapter.getClosedTrades.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
          closedAt: new Date('2025-01-01T00:05:00Z'),
        },
      ]);

      persistence.persistDiscrepancies.mockResolvedValue({
        inserted: 1,
        refreshed: 0,
        newRows: [
          {
            id: 'disc-1',
            type: ReconciliationDiscrepancyType.POSITION_CLOSED_EXTERNALLY,
            severity: 'WARNING',
            internalRefId: 'trade-1',
            providerRef: 'pos-1',
            clientOrderId: null,
          },
        ],
      });
      persistence.countOpenDiscrepancies.mockResolvedValue(0); // auto-resolved

      const outcome = await service.runForConnection(connection());

      expect(persistence.persistDiscrepancies).toHaveBeenCalled();
      expect(outcome.discrepanciesDetected).toBe(1);
      expect(outcome.discrepanciesNew).toBe(1);

      // Detected event + audit for the NEW row.
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.RECONCILIATION_DISCREPANCY_DETECTED,
        'user-1',
        expect.objectContaining({ discrepancyId: 'disc-1', type: 'POSITION_CLOSED_EXTERNALLY' }),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.RECONCILIATION_DISCREPANCY_DETECTED,
          severity: 'WARNING',
        }),
      );
    });

    it('auto-resolves externally-closed positions and resolves the row', async () => {
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getPositionById.mockResolvedValue(null);
      adapter.getClosedTrades.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          closePrice: '1.12000',
          realisedPnl: '20.00',
        },
      ]);
      persistence.resolveDiscrepanciesByRef.mockResolvedValue([
        {
          id: 'disc-1',
          type: 'POSITION_CLOSED_EXTERNALLY',
          internalRefId: 'trade-1',
          providerRef: 'pos-1',
        },
      ]);

      const outcome = await service.runForConnection(connection());

      expect(resolution.closeTradeFromProvider).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'trade-1' }),
        expect.objectContaining({ closePrice: '1.12000' }),
      );
      expect(allocationService.releaseAllocationForIntent).toHaveBeenCalledWith(
        'intent-1',
        'PROVIDER_POSITION_CLOSED',
      );
      expect(outcome.discrepanciesAutoResolved).toBe(1);
      expect(eventBus.publish).toHaveBeenCalledWith(
        DomainEventType.RECONCILIATION_DISCREPANCY_RESOLVED,
        'user-1',
        expect.objectContaining({ discrepancyId: 'disc-1' }),
      );
    });

    it('queries full durable close history for paper broker clocks', async () => {
      adapter.brokerId = 'paper-broker';
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getPositionById.mockResolvedValue(null);
      adapter.getClosedTrades.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
          closedAt: new Date('2024-01-02T03:05:00Z'),
        },
      ]);
      persistence.resolveDiscrepanciesByRef.mockResolvedValue([]);

      await service.runForConnection(connection());

      expect(adapter.getClosedTrades).toHaveBeenCalledWith(new Date(0), expect.any(Date));
      expect(resolution.closeTradeFromProvider).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'trade-1' }),
        expect.objectContaining({
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
        }),
      );
    });

    it('classifies runs with remaining OPEN discrepancies as COMPLETED_WITH_WARNINGS', async () => {
      persistence.countOpenDiscrepancies.mockResolvedValue(3);
      const outcome = await service.runForConnection(connection());
      expect(outcome.status).toBe(ReconciliationRunStatus.COMPLETED_WITH_WARNINGS);
      expect(persistence.completeRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          status: ReconciliationRunStatus.COMPLETED_WITH_WARNINGS,
          counters: expect.objectContaining({ discrepanciesOpen: 3 }),
        }),
      );
    });

    it('recovers a timed-out dispatch by uniquely correlating the provider position', async () => {
      const pending = {
        ...openTrade(),
        id: 'trade-timeout',
        instrument: 'AUDUSD',
        direction: 'SELL',
        lotSize: '0.2300',
        status: TradeStatus.RECONCILIATION_PENDING,
        externalOrderId: null,
        externalPositionId: null,
        dispatchCertainty: 'MAY_HAVE_REACHED_PROVIDER',
        fillPrice: null,
        openedAt: null,
        createdAt: new Date('2026-10-30T12:14:21.429Z'),
        stopLoss: '0.70318',
        takeProfit: '0.70188',
      } as Trade;
      const providerPosition = {
        externalOrderId: '300252443',
        instrument: 'AUDUSD',
        direction: 'SELL' as const,
        lotSize: '0.23',
        openPrice: '0.70267',
        currentPrice: '0.70261',
        stopLoss: '0',
        takeProfit: '0',
        unrealisedPnl: '1.20',
        openedAt: new Date('2026-10-30T12:14:34.442Z'),
        commission: '-0.50',
        swap: '0.00',
      };
      tradeRepo.find.mockResolvedValue([pending]);
      adapter.getOpenPositions.mockResolvedValue([providerPosition]);
      adapter.getPositionById.mockImplementation(async (id: string) =>
        id === '300252443' ? providerPosition : null,
      );
      persistence.resolveDiscrepanciesByRef.mockResolvedValue([]);

      await service.runForConnection({ ...connection(), brokerId: 'ctrader' } as BrokerConnection);

      expect(resolution.recoverTradeToOpen).toHaveBeenCalledWith(pending, providerPosition);
      expect(adapter.getPositionById).toHaveBeenCalledWith('300252443');
      expect(adapter.modifyOrder).toHaveBeenCalledWith('300252443', {
        newStopLoss: '0.70318',
        newTakeProfit: '0.70188',
      });
      expect(persistence.resolveDiscrepanciesByRef).toHaveBeenCalledWith(
        'conn-1',
        expect.arrayContaining([
          expect.objectContaining({
            type: ReconciliationDiscrepancyType.UNRESOLVED_EXECUTION_RESULT,
            internalRefId: 'trade-timeout',
            providerRef: null,
          }),
          expect.objectContaining({
            type: ReconciliationDiscrepancyType.UNKNOWN_PROVIDER_POSITION,
            internalRefId: null,
            providerRef: '300252443',
          }),
        ]),
      );
    });

    it('does not guess when more than one provider position can match a timed-out dispatch', async () => {
      const pending = {
        ...openTrade(),
        id: 'trade-timeout',
        instrument: 'AUDUSD',
        direction: 'SELL',
        lotSize: '0.2300',
        status: TradeStatus.RECONCILIATION_PENDING,
        externalOrderId: null,
        externalPositionId: null,
        dispatchCertainty: 'MAY_HAVE_REACHED_PROVIDER',
        fillPrice: null,
        openedAt: null,
        createdAt: new Date('2026-10-30T12:14:21.429Z'),
      } as Trade;
      const position = (id: string, openedAt: string) => ({
        externalOrderId: id,
        instrument: 'AUDUSD',
        direction: 'SELL' as const,
        lotSize: '0.23',
        openPrice: '0.70267',
        currentPrice: '0.70261',
        stopLoss: '0.70318',
        takeProfit: '0.70188',
        unrealisedPnl: '1.20',
        openedAt: new Date(openedAt),
        commission: '-0.50',
        swap: '0.00',
      });
      tradeRepo.find.mockResolvedValue([pending]);
      adapter.getOpenPositions.mockResolvedValue([
        position('300252443', '2026-10-30T12:14:34.442Z'),
        position('300252444', '2026-10-30T12:14:36.000Z'),
      ]);

      await service.runForConnection({ ...connection(), brokerId: 'ctrader' } as BrokerConnection);

      expect(resolution.recoverTradeToOpen).not.toHaveBeenCalled();
    });

    it('resolves RECONCILIATION_PENDING trades whose provider position exists', async () => {
      tradeRepo.find.mockResolvedValue([
        { ...openTrade(), status: TradeStatus.RECONCILIATION_PENDING },
      ]);
      adapter.getPositionById.mockResolvedValue({ externalOrderId: 'pos-1' });
      persistence.resolveDiscrepanciesByRef.mockResolvedValue([]);

      await service.runForConnection(connection());

      expect(resolution.recoverTradeToOpen).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'trade-1', status: TradeStatus.RECONCILIATION_PENDING }),
        expect.objectContaining({ externalOrderId: 'pos-1' }),
      );
    });

    it('recovers a cTrader async market fill by resolving order id to provider position id and attaches protections', async () => {
      const pending = {
        ...openTrade(),
        status: TradeStatus.PENDING,
        externalOrderId: 'order-777',
        externalPositionId: null,
        stopLoss: '1.08000',
        takeProfit: '1.09500',
      } as Trade;
      tradeRepo.find.mockResolvedValue([pending]);
      adapter.brokerId = 'ctrader';
      adapter.getOrderById.mockResolvedValue({
        providerOrderId: 'order-777',
        providerPositionId: 'position-7001',
        status: 'FILLED',
        instrument: 'EURUSD',
        direction: 'BUY',
        requestedQuantity: '1.0000',
        filledQuantity: '1.0000',
        avgFillPrice: '1.08651',
      });
      const providerPosition = {
        externalOrderId: 'position-7001',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '1.0000',
        openPrice: '1.08651',
        currentPrice: '1.08700',
        stopLoss: '0',
        takeProfit: '0',
        unrealisedPnl: '4.50',
        openedAt: new Date('2026-10-28T00:25:17.324Z'),
        commission: '-0.90',
        swap: '0.00',
      };
      adapter.getPositionById.mockImplementation(async (id: string) =>
        id === 'position-7001' ? providerPosition : null,
      );
      persistence.resolveDiscrepanciesByRef.mockResolvedValue([]);

      await service.runForConnection({ ...connection(), brokerId: 'ctrader' } as BrokerConnection);

      expect(adapter.getOrderById).toHaveBeenCalledWith('order-777');
      expect(adapter.getPositionById).toHaveBeenCalledWith('position-7001');
      expect(resolution.recoverTradeToOpen).toHaveBeenCalledWith(pending, providerPosition);
      expect(adapter.modifyOrder).toHaveBeenCalledWith('position-7001', {
        newStopLoss: '1.08000',
        newTakeProfit: '1.09500',
      });
      expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
    });

    it('retries missing cTrader SL/TP protection on an already OPEN provider position', async () => {
      const open = {
        ...openTrade(),
        externalPositionId: 'position-7001',
        stopLoss: '1.08000',
        takeProfit: '1.09500',
      } as Trade;
      tradeRepo.find.mockResolvedValue([open]);
      adapter.brokerId = 'ctrader';
      adapter.getPositionById.mockResolvedValue({
        externalOrderId: 'position-7001',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '1.0000',
        openPrice: '1.08651',
        currentPrice: '1.08700',
        stopLoss: '0',
        takeProfit: '0',
        unrealisedPnl: '4.50',
        openedAt: new Date('2026-10-28T00:25:17.324Z'),
        commission: '-0.90',
        swap: '0.00',
      });

      await service.runForConnection({ ...connection(), brokerId: 'ctrader' } as BrokerConnection);

      expect(resolution.recoverTradeToOpen).not.toHaveBeenCalled();
      expect(adapter.modifyOrder).toHaveBeenCalledWith('position-7001', {
        newStopLoss: '1.08000',
        newTakeProfit: '1.09500',
      });
    });

    it('managed state repair holds account scope and routes exact missing protection through the native receipt, not legacy modify', async () => {
      const runtime = {
        withAccountWork: jest.fn(async (_account, run) => run()),
        restoreProtection: jest.fn().mockResolvedValue({ success: true }),
      };
      Object.assign(service, { runtimeOperations: runtime });
      const open = {
        ...openTrade(),
        externalPositionId: 'position-7001',
        stopLoss: '1.08000',
        takeProfit: '1.09500',
      } as Trade;
      tradeRepo.find.mockResolvedValue([open]);
      tradeRepo.findOne.mockResolvedValue(open);
      adapter.brokerId = 'ctrader';
      adapter.getPositionById.mockResolvedValue({
        externalOrderId: 'position-7001',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '1.0000',
        openPrice: '1.08651',
        currentPrice: '1.08700',
        stopLoss: '0',
        takeProfit: '1.09500',
        unrealisedPnl: '4.50',
        openedAt: new Date('2026-10-28T00:25:17.324Z'),
        commission: '-0.90',
        swap: '0.00',
      });
      await service.runForConnection({ ...connection(), brokerId: 'ctrader' } as BrokerConnection);
      expect(runtime.withAccountWork).toHaveBeenCalledWith('conn-1', expect.any(Function));
      expect(runtime.restoreProtection).toHaveBeenCalledWith(
        {
          identity: {
            connectionId: 'conn-1',
            providerAccountId: 'paper-account-001',
            accountMode: 'DEMO',
          },
          tradeId: 'trade-1',
          positionId: 'position-7001',
          desiredStop: '1.08000',
          desiredTarget: '1.09500',
          onlyMissing: true,
        },
        adapter,
      );
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
    });

    it('managed state reconciliation cannot mutate database or broker before account work admission', async () => {
      const runtime = { withAccountWork: jest.fn().mockRejectedValue(new Error('not owner')) };
      Object.assign(service, { runtimeOperations: runtime });
      await expect(service.runForConnection(connection())).rejects.toThrow('not owner');
      expect(persistence.createRun).not.toHaveBeenCalled();
      expect(adapter.connect).not.toHaveBeenCalled();
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
    });

    it('resolves orders by stable identifier via getOrderById (Directive §26)', async () => {
      orderRepo.find.mockResolvedValue([pendingOrder()]);
      adapter.getOrderById.mockResolvedValue({
        providerOrderId: 'ticket-1',
        status: 'FILLED',
        filledQuantity: '1.0000',
      });
      resolution.resolveOrderFromProviderState.mockResolvedValue(true);

      await service.runForConnection(connection());

      expect(adapter.getOrderById).toHaveBeenCalledWith('ticket-1');
      expect(resolution.resolveOrderFromProviderState).toHaveBeenCalled();
    });
  });

  describe('runForConnection — failure modes', () => {
    it('fails the run (never fabricates provider state) when the provider read fails', async () => {
      adapter.listOrders.mockRejectedValue(new Error('provider down'));

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
      expect(persistence.failRun).toHaveBeenCalledWith('run-1', 'provider down');
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.RECONCILIATION_RUN_FAILED,
          severity: 'CRITICAL',
        }),
      );
      expect(brokerService.applyProviderAccountSnapshot).not.toHaveBeenCalled();
      expect(persistence.resolveAbsentUnknownProviderPositions).not.toHaveBeenCalled();
    });

    it('fails closed when a restarted paper simulator would overwrite a durable non-pristine balance', async () => {
      accountRepo.findOne.mockResolvedValue({
        brokerConnectionId: 'conn-1',
        balance: '10030.00',
        equity: '10030.00',
        margin: '0.00',
        freeMargin: '10030.00',
        marginLevel: '0.00',
        currency: 'USD',
        leverage: 100,
      });
      adapter.getClosedTrades.mockResolvedValue([]);

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
      expect(persistence.failRun).toHaveBeenCalledWith(
        'run-1',
        expect.stringContaining('PAPER_SIMULATOR_STATE_RESET'),
      );
      expect(brokerService.applyProviderAccountSnapshot).not.toHaveBeenCalled();
      expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
    });

    it('fails closed instead of fabricating a null-economics close when paper memory lost an open trade', async () => {
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getClosedTrades.mockResolvedValue([]);

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
      expect(persistence.failRun).toHaveBeenCalledWith(
        'run-1',
        expect.stringContaining('PAPER_SIMULATOR_STATE_RESET'),
      );
      expect(resolution.closeTradeFromProvider).not.toHaveBeenCalled();
      expect(brokerService.applyProviderAccountSnapshot).not.toHaveBeenCalled();
    });

    it('still accepts a genuine paper close when provider closed history carries the economics', async () => {
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getClosedTrades.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
          closedAt: new Date('2025-01-01T00:05:00Z'),
        },
      ]);

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.COMPLETED);
      expect(resolution.closeTradeFromProvider).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'trade-1' }),
        expect.objectContaining({
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
        }),
      );
      expect(brokerService.applyProviderAccountSnapshot).toHaveBeenCalled();
    });

    // ─── Round 7.1 (P0-1): environment enforcement on the reconciliation ──
    // ─── session — no provider snapshot from a mislabeled environment ──────

    it('P0-1: delegates every reconciliation session to the environment fence BEFORE reading provider state', async () => {
      await service.runForConnection(connection());

      expect(brokerService.assertConnectionEnvironment).toHaveBeenCalledTimes(1);
      expect(brokerService.assertConnectionEnvironment).toHaveBeenCalledWith(
        connection(),
        { success: true, accountType: 'DEMO' },
        'state-reconciliation',
      );
    });

    it('P0-1: an environment mismatch on the reconciliation session fails the run closed — NO provider state is read, NO snapshot persisted', async () => {
      const mismatch = new Error(
        'Environment mismatch (state-reconciliation): the provider reports a LIVE account, ' +
          'but this connection was declared DEMO — refusing to trust the observation (fail-closed).',
      );
      brokerService.assertConnectionEnvironment.mockRejectedValue(mismatch);

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.FAILED);
      // The provider session was never used for truth: no order/position/
      // account reads happened after the fence, and NO snapshot from the
      // mislabeled session was persisted (Phase 8 unreachable).
      expect(adapter.listOrders).not.toHaveBeenCalled();
      expect(adapter.getOpenPositions).not.toHaveBeenCalled();
      expect(adapter.getAccountInfo).not.toHaveBeenCalled();
      expect(brokerService.applyProviderAccountSnapshot).not.toHaveBeenCalled();
      expect(persistence.failRun).toHaveBeenCalledWith(
        'run-1',
        expect.stringContaining('Environment mismatch'),
      );
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.RECONCILIATION_RUN_FAILED,
          severity: 'CRITICAL',
        }),
      );
    });

    it('counts per-item resolution errors but completes the run (retried next cycle)', async () => {
      tradeRepo.find.mockResolvedValue([openTrade()]);
      adapter.getClosedTrades.mockResolvedValue([
        {
          externalOrderId: 'pos-1',
          closePrice: '1.12000',
          realisedPnl: '20.00',
          commission: '0.00',
          swap: '0.00',
          closedAt: new Date('2025-01-01T00:05:00Z'),
        },
      ]);
      adapter.getPositionById.mockRejectedValue(new Error('position lookup flaky'));

      const outcome = await service.runForConnection(connection());

      expect(outcome.status).toBe(ReconciliationRunStatus.COMPLETED_WITH_WARNINGS);
      expect(outcome.errors).toBe(1);
      expect(persistence.completeRun).toHaveBeenCalledWith(
        'run-1',
        expect.objectContaining({
          errorSummary: expect.stringContaining('1 resolution errors'),
        }),
      );
    });
  });

  describe('findReconcilableConnections', () => {
    it('unions candidate ids from orders, trades, and stored account snapshots', async () => {
      orderRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ id: 'conn-a' }]),
      });
      tradeRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ id: 'conn-b' }]),
      });
      accountRepo.createQueryBuilder.mockReturnValue({
        select: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue([{ id: 'conn-c' }]),
      });

      await service.findReconcilableConnections();

      expect(brokerService.findConnectionsByIds).toHaveBeenCalledWith(
        expect.arrayContaining(['conn-a', 'conn-b', 'conn-c']),
      );
    });

    it('returns empty when nothing to reconcile', async () => {
      const result = await service.findReconcilableConnections();
      expect(result).toEqual([]);
      expect(brokerService.findConnectionsByIds).not.toHaveBeenCalled();
    });
  });
});
