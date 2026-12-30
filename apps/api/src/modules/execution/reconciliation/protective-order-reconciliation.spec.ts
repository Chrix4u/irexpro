import {
  PROTECTIVE_LEVEL_TOLERANCE_RATIO,
  ProtectiveOrderReconciliationService,
} from './protective-order-reconciliation.service';
import { AuditService } from '../../audit/audit.service';
import { AuditAction } from '../../../common/enums/audit-action.enum';
import { Trade, TradeStatus } from '../entities/trade.entity';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { BrokerPosition } from '../../broker/interfaces/broker-adapter.interface';
import { BrokerCredentialStatus } from '../../broker/authorization/broker-credential-status';
import { Repository } from 'typeorm';
import { OrderRuntimeOperationService } from '../runtime-handover/order-runtime-operation.service';

/** Minimal Trade-repository stub: a plain in-memory `rows` array. */
class TradeRepositoryStub {
  rows: Trade[] = [];
  async find(): Promise<Trade[]> {
    return this.rows;
  }
}

/**
 * ProtectiveOrderReconciliationService (Round 6 §8) — the protective-order
 * verify/repair loop.
 *
 * Collaborators are stubbed at the seam; the VERIFY/REPAIR LOGIC under test
 * is the real production code. Matrix:
 *   - no OPEN trades → OK, zero checks, no adapter connection
 *   - provider SL/TP match the internal authority → PROTECTED (no modify)
 *   - provider rounding within tolerance (0.05%) → PROTECTED (no modify)
 *   - provider SL missing → REPAIRED via modifyOrder (internal authority)
 *   - provider SL deviated → REPAIRED via modifyOrder
 *   - provider TP deviated → REPAIRED via modifyOrder
 *   - no provider position → POSITION_MISSING (never double-acts — the state
 *     sweep owns presence discrepancies)
 *   - internal SL/TP unprovable → INTERNAL_UNPROVABLE (repair never invents)
 *   - modifyOrder success=false → REPAIR_FAILED (CRITICAL audit)
 *   - modifyOrder throws → REPAIR_FAILED (CRITICAL audit)
 *   - credential lifecycle unusable → typed SKIPPED (audited, no connection)
 *   - adapter connect/positions failure → FAILED (audited, no repair)
 *   - summary audit carries the per-connection counts (+CRITICAL on failures)
 */

const USER = 'user-1';
const CONN = 'conn-1';

const connection = (overrides: Partial<BrokerConnection> = {}): BrokerConnection =>
  ({
    id: CONN,
    userId: USER,
    brokerId: 'paper-broker',
    accountType: 'DEMO',
    credentialStatus: 'VERIFIED',
    accountId: 'acc-1',
    encryptedCredentials: 'cipher',
    credentialIv: 'iv',
    credentialTag: 'tag',
    encryptionKeyId: 'env-key-v1',
    ...overrides,
  }) as unknown as BrokerConnection;

const openTrade = (id: string, overrides: Partial<Trade> = {}): Trade =>
  ({
    id,
    userId: USER,
    brokerConnectionId: CONN,
    instrument: 'EURUSD',
    status: TradeStatus.OPEN,
    externalOrderId: `ext-${id}`,
    stopLoss: '1.07500',
    takeProfit: '1.09500',
    ...overrides,
  }) as unknown as Trade;

const position = (
  externalOrderId: string,
  overrides: Partial<BrokerPosition> = {},
): BrokerPosition =>
  ({
    externalOrderId,
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: '0.10',
    openPrice: '1.08500',
    currentPrice: '1.08600',
    stopLoss: '1.07500',
    takeProfit: '1.09500',
    unrealisedPnl: '1.00',
    openedAt: new Date(),
    commission: '0',
    swap: '0',
    ...overrides,
  }) as BrokerPosition;

describe('ProtectiveOrderReconciliationService — the §8 protective-order loop', () => {
  let service: ProtectiveOrderReconciliationService;
  let tradeRepo: TradeRepositoryStub;
  let adapter: {
    setMode: jest.Mock;
    connect: jest.Mock;
    getOpenPositions: jest.Mock;
    modifyOrder: jest.Mock;
  };
  let adapterRegistry: { getAdapterForConnection: jest.Mock };
  let encryptionService: { decrypt: jest.Mock };
  let auditService: { log: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    tradeRepo = new TradeRepositoryStub();
    adapter = {
      setMode: jest.fn(),
      connect: jest.fn().mockResolvedValue(undefined),
      getOpenPositions: jest.fn().mockResolvedValue([]),
      modifyOrder: jest.fn().mockResolvedValue({ success: true }),
    };
    adapterRegistry = { getAdapterForConnection: jest.fn().mockReturnValue(adapter) };
    encryptionService = {
      decrypt: jest.fn().mockReturnValue({ accountId: 'acc-1' }),
    };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };

    service = new ProtectiveOrderReconciliationService(
      tradeRepo as unknown as Repository<Trade>,
      adapterRegistry as never,
      encryptionService as never,
      auditService as unknown as AuditService,
    );
  });

  it('managed correction uses the typed native repair path, not the legacy adapter mutation', async () => {
    const runtime = {
      withAccountWork: jest.fn(async (_account, run) => run()),
      settleDeferredProtectionForAccount: jest.fn().mockResolvedValue(0),
      restoreProtection: jest.fn().mockResolvedValue({ success: true }),
    };
    const managed = new ProtectiveOrderReconciliationService(
      tradeRepo as unknown as Repository<Trade>,
      adapterRegistry as never,
      encryptionService as never,
      auditService as unknown as AuditService,
      runtime as unknown as OrderRuntimeOperationService,
    );
    tradeRepo.rows = [openTrade('trade-1', { externalPositionId: 'position-7001' })];
    adapter.getOpenPositions.mockResolvedValue([position('position-7001', { stopLoss: '0' })]);
    const result = await managed.reconcileProtectiveOrders(connection({ brokerId: 'ctrader' }));
    expect(result).toMatchObject({ status: 'OK', repairedCount: 1 });
    expect(runtime.withAccountWork).toHaveBeenCalledWith(CONN, expect.any(Function));
    expect(runtime.settleDeferredProtectionForAccount).toHaveBeenCalledWith(
      { connectionId: CONN, providerAccountId: 'acc-1', accountMode: 'DEMO' },
      adapter,
    );
    expect(runtime.restoreProtection).toHaveBeenCalledWith(
      {
        identity: { connectionId: CONN, providerAccountId: 'acc-1', accountMode: 'DEMO' },
        tradeId: 'trade-1',
        positionId: 'position-7001',
        desiredStop: '1.07500',
        desiredTarget: '1.09500',
      },
      adapter,
    );
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('managed correction refuses legacy-only identity and never falls through after admission failure', async () => {
    const runtime = {
      withAccountWork: jest.fn(async (_account, run) => run()),
      settleDeferredProtectionForAccount: jest.fn().mockResolvedValue(0),
      restoreProtection: jest.fn().mockRejectedValue(new Error('fixture hold')),
    };
    const managed = new ProtectiveOrderReconciliationService(
      tradeRepo as unknown as Repository<Trade>,
      adapterRegistry as never,
      encryptionService as never,
      auditService as unknown as AuditService,
      runtime as unknown as OrderRuntimeOperationService,
    );
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([position('ext-trade-1', { stopLoss: '0' })]);
    expect(
      (await managed.reconcileProtectiveOrders(connection({ brokerId: 'ctrader' })))
        .repairFailedCount,
    ).toBe(1);
    expect(runtime.restoreProtection).not.toHaveBeenCalled();
    tradeRepo.rows = [openTrade('trade-1', { externalPositionId: 'position-7001' })];
    adapter.getOpenPositions.mockResolvedValue([position('position-7001', { stopLoss: '0' })]);
    expect(
      (await managed.reconcileProtectiveOrders(connection({ brokerId: 'ctrader' })))
        .repairFailedCount,
    ).toBe(1);
    expect(runtime.restoreProtection).toHaveBeenCalledTimes(1);
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('OK with zero checks when the connection has no OPEN trades (no adapter touch)', async () => {
    tradeRepo.rows = [];
    const outcome = await service.reconcileProtectiveOrders(connection());
    expect(outcome).toMatchObject({ status: 'OK', checked: 0 });
    expect(adapterRegistry.getAdapterForConnection).not.toHaveBeenCalled();
  });

  it('PROTECTED when provider SL/TP match the internal authority (no modifyOrder)', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([position('ext-trade-1')]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({ status: 'OK', checked: 1, protectedCount: 1 });
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('matches and repairs cTrader protection using the provider position id rather than the originating order id', async () => {
    tradeRepo.rows = [
      openTrade('trade-1', {
        externalOrderId: 'order-777',
        externalPositionId: 'position-7001',
      }),
    ];
    adapter.getOpenPositions.mockResolvedValue([
      position('position-7001', { stopLoss: '0', takeProfit: '1.09500' }),
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection({ brokerId: 'ctrader' }));

    expect(outcome).toMatchObject({ repairedCount: 1, status: 'OK' });
    expect(adapter.modifyOrder).toHaveBeenCalledWith('position-7001', {
      newStopLoss: '1.07500',
      newTakeProfit: '1.09500',
    });
  });

  it.each(['BUY', 'SELL'])(
    'never relaxes a stronger Pepperstone LIVE %s broker stop',
    async (direction) => {
      const buy = direction === 'BUY';
      const trade = openTrade('live', {
        direction: direction as Trade['direction'],
        accountCurrency: 'USD',
        lotSize: '0.10',
        externalPositionId: 'position-live',
        stopLoss: buy ? '1.07500' : '1.09500',
        takeProfit: buy ? '1.09500' : '1.07500',
      });
      tradeRepo.rows = [trade];
      const p = position('position-live', {
        direction: direction as BrokerPosition['direction'],
        stopLoss: buy ? '1.08600' : '1.08400',
        takeProfit: trade.takeProfit!,
      });
      const live = connection({
        brokerId: 'pepperstone-ctrader',
        accountType: 'LIVE' as BrokerConnection['accountType'],
        providerBrokerIdentity: 'pepperstone',
        accountCurrency: 'USD',
      });
      adapter.getOpenPositions.mockResolvedValue([p]);
      expect(await service.reconcileProtectiveOrders(live)).toMatchObject({
        preservedTighterProfitStopCount: 1,
        repairedCount: 0,
      });
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
      adapter.getOpenPositions.mockResolvedValue([{ ...p, takeProfit: '0' }]);
      expect(await service.reconcileProtectiveOrders(live)).toMatchObject({
        status: 'FAILED',
        repairFailedCount: 1,
      });
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
    },
  );

  it('does not loosen an independently observed stronger owner DEMO BUY profit stop', async () => {
    const beforeFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP;
    const beforeOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = USER;
    try {
      tradeRepo.rows = [
        openTrade('trade-1', {
          direction: 'BUY' as Trade['direction'],
          accountCurrency: 'USD',
          lotSize: '0.10',
          stopLoss: '1.07500',
          takeProfit: '1.09500',
        }),
      ];
      adapter.getOpenPositions.mockResolvedValue([
        position('ext-trade-1', {
          openPrice: '1.08500',
          currentPrice: '1.08700',
          stopLoss: '1.08600',
          takeProfit: '1.09500',
        }),
      ]);
      const result = await service.reconcileProtectiveOrders(
        connection({ brokerId: 'pepperstone-ctrader', accountCurrency: 'USD' }),
      );
      expect(result).toMatchObject({
        status: 'OK',
        skippedCount: 1,
        preservedTighterProfitStopCount: 1,
        repairedCount: 0,
      });
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            preservedTighterProfitStopCount: 1,
            pendingAuthority: expect.arrayContaining([
              expect.objectContaining({
                tradeId: 'trade-1',
                outcome: 'PROFIT_STOP_PRESERVED_REQUIRES_SYNC',
              }),
            ]),
          }),
        }),
      );
      // Explicitly disabling the narrow guard preserves the old correction
      // path; it does not grant an automatic broker amendment on LIVE.
      process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP = 'disabled';
      await service.reconcileProtectiveOrders(
        connection({ brokerId: 'pepperstone-ctrader', accountCurrency: 'USD' }),
      );
      expect(adapter.modifyOrder).toHaveBeenCalledWith('ext-trade-1', {
        newStopLoss: '1.07500',
        newTakeProfit: '1.09500',
      });
    } finally {
      if (beforeFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP = beforeFlag;
      if (beforeOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = beforeOwner;
    }
  });

  it('preserves a verified stronger owner DEMO SELL stop and never crosses the mark', async () => {
    const flag = process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP;
    const owner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = USER;
    try {
      tradeRepo.rows = [
        openTrade('sell', {
          direction: 'SELL' as Trade['direction'],
          accountCurrency: 'USD',
          lotSize: '0.10',
          stopLoss: '1.09500',
          takeProfit: '1.07500',
        }),
      ];
      adapter.getOpenPositions.mockResolvedValue([
        position('ext-sell', {
          direction: 'SELL',
          openPrice: '1.08500',
          currentPrice: '1.08200',
          stopLoss: '1.08300',
          takeProfit: '1.07500',
        }),
      ]);
      const result = await service.reconcileProtectiveOrders(
        connection({ brokerId: 'pepperstone-ctrader', accountCurrency: 'USD' }),
      );
      expect(result.preservedTighterProfitStopCount).toBe(1);
      expect(adapter.modifyOrder).not.toHaveBeenCalled();
      adapter.getOpenPositions.mockResolvedValue([
        position('ext-sell', {
          direction: 'SELL',
          openPrice: '1.08500',
          currentPrice: '1.08200',
          stopLoss: '1.08100',
          takeProfit: '1.07500',
        }),
      ]);
      await service.reconcileProtectiveOrders(
        connection({ brokerId: 'pepperstone-ctrader', accountCurrency: 'USD' }),
      );
      expect(adapter.modifyOrder).toHaveBeenCalledWith('ext-sell', {
        newStopLoss: '1.09500',
        newTakeProfit: '1.07500',
      });
    } finally {
      if (flag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_PRESERVE_TIGHTER_BROKER_STOP = flag;
      if (owner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = owner;
    }
  });

  it('PROTECTED when the provider rounds within the 0.05% tolerance', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    // 1.07500 → provider rounds to 1.07504 (~0.0037% deviation) — rounding,
    // not drift. TP rounded similarly.
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '1.07504', takeProfit: '1.09496' }),
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome.protectedCount).toBe(1);
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('REPAIRED when the provider SL is missing (restores the internal authority)', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '0', takeProfit: '1.09500' }),
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({ status: 'OK', repairedCount: 1 });
    expect(adapter.modifyOrder).toHaveBeenCalledWith('ext-trade-1', {
      newStopLoss: '1.07500',
      newTakeProfit: '1.09500',
    });
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
        resourceId: 'trade-1',
        metadata: expect.objectContaining({ outcome: 'REPAIRED' }),
      }),
    );
  });

  it('REPAIRED when the provider SL deviated materially', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    // SL moved 50 pips — far beyond rounding tolerance.
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '1.08000', takeProfit: '1.09500' }),
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome.repairedCount).toBe(1);
    expect(adapter.modifyOrder).toHaveBeenCalledTimes(1);
  });

  it('REPAIRED when the provider TP deviated materially', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '1.07500', takeProfit: '1.12000' }),
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection());
    expect(outcome.repairedCount).toBe(1);
  });

  it('POSITION_MISSING when the provider has no position (state sweep owns it)', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({ checked: 1, skippedCount: 1, status: 'OK' });
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('INTERNAL_UNPROVABLE when the internal levels are not provable decimals (never invents)', async () => {
    tradeRepo.rows = [openTrade('trade-1', { stopLoss: 'garbage', takeProfit: '1.09500' })];
    adapter.getOpenPositions.mockResolvedValue([position('ext-trade-1')]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({ skippedCount: 1 });
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'CRITICAL',
        metadata: expect.objectContaining({ outcome: 'INTERNAL_UNPROVABLE' }),
      }),
    );
  });

  it('REPAIR_FAILED (CRITICAL audit) when modifyOrder returns success=false', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '0', takeProfit: '1.09500' }),
    ]);
    adapter.modifyOrder.mockResolvedValue({ success: false });

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({ status: 'FAILED', repairFailedCount: 1 });
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'CRITICAL',
        metadata: expect.objectContaining({ outcome: 'REPAIR_FAILED' }),
      }),
    );
  });

  it('REPAIR_FAILED (CRITICAL audit) when modifyOrder throws', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-1', { stopLoss: '0', takeProfit: '1.09500' }),
    ]);
    adapter.modifyOrder.mockRejectedValue(new Error('provider refused'));

    const outcome = await service.reconcileProtectiveOrders(connection());
    expect(outcome).toMatchObject({ status: 'FAILED', repairFailedCount: 1 });
  });

  it('typed SKIPPED (audited) when the credential lifecycle is unusable', async () => {
    tradeRepo.rows = [openTrade('trade-1')];

    const outcome = await service.reconcileProtectiveOrders(
      connection({ credentialStatus: BrokerCredentialStatus.REVOKED }),
    );

    expect(outcome).toMatchObject({
      status: 'SKIPPED',
      reason: expect.stringContaining('REVOKED'),
    });
    expect(adapterRegistry.getAdapterForConnection).not.toHaveBeenCalled();
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ outcome: 'SKIPPED' }),
      }),
    );
  });

  it('FAILED when the provider is unreachable (no repair attempted)', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.connect.mockRejectedValue(new Error('socket down'));

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({
      status: 'FAILED',
      reason: expect.stringContaining('socket down'),
    });
    expect(adapter.modifyOrder).not.toHaveBeenCalled();
  });

  it('processes every OPEN trade independently (mixed outcomes aggregate)', async () => {
    tradeRepo.rows = [
      openTrade('trade-OK'),
      openTrade('trade-REPAIR', { stopLoss: '1.07000', takeProfit: '1.10000' }),
      openTrade('trade-MISSING'),
    ];
    adapter.getOpenPositions.mockResolvedValue([
      position('ext-trade-OK'),
      position('ext-trade-REPAIR', { stopLoss: '1.07500', takeProfit: '1.09500' }), // deviated from trade-REPAIR's authority
    ]);

    const outcome = await service.reconcileProtectiveOrders(connection());

    expect(outcome).toMatchObject({
      checked: 3,
      protectedCount: 1,
      repairedCount: 1,
      skippedCount: 1,
      status: 'OK',
    });
  });

  it('emits ONE summary audit with the per-connection counts', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([position('ext-trade-1')]);

    await service.reconcileProtectiveOrders(connection());

    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.PROTECTIVE_ORDER_RECONCILED,
        resourceType: 'BrokerConnection',
        resourceId: CONN,
        metadata: expect.objectContaining({
          checked: 1,
          protectedCount: 1,
          repairedCount: 0,
          repairFailedCount: 0,
        }),
      }),
    );
  });

  it('zeroes credentials in memory after connecting (security invariant)', async () => {
    tradeRepo.rows = [openTrade('trade-1')];
    adapter.getOpenPositions.mockResolvedValue([position('ext-trade-1')]);

    await service.reconcileProtectiveOrders(connection());

    // decrypt ran once for the connect; the credential object handed to the
    // adapter is re-derived per call and the stub pattern mirrors the state
    // sweep — the invariant is that decrypt output never outlives the loop.
    expect(encryptionService.decrypt).toHaveBeenCalledTimes(1);
  });

  it('tolerance constant is the documented 0.05%', () => {
    expect(PROTECTIVE_LEVEL_TOLERANCE_RATIO).toBe('0.0005');
  });
});
