import type { OrderRuntimeOperationService } from '../runtime-handover/order-runtime-operation.service';
import { DataSource } from 'typeorm';
import {
  LiveDemoProfitProtectionService,
  evaluateLiveDemoAdverseProtection,
  evaluateContinuationRecoveryGrace,
  CONTINUATION_RECOVERY_GRACE_MINUTES,
  evaluateLiveDemoProfitLockTrendRecheck,
  evaluateLiveDemoThesisProtection,
  evaluateAlternativeDemoProfitLockShadow,
} from './live-demo-profit-protection.service';
import { BrokerService } from '../../broker/broker.service';
import { ExecutionService } from '../execution.service';
import { TradeCloseReason } from '../entities/trade.entity';
import { AuditService } from '../../audit/audit.service';
import { AuditAction } from '../../../common/enums/audit-action.enum';

describe('LiveDemoProfitProtectionService', () => {
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    trade_id: 'trade-1',
    user_id: 'user-1',
    broker_connection_id: 'conn-1',
    external_order_id: 'order-777',
    external_position_id: 'position-7001',
    instrument: 'EURUSD',
    direction: 'BUY',
    lot_size: '0.20',
    account_currency: 'EUR',
    max_favorable_pnl: '10.00',
    max_adverse_pnl: '-2.00',
    profit_giveback: '0.00',
    path_observation_count: 5,
    path_peak_observed_at: new Date('2026-10-28T09:00:00.000Z'),
    initial_risk_pnl: '9.00',
    stop_loss: '1.11250',
    take_profit: '1.11380',
    path_last_observed_at: new Date('2026-10-28T09:04:54.000Z'),
    opened_at: new Date('2026-10-28T09:01:00.000Z'),
    is_m1_strategy: true,
    strategy_route: 'TREND_CONTINUATION',
    ...overrides,
  });

  function harness(
    rows = [candidate()],
    currentPnl = '7.00',
    accountType = 'DEMO',
    m1Rows: Array<Record<string, unknown>> = [],
    currentPrice = '1.11340',
    thesisRows: Array<Record<string, unknown>> = [],
    auditService?: AuditService,
    feeRows: Array<Record<string, unknown>> = [],
    patienceRows: Array<Record<string, unknown>> = [],
    recoveryRows: Array<Record<string, unknown>> = [],
    brokerId = 'ctrader',
    existingRescueAuditRows: Array<Record<string, unknown>> = [],
    fxFamilyFeeRows: Array<Record<string, unknown>> = [],
    positionOverrides: Record<string, unknown> = {},
    runtime?: OrderRuntimeOperationService,
  ) {
    const query = jest.fn().mockImplementation(async (sql: string) => {
      if (sql.includes('fx_family_fees')) return fxFamilyFeeRows;
      if (sql.includes('past_fees')) return feeRows;
      if (sql.includes('AS same_side_continuation_at')) return patienceRows;
      if (sql.includes('AS aligned_m5')) return recoveryRows;
      if (sql.includes('FROM trading.trades t')) return rows;
      if (sql.includes('FROM trading.m1_tactical_decisions')) return thesisRows;
      if (sql.includes('FROM market_data.provider_quote_candles')) return m1Rows;
      if (sql.includes('FROM audit.audit_logs')) return existingRescueAuditRows;
      if (sql.includes('UPDATE trading.trades')) return [];
      return [];
    });
    const dataSource = { query } as unknown as DataSource;
    const brokerService = {
      getOpenPositionsForConnection: jest.fn().mockResolvedValue({
        connection: { id: 'conn-1', brokerId, accountType },
        positions: [
          {
            externalOrderId: 'position-7001',
            instrument: 'EURUSD',
            direction: 'BUY',
            lotSize: '0.20',
            openPrice: '1.11300',
            currentPrice,
            stopLoss: String(rows[0]?.stop_loss ?? '1.11250'),
            takeProfit: '1.11380',
            unrealisedPnl: currentPnl,
            markSource: 'PROVIDER',
            markIsStale: false,
            markObservedAt: new Date(Date.now() - 500),
            openedAt: new Date('2026-10-28T08:55:00.000Z'),
            commission: '0',
            swap: '0',
            ...positionOverrides,
          },
        ],
      }),
    } as unknown as BrokerService;
    const executionService = {
      closeTrade: jest.fn().mockResolvedValue({ status: 'CLOSED' }),
    } as unknown as ExecutionService;
    return {
      service: new LiveDemoProfitProtectionService(
        dataSource,
        brokerService,
        executionService,
        auditService,
        undefined,
        undefined,
        undefined,
        undefined,
        runtime,
      ),
      query,
      brokerService: brokerService as any,
      executionService: executionService as any,
    };
  }

  it('does not auto-start candidate profit protection and retains explicit five-second cadence', async () => {
    jest.useFakeTimers();
    const prior = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const h = harness(
        [candidate()],
        '7.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'ctrader',
        [],
        [],
        {},
        {} as OrderRuntimeOperationService,
      );
      const run = jest.spyOn(h.service, 'runOnce').mockResolvedValue(undefined);
      h.service.onModuleInit();
      await jest.advanceTimersByTimeAsync(30_000);
      expect(run).not.toHaveBeenCalled();
      const cycle = h.service.getManagedCycle();
      expect(cycle.intervalMs).toBe(5000);
      await cycle.run();
      expect(run).toHaveBeenCalledTimes(1);
      h.service.onModuleDestroy();
      expect(() => harness().service.getManagedCycle()).toThrow();
    } finally {
      process.env.NODE_ENV = prior;
      jest.useRealTimers();
    }
  });

  it('does not read or mutate positions whose protection worker is owned elsewhere', async () => {
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(false),
      beginAccountWork: jest.fn(),
      finishAccountWork: jest.fn(),
    };
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'ctrader',
      [],
      [],
      {},
      runtime as unknown as OrderRuntimeOperationService,
    );
    await h.service.runOnce();
    expect(runtime.canRunAccount).toHaveBeenCalledWith('conn-1');
    expect(h.brokerService.getOpenPositionsForConnection).not.toHaveBeenCalled();
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });
  it('pins protection ownership until the broker read and all group operations finish, even on failure', async () => {
    const claim = { connectionId: 'conn-1', generation: 1, workId: 'fixture-work' };
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(true),
      beginAccountWork: jest.fn().mockResolvedValue(claim),
      runClaimedAccountWork: jest.fn(async (_claim, run) => run()),
      finishAccountWork: jest.fn().mockResolvedValue(undefined),
    };
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'ctrader',
      [],
      [],
      {},
      runtime as unknown as OrderRuntimeOperationService,
    );
    h.brokerService.getOpenPositionsForConnection.mockImplementationOnce(async () => {
      expect(runtime.beginAccountWork).toHaveBeenCalledWith('conn-1');
      expect(runtime.runClaimedAccountWork).toHaveBeenCalledWith(claim, expect.any(Function));
      expect(runtime.finishAccountWork).not.toHaveBeenCalled();
      throw Error('native read failed');
    });
    await h.service.runOnce();
    expect(h.brokerService.getOpenPositionsForConnection).toHaveBeenCalledTimes(1);
    expect(runtime.finishAccountWork).toHaveBeenCalledWith(claim);
  });
  it('keeps the exact managed group claim during pending shadow observer work', async () => {
    const claim = { connectionId: 'conn-1', generation: 1, workId: 'fixture-work' };
    const runtime = {
      canRunAccount: jest.fn().mockResolvedValue(true),
      beginAccountWork: jest.fn().mockResolvedValue(claim),
      runClaimedAccountWork: jest.fn(async (_claim, run) => run()),
      finishAccountWork: jest.fn().mockResolvedValue(undefined),
    };
    const h = harness(
      [candidate()],
      '7.00',
      'LIVE',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'ctrader',
      [],
      [],
      {},
      runtime as unknown as OrderRuntimeOperationService,
    );
    let complete!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => (entered = resolve));
    const pending = new Promise<void>((resolve) => (complete = resolve));
    const observePosition = jest.fn(async () => {
      entered();
      await pending;
    });
    Object.defineProperty(h.service, 'apgIntegration', { value: { observePosition } });
    const run = h.service.runOnce();
    await ready;
    expect(runtime.finishAccountWork).not.toHaveBeenCalled();
    complete();
    await run;
    expect(runtime.finishAccountWork).toHaveBeenCalledWith(claim);
  });

  it('rescues only a verified owner DEMO Confirmed Reversal loss after a 0.34R peak', async () => {
    const previousOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    const previousFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE;
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE = 'enabled';
    try {
      const t = candidate({
        strategy_route: 'CONFIRMED_REVERSAL',
        account_currency: 'USD',
        direction: 'SELL',
        lot_size: '1.78',
        initial_risk_pnl: '89',
        max_favorable_pnl: '30.26',
        profit_giveback: '35.60',
        path_observation_count: 176,
        stop_loss: '1.09983',
        take_profit: '1.09853',
        opened_at: new Date('2026-10-28T09:01:00Z'),
      });
      const candles = [
        {
          bucket_time: new Date('2026-10-28T09:04:00Z'),
          open: '1.09930',
          high: '1.09942',
          low: '1.09929',
          close: '1.09941',
          sample_count: 30,
          positive_quote_sample_count: 30,
          last_quote_sample_at: new Date('2026-10-28T09:04:51Z'),
          spread_close: '0.00002',
          source: 'ctrader-broker-native',
        },
        {
          bucket_time: new Date('2026-10-28T09:03:00Z'),
          open: '1.09925',
          high: '1.09934',
          low: '1.09924',
          close: '1.09933',
          sample_count: 30,
          positive_quote_sample_count: 30,
          last_quote_sample_at: new Date('2026-10-28T09:03:50Z'),
          spread_close: '0.00002',
          source: 'ctrader-broker-native',
        },
        {
          bucket_time: new Date('2026-10-28T09:02:00Z'),
          open: '1.09917',
          high: '1.09926',
          low: '1.09916',
          close: '1.09925',
          sample_count: 30,
          positive_quote_sample_count: 0,
          last_quote_sample_at: null,
          spread_close: '0.00002',
          source: 'ctrader-broker-native',
        },
      ];
      const h = harness(
        [t],
        '-5.34',
        'DEMO',
        candles,
        '1.09932',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
        connection: { id: 'conn-1', brokerId: 'pepperstone-ctrader', accountType: 'DEMO' },
        positions: [
          {
            externalOrderId: 'position-7001',
            instrument: 'EURUSD',
            direction: 'SELL',
            lotSize: '1.78',
            openPrice: '1.09927',
            currentPrice: '1.09932',
            stopLoss: '1.09983',
            takeProfit: '1.09853',
            unrealisedPnl: '-5.34',
            commission: '-10.68',
            swap: '0',
          },
        ],
      });
      await h.service.runOnce(new Date('2026-10-28T09:05:10Z'));
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.AI_CLOSE_SIGNAL,
        expect.objectContaining({
          source: 'BROKER_ADVERSE_PROTECTION',
          reasonCode: 'pepperstone-owner-demo-confirmed-reversal-post-peak-loss-rescue-v1',
        }),
      );
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
      process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE = 'disabled';
      const disabled = harness(
        [t],
        '-5.34',
        'DEMO',
        candles,
        '1.09932',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      disabled.brokerService.getOpenPositionsForConnection.mockResolvedValue(
        await h.brokerService.getOpenPositionsForConnection.mock.results[0].value,
      );
      await disabled.service.runOnce(new Date('2026-10-28T09:05:10Z'));
      expect(disabled.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (previousOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = previousOwner;
      if (previousFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_POST_PEAK_ADVERSE_RESCUE = previousFlag;
    }
  });

  it('only applies the new owner USD Pepperstone DEMO adverse pilot to a qualified fresh two-bar loser', async () => {
    const oldFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT;
    const oldOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    try {
      const losing = candidate({
        account_currency: 'USD',
        strategy_route: 'CONFIRMED_REVERSAL',
        initial_risk_pnl: '10',
        max_favorable_pnl: '1',
        profit_giveback: '5',
        path_observation_count: 30,
      });
      const candles = [
        {
          bucket_time: new Date('2026-10-28T09:04:00Z'),
          open: '1.1131',
          high: '1.11315',
          low: '1.11270',
          close: '1.11274',
          sample_count: '80',
          positive_quote_sample_count: '75',
          last_quote_sample_at: new Date('2026-10-28T09:04:50Z'),
          spread_close: '0.00002',
          source: 'ctrader-broker-native',
        },
        {
          bucket_time: new Date('2026-10-28T09:03:00Z'),
          open: '1.11335',
          high: '1.11340',
          low: '1.11310',
          close: '1.11315',
          sample_count: '80',
          positive_quote_sample_count: '76',
          last_quote_sample_at: new Date('2026-10-28T09:03:54Z'),
          spread_close: '0.00002',
          source: 'ctrader-broker-native',
        },
      ];
      const h = harness(
        [losing],
        '-5.5',
        'DEMO',
        candles,
        '1.11270',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.AI_CLOSE_SIGNAL,
        expect.objectContaining({
          source: 'BROKER_ADVERSE_PROTECTION',
          reasonCode: 'pepperstone-demo-persistent-adverse-m1-cut-v1',
        }),
      );

      h.executionService.closeTrade.mockClear();
      // Removing one consecutive broker-live quote invalidates the cut.
      candles[1]!.positive_quote_sample_count = '0';
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();

      // A marked-to-market winner must remain managed by profit protection.
      candles[1]!.positive_quote_sample_count = '76';
      h.brokerService.getOpenPositionsForConnection.mockResolvedValueOnce({
        connection: { id: 'conn-1', brokerId: 'pepperstone-ctrader', accountType: 'DEMO' },
        positions: [
          {
            externalOrderId: 'position-7001',
            instrument: 'EURUSD',
            direction: 'BUY',
            lotSize: '0.20',
            openPrice: '1.113',
            currentPrice: '1.1133',
            stopLoss: '1.1125',
            takeProfit: '1.1138',
            unrealisedPnl: '5.5',
          },
        ],
      });
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();

      // An account other than the authenticated owner cannot gain pilot exits.
      losing.user_id = 'another-user';
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (oldFlag === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT = oldFlag;
      if (oldOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = oldOwner;
    }
  });

  it('never lets the Pepperstone adverse pilot close a LIVE position even when enabled', async () => {
    const oldFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT;
    const oldOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    try {
      const h = harness(
        [
          candidate({
            account_currency: 'USD',
            strategy_route: 'CONFIRMED_REVERSAL',
            initial_risk_pnl: '10',
            max_favorable_pnl: '0',
          }),
        ],
        '-6',
        'LIVE',
        [],
        '1.1127',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (oldFlag === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_PERSISTENT_ADVERSE_CUT = oldFlag;
      if (oldOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = oldOwner;
    }
  });

  it('records only a read-only rollover risk audit and never force-closes a losing DEMO position', async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const t = candidate({
      instrument: 'AUDUSD',
      direction: 'SELL',
      lot_size: '0.01',
      opened_at: new Date('2026-11-12T21:15:19.000Z'),
      max_favorable_pnl: '0',
      max_adverse_pnl: '-0.25',
      profit_giveback: '0.25',
      initial_risk_pnl: '0.48',
      stop_loss: '0.68101',
      take_profit: '0.67971',
    });
    const quote = [
      {
        bid: '0.68084',
        ask: '0.68086',
        observed_at: new Date('2026-11-12T21:55:05.000Z'),
      },
    ];
    const h = harness(
      [t],
      '-0.32',
      'DEMO',
      quote,
      '0.68086',
      [],
      auditService,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
      connection: { id: 'conn-1', brokerId: 'pepperstone-ctrader', accountType: 'DEMO' },
      positions: [
        {
          externalOrderId: 'position-7001',
          instrument: 'AUDUSD',
          direction: 'SELL',
          lotSize: '0.01',
          openPrice: '0.68053',
          currentPrice: '0.68086',
          stopLoss: '0.68101',
          takeProfit: '0.67971',
          unrealisedPnl: '-0.32',
          openedAt: new Date('2026-11-12T21:15:19Z'),
          commission: '0',
          swap: '0',
        },
      ],
    });
    await h.service.runOnce(new Date('2026-11-12T21:55:10Z'));
    // The intentionally non-blocking audit must not delay safety exits.
    for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining("source='ctrader-broker-native'"),
      ['conn-1', 'AUDUSD', '2026-11-12T21:55:10.000Z'],
    );
    expect(auditService.log as jest.Mock).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceType: 'Trade',
        resourceId: 'trade-1',
        metadata: expect.objectContaining({
          mode: 'SHADOW_ONLY',
          reason: 'NEAR_STOP_AND_ADVERSE',
          actualAction: 'HOLD_OR_EXISTING_BROKER_TP_SL',
          noBrokerTradeAuthority: true,
          modifiesOpenPositions: false,
        }),
      }),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('reads initial capital risk only from allocations made before position entry', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(h.query).toHaveBeenCalledWith(expect.stringContaining('ca0.created_at <= t.opened_at'));
  });

  it('persists peak/giveback telemetry and profit-protects a cTrader DEMO winner that retraces through its R floor', async () => {
    const h = harness([candidate()], '7.00');

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '10.00000000', '-2.00000000', '3.00000000', 6]),
    );
    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
  });

  it('classifies first legacy profit-lock crossing as SHADOW_ONLY without shortening full-TP winners', () => {
    const baseline = {
      previousObservationCount: 5,
      previousMaxFavorablePnl: 10,
      previousProfitGiveback: 0,
      maxFavorablePnl: 10,
      currentPnl: 7,
      initialRiskPnl: 9,
      isM1Strategy: true,
      strategyRoute: 'TREND_CONTINUATION' as const,
    };
    expect(evaluateAlternativeDemoProfitLockShadow(baseline)).toMatchObject({
      mode: 'SHADOW_ONLY',
      wouldClose: true,
      firstCrossing: true,
      protectedFloorPnl: '8.00',
      noTradeAuthority: true,
      modifiesExecution: false,
    });
    expect(evaluateAlternativeDemoProfitLockShadow({ ...baseline, currentPnl: 9 })).toMatchObject({
      wouldClose: false,
      firstCrossing: false,
    });
    expect(
      evaluateAlternativeDemoProfitLockShadow({ ...baseline, previousProfitGiveback: 3 }),
    ).toMatchObject({ wouldClose: true, firstCrossing: false });
    expect(
      evaluateAlternativeDemoProfitLockShadow({ ...baseline, previousObservationCount: 0 }),
    ).toMatchObject({ wouldClose: true, firstCrossing: false });
    expect(
      evaluateAlternativeDemoProfitLockShadow({ ...baseline, initialRiskPnl: null }),
    ).toMatchObject({ wouldClose: false, firstCrossing: false });
  });

  it('closes only the already-owned Pepperstone DEMO position under an explicitly enabled, positive-after-fee lock', async () => {
    const prior = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            max_favorable_pnl: '10.00',
            profit_giveback: '3.00',
            path_observation_count: 7,
            initial_risk_pnl: '25.00',
          }),
        ],
        '5.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
        [],
        [{ sample_count: 17, p90_cost_per_lot: '6.00' }],
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
      expect(h.query).toHaveBeenCalledWith(expect.stringContaining('fx_family_fees'), [
        'user-1',
        'conn-1',
        'EUR',
        '2026-10-28T09:05:00.000Z',
      ]);
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.PROFIT_PROTECTION,
      );
      expect(h.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE trading.trades'),
        expect.any(Array),
      );
    } finally {
      if (prior === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = prior;
    }
  });

  it('closes an existing Pepperstone DEMO EARLY_TRANSITION winner on verified 0.50R+ giveback with both flags', async () => {
    const previousNetFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    const previousAlternateFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK;
    const previousOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            instrument: 'USDJPY',
            account_currency: 'USD',
            lot_size: '3.18',
            strategy_route: 'EARLY_TRANSITION',
            max_favorable_pnl: '72.20',
            profit_giveback: '24.20',
            path_observation_count: 65,
            initial_risk_pnl: '99.7008973',
            stop_loss: '159.422',
            take_profit: '159.552',
            opened_at: new Date('2026-11-17T00:44:13Z'),
            path_last_observed_at: new Date('2026-11-17T00:50:00Z'),
          }),
        ],
        '39.30',
        'DEMO',
        [],
        '159.486',
        [],
        undefined,
        [{ sample_count: 9, p90_cost_per_lot: '6.00' }],
        [],
        [],
        'pepperstone-ctrader',
      );
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
        connection: { id: 'conn-1', brokerId: 'pepperstone-ctrader', accountType: 'DEMO' },
        positions: [
          {
            externalOrderId: 'position-7001',
            instrument: 'USDJPY',
            direction: 'BUY',
            lotSize: '3.18',
            openPrice: '159.472',
            currentPrice: '159.486',
            stopLoss: '159.422',
            takeProfit: '159.552',
            unrealisedPnl: '39.30',
            commission: '0',
            swap: '0',
          },
        ],
      });
      const trendReview = jest
        .spyOn(h.service as any, 'recordProfitLockTrendRecheck')
        .mockResolvedValue(undefined);
      // Research audit is supplied but must never delay the broker close.
      (h.service as any).auditService = { log: jest.fn().mockResolvedValue(undefined) };
      await h.service.runOnce(new Date('2026-11-17T00:50:05Z'));
      expect(trendReview).toHaveBeenCalledWith(
        expect.objectContaining({ instrument: 'USDJPY', strategy_route: 'EARLY_TRANSITION' }),
        new Date('2026-11-17T00:50:05Z'),
        39.3,
        99.7008973,
        expect.objectContaining({ entryPrice: '159.472', takeProfitPrice: '159.552' }),
        'pepperstone-ctrader',
      );
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.PROFIT_PROTECTION,
      );
      // Changing the owner-scoped identifier must revoke this new authority.
      process.env.VPS_FOREX_SCANNER_USER_ID = 'unrelated-user';
      h.executionService.closeTrade.mockClear();
      await h.service.runOnce(new Date('2026-11-17T00:50:10Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (previousOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = previousOwner;
      if (previousNetFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = previousNetFlag;
      if (previousAlternateFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK = previousAlternateFlag;
    }
  });

  it('requests earlier 75% USDJPY DEMO profit close only with owner-scoped tiered switch', async () => {
    const flags = [
      'IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK',
      'IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK',
      'IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION',
      'VPS_FOREX_SCANNER_USER_ID',
    ] as const;
    const before = Object.fromEntries(flags.map((f) => [f, process.env[f]]));
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    try {
      const trade = candidate({
        instrument: 'USDJPY',
        direction: 'SELL',
        account_currency: 'USD',
        lot_size: '3.18',
        strategy_route: 'EARLY_TRANSITION',
        max_favorable_pnl: '86.20',
        profit_giveback: '16.20',
        path_observation_count: 88,
        initial_risk_pnl: '99.69464595',
        stop_loss: '159.537',
        take_profit: '159.407',
        opened_at: new Date('2026-11-17T02:10:23Z'),
        path_last_observed_at: new Date('2026-11-17T02:17:48Z'),
      });
      const h = harness(
        [trade],
        '64.40',
        'DEMO',
        [],
        '159.454',
        [],
        undefined,
        [{ sample_count: 15, p90_cost_per_lot: '6.00' }],
        [],
        [],
        'pepperstone-ctrader',
      );
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
        connection: {
          id: 'conn-1',
          brokerId: 'pepperstone-ctrader',
          accountType: 'DEMO',
        },
        positions: [
          {
            externalOrderId: 'position-7001',
            instrument: 'USDJPY',
            direction: 'SELL',
            lotSize: '3.18',
            openPrice: '159.487',
            currentPrice: '159.454',
            stopLoss: '159.537',
            takeProfit: '159.407',
            unrealisedPnl: '64.40',
            commission: '0',
            swap: '0',
          },
        ],
      });
      await h.service.runOnce(new Date('2026-11-17T02:17:53Z'));
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.PROFIT_PROTECTION,
      );
      h.executionService.closeTrade.mockClear();

      // Identical snapshot would have been HELD with the legacy 55% floor.
      delete process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION;
      await h.service.runOnce(new Date('2026-11-17T02:17:58Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();

      // Wrong owner cannot enable the tighter DEMO close authority.
      process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION = 'enabled';
      process.env.VPS_FOREX_SCANNER_USER_ID = 'another-owner';
      await h.service.runOnce(new Date('2026-11-17T02:18:03Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      for (const flag of flags) {
        const value = before[flag];
        if (value === undefined) delete process.env[flag];
        else process.env[flag] = value;
      }
    }
  });

  it('leaves the same EARLY_TRANSITION giveback in SHADOW mode with the alternate flag disabled', async () => {
    const previousNetFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    const previousAlternateFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    delete process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK;
    try {
      const h = harness(
        [
          candidate({
            strategy_route: 'EARLY_TRANSITION',
            initial_risk_pnl: '9',
            max_favorable_pnl: '10',
            profit_giveback: '0',
            path_observation_count: 8,
          }),
        ],
        '7',
        'DEMO',
        [],
        '1.1134',
        [],
        undefined,
        [{ sample_count: 9, p90_cost_per_lot: '6' }],
        [],
        [],
        'pepperstone-ctrader',
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (previousNetFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = previousNetFlag;
      if (previousAlternateFlag === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK = previousAlternateFlag;
    }
  });

  it('protects only the owner-tagged guarded-continuation DEMO runner after a 0.50R peak', async () => {
    const oldNet = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    const oldOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    try {
      const row = candidate({
        strategy_route: 'TREND_CONTINUATION',
        guarded_pullback_continuation: true,
        account_currency: 'USD',
        max_favorable_pnl: '28',
        profit_giveback: '8',
        initial_risk_pnl: '40',
        path_observation_count: 9,
      });
      const h = harness(
        [row],
        '15',
        'DEMO',
        [],
        '1.1134',
        [],
        undefined,
        [{ sample_count: 9, p90_cost_per_lot: '5' }],
        [],
        [],
        'pepperstone-ctrader',
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.PROFIT_PROTECTION,
      );
      h.executionService.closeTrade.mockClear();
      (row as any).guarded_pullback_continuation = false;
      await h.service.runOnce(new Date('2026-10-28T09:05:05Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (oldNet === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = oldNet;
      if (oldOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = oldOwner;
    }
  });

  it('holds Pepperstone DEMO if round-trip fee evidence is missing even if gross profit is falling', async () => {
    const prior = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            max_favorable_pnl: '10',
            profit_giveback: '3',
            path_observation_count: 7,
            initial_risk_pnl: '25',
          }),
        ],
        '5.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = prior;
    }
  });

  it('never uses Pepperstone DEMO enablement to close a LIVE broker position', async () => {
    const prior = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            max_favorable_pnl: '10',
            profit_giveback: '3',
            path_observation_count: 7,
          }),
        ],
        '5.00',
        'LIVE',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
        [],
        [{ sample_count: 17, p90_cost_per_lot: '6' }],
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
      expect(h.query).not.toHaveBeenCalledWith(
        expect.stringContaining('fx_family_fees'),
        expect.anything(),
      );
    } finally {
      if (prior === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = prior;
    }
  });

  it('does not close with mismatched broker TP even when the feature is explicitly enabled', async () => {
    const prior = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            max_favorable_pnl: '10',
            profit_giveback: '3',
            path_observation_count: 7,
          }),
        ],
        '5.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
        [],
        [{ sample_count: 17, p90_cost_per_lot: '6' }],
      );
      const snapshot = await h.brokerService.getOpenPositionsForConnection('conn-1', 'user-1');
      snapshot.positions[0].takeProfit = '1.11400';
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue(snapshot);
      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (prior === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = prior;
    }
  });

  it('audits Pepperstone first hypothetical profit-lock crossing with causal fee evidence but NEVER exits', async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const h = harness(
      [candidate({ max_favorable_pnl: '10.00', profit_giveback: '0.00' })],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      auditService,
      [{ sample_count: 6, p90_cost_per_lot: '2.00' }],
      [],
      [],
      'pepperstone-ctrader',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
        resourceId: 'trade-1',
        metadata: expect.objectContaining({
          mode: 'SHADOW_ONLY',
          hypotheticalAction: 'WOULD_CLOSE',
          actualAction: 'HOLD_BROKER_TP_SL',
          hypotheticalGrossFloor: '8.00',
          estimatedBrokerCosts: 0.4,
          feeSampleCount: 6,
          noTradeAuthority: true,
          modifiesExecution: false,
        }),
      }),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('records Pepperstone DEMO peak and give-back using the order-position id without activating new exits', async () => {
    const h = harness(
      [
        candidate({
          external_position_id: null,
          external_order_id: 'position-7001',
          max_favorable_pnl: null,
          max_adverse_pnl: null,
          path_observation_count: null,
          initial_risk_pnl: '9.00',
        }),
      ],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.brokerService.getOpenPositionsForConnection).toHaveBeenCalledWith('conn-1', 'user-1');
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '7.00000000', '0.00000000', '0.00000000', 1]),
    );
    // Even if the old cTrader profit lock might close at this profit, the
    // newly supported Pepperstone provider remains observation-only.
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('uses a unique verified stored native position id for telemetry only when it differs from the trade order id', async () => {
    const previousNetProfitLock = process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    try {
      const h = harness(
        [
          candidate({
            external_position_id: null,
            external_order_id: '7001',
            verified_stored_position_id: '9001',
            lot_size: '0.20',
            fill_price: '1.11300',
            account_currency: 'USD',
            initial_risk_pnl: '10.00',
            max_favorable_pnl: '4.00',
            max_adverse_pnl: '-2.00',
            profit_giveback: '1.00',
            path_observation_count: 5,
          }),
        ],
        '2.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
        [],
        [],
        { externalOrderId: '9001' },
      );

      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

      const openTradesQueryCall = h.query.mock.calls.find(([sql]) =>
        String(sql).includes('FROM trading.trades t'),
      );
      const openTradesQuery = String(openTradesQueryCall?.[0] ?? '');
      expect(openTradesQuery).toContain('t.external_position_id IS NULL');
      expect(openTradesQuery).toContain('o.trade_id = t.id');
      expect(openTradesQuery).toContain('o.user_id = t.user_id');
      expect(openTradesQuery).toContain('o.broker_connection_id = t.broker_connection_id');
      expect(openTradesQuery).toContain("o.order_kind = 'MARKET'");
      expect(openTradesQuery).toContain("o.status = 'FILLED'");
      expect(openTradesQuery).toContain('o.provider_order_id = t.external_order_id');
      expect(openTradesQuery).toContain('o.filled_quantity = t.lot_size');
      expect(openTradesQuery).toContain('o.avg_fill_price = t.fill_price');
      expect(openTradesQuery).toContain('verified_order_position.candidate_count = 1');
      expect(openTradesQuery).toContain('verified_order_position.valid_count = 1');
      expect(h.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE trading.trades'),
        expect.arrayContaining(['trade-1', '4.00000000', '-2.00000000', '2.00000000', 6]),
      );
      // The enabled net-profit-lock route would normally inspect fees for this
      // profitable give-back candidate. A distinct stored position link may
      // restore telemetry only; it must not enter any exit/amendment path.
      expect(
        h.query.mock.calls.some(
          ([sql]) => String(sql).includes('past_fees') || String(sql).includes('fx_family_fees'),
        ),
      ).toBe(false);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (previousNetProfitLock === undefined)
        delete process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = previousNetProfitLock;
    }
  });

  it.each([
    ['instrument', { instrument: 'GBPUSD' }],
    ['direction', { direction: 'SELL' }],
    ['filled size', { lotSize: '0.30' }],
    ['opening price', { openPrice: '1.11400' }],
  ])(
    'does not persist recovered telemetry when broker position %s disagrees with the trade',
    async (_field, positionOverrides) => {
      const h = harness(
        [
          candidate({
            external_position_id: null,
            external_order_id: '7001',
            verified_stored_position_id: '9001',
            lot_size: '0.20',
            fill_price: '1.11300',
          }),
        ],
        '2.00',
        'DEMO',
        [],
        '1.11340',
        [],
        undefined,
        [],
        [],
        [],
        'pepperstone-ctrader',
        [],
        [],
        positionOverrides,
      );

      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

      expect(
        h.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE trading.trades')),
      ).toBe(false);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    },
  );

  it('fails closed when a distinct native position has no unique verified stored entry-order proof', async () => {
    const h = harness(
      [
        candidate({
          external_position_id: null,
          external_order_id: 'order-7001',
          verified_stored_position_id: null,
        }),
      ],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.query.mock.calls.some(([sql]) => String(sql).includes('UPDATE trading.trades'))).toBe(
      false,
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('records Pepperstone DEMO path observations without an R-at-stop estimate but cannot close', async () => {
    const h = harness(
      [candidate({ initial_risk_pnl: null, path_observation_count: null })],
      '-2.50',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '10.00000000', '-2.50000000', '12.50000000', 1]),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('does not manufacture a zero-P&L broker mark from null provider unrealised P&L', async () => {
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    const result = await h.brokerService.getOpenPositionsForConnection('conn-1', 'user-1');
    result.positions[0].unrealisedPnl = null;
    h.brokerService.getOpenPositionsForConnection.mockResolvedValue(result);
    await h.service.runOnce(new Date('2026-10-28T09:05:10.000Z'));
    expect(
      h.query.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('UPDATE trading.trades'),
      ),
    ).toBe(false);
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('records a Pepperstone DEMO profit-peak-to-loss M1-confirmed rescue hypothesis but never exits', async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const bars = [
      {
        bucket_time: new Date('2026-10-28T09:04:00.000Z'),
        open: '1.11275',
        high: '1.11277',
        low: '1.11257',
        close: '1.11260',
        sample_count: 22,
        positive_quote_sample_count: 22,
        last_quote_sample_at: new Date('2026-10-28T09:04:58Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:03:00.000Z'),
        open: '1.11288',
        high: '1.11290',
        low: '1.11270',
        close: '1.11274',
        sample_count: 18,
        positive_quote_sample_count: 18,
        last_quote_sample_at: new Date('2026-10-28T09:03:55Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:02:00.000Z'),
        open: '1.11303',
        high: '1.11305',
        low: '1.11284',
        close: '1.11288',
        sample_count: 20,
        positive_quote_sample_count: 20,
        last_quote_sample_at: new Date('2026-10-28T09:02:50Z'),
        source: 'ctrader-broker-native',
      },
    ];
    const h = harness(
      [
        candidate({
          max_favorable_pnl: '6.00',
          profit_giveback: '0.00',
          path_observation_count: 25,
          opened_at: new Date('2026-10-28T09:00:00Z'),
        }),
      ],
      '-3.00',
      'DEMO',
      bars,
      '1.11260',
      [],
      auditService,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:10.000Z'));
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM market_data.provider_quote_candles'),
      ['conn-1', 'EURUSD', expect.any(String)],
    );
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
        resourceId: 'trade-1',
        metadata: expect.objectContaining({
          artifact: 'pepperstone-demo-confirmed-peak-loss-rescue-shadow-v1',
          wouldReduceDrawdown: true,
          reason: 'CONFIRMED_PEAK_TO_LOSS_CANDIDATE',
          hypotheticalAction: 'WOULD_CLOSE_PEAK_TO_LOSS_RESCUE',
          actualAction: 'HOLD_BROKER_TP_SL',
          grantsExecution: false,
          modifiesExecution: false,
          noTradeAuthority: true,
        }),
      }),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it.each([
    ['late M1 confirmation after a prior loss-band crossing', []],
    ['already durably audited confirmed event', [{ id: 'existing-rescue-audit' }]],
  ])('records a confirmed Pepperstone rescue once: %s', async (_, existingAudit) => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const bars = [
      {
        bucket_time: new Date('2026-10-28T09:04:00Z'),
        open: '1.11275',
        high: '1.11277',
        low: '1.11257',
        close: '1.11260',
        sample_count: 22,
        positive_quote_sample_count: 22,
        last_quote_sample_at: new Date('2026-10-28T09:04:58Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:03:00Z'),
        open: '1.11288',
        high: '1.11290',
        low: '1.11270',
        close: '1.11274',
        sample_count: 18,
        positive_quote_sample_count: 18,
        last_quote_sample_at: new Date('2026-10-28T09:03:55Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:02:00Z'),
        open: '1.11303',
        high: '1.11305',
        low: '1.11284',
        close: '1.11288',
        sample_count: 20,
        positive_quote_sample_count: 20,
        last_quote_sample_at: new Date('2026-10-28T09:02:50Z'),
        source: 'ctrader-broker-native',
      },
    ];
    const h = harness(
      [
        candidate({
          max_favorable_pnl: '6.00',
          profit_giveback: '10.00', // previous observed mark was already below -0.25R
          path_observation_count: 25,
          opened_at: new Date('2026-10-28T09:00:00Z'),
        }),
      ],
      '-3.00',
      'DEMO',
      bars,
      '1.11260',
      [],
      auditService,
      [],
      [],
      [],
      'pepperstone-ctrader',
      existingAudit,
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:10Z'));
    expect(h.query).toHaveBeenCalledWith(expect.stringContaining('FROM audit.audit_logs'), [
      'user-1',
      AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
      'trade-1',
      'pepperstone-demo-confirmed-peak-loss-rescue-shadow-v1',
    ]);
    if (existingAudit.length === 0) {
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.DEMO_ALTERNATIVE_PROFIT_LOCK_SHADOW,
          metadata: expect.objectContaining({
            hypotheticalAction: 'WOULD_CLOSE_PEAK_TO_LOSS_RESCUE',
            modifiesExecution: false,
            noTradeAuthority: true,
          }),
        }),
      );
    } else {
      expect(auditService.log).not.toHaveBeenCalled();
    }
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('does not interpret stale/non-live M1 bars as a Pepperstone peak-to-loss rescue', async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const h = harness(
      [
        candidate({
          max_favorable_pnl: '6.00',
          profit_giveback: '0.00',
          path_observation_count: 25,
          opened_at: new Date('2026-10-28T09:00:00Z'),
        }),
      ],
      '-3.00',
      'DEMO',
      [],
      '1.11260',
      [],
      auditService,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:10.000Z'));
    expect(auditService.log).not.toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          hypotheticalAction: 'WOULD_CLOSE_PEAK_TO_LOSS_RESCUE',
        }),
      }),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('observes Pepperstone LIVE positions using shared telemetry without exit authority', async () => {
    const h = harness(
      [candidate()],
      '7.00',
      'LIVE',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(
      h.query.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('UPDATE trading.trades'),
      ),
    ).toBe(true);
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '10.00000000', '-2.00000000', '3.00000000', 6]),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it.each(['DEMO', 'LIVE'])('uses the same path arithmetic on %s', async (mode) => {
    const h = harness([candidate()], '7.00', mode);
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '10.00000000', '-2.00000000', '3.00000000', 6]),
    );
  });

  it.each(['stale', 'wrong-side', 'wrong-symbol', 'wrong-account'])(
    'ignores %s LIVE provider evidence',
    async (caseName) => {
      const h = harness([candidate()], '7.00', 'LIVE');
      const snapshot = await h.brokerService.getOpenPositionsForConnection('conn-1', 'user-1');
      if (caseName === 'stale') snapshot.positions[0].markIsStale = true;
      if (caseName === 'wrong-side') snapshot.positions[0].direction = 'SELL';
      if (caseName === 'wrong-symbol') snapshot.positions[0].instrument = 'GBPUSD';
      if (caseName === 'wrong-account') snapshot.connection.id = 'other-connection';
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue(snapshot);
      await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
      expect(h.query).not.toHaveBeenCalledWith(
        expect.stringContaining('UPDATE trading.trades'),
        expect.anything(),
      );
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    },
  );

  it('does not accept unrelated DEMO brokers into cTrader profit-path telemetry', async () => {
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      [],
      '1.11340',
      [],
      undefined,
      [],
      [],
      [],
      'metatrader5',
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(
      h.query.mock.calls.some((call: unknown[]) =>
        String(call[0]).includes('UPDATE trading.trades'),
      ),
    ).toBe(false);
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('records a causal DEMO profit-lock trend check without delaying or overriding the close', async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const m1Rows = [
      {
        bucket_time: new Date('2026-10-28T09:04:00.000Z'),
        open: '1.11320',
        high: '1.11330',
        low: '1.11319',
        close: '1.11329',
        sample_count: 30,
        positive_quote_sample_count: 30,
        last_quote_sample_at: new Date('2026-10-28T09:04:20.000Z'),
        spread_close: '0.00002',
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:03:00.000Z'),
        open: '1.11315',
        high: '1.11321',
        low: '1.11314',
        close: '1.11320',
        sample_count: 32,
        positive_quote_sample_count: 32,
        last_quote_sample_at: new Date('2026-10-28T09:03:20.000Z'),
        spread_close: '0.00002',
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:02:00.000Z'),
        open: '1.11310',
        high: '1.11316',
        low: '1.11309',
        close: '1.11315',
        sample_count: 26,
        positive_quote_sample_count: 26,
        last_quote_sample_at: new Date('2026-10-28T09:02:20.000Z'),
        spread_close: '0.00002',
        source: 'ctrader-broker-native',
      },
    ];
    const thesisRows = [
      {
        direction: 'BUY',
        evaluated_at: new Date('2026-10-28T09:04:40.000Z'),
        execution_authority: 'BROKER_NATIVE',
        blockers: [],
        governance: {},
        plan_b_strategy_route: 'TREND_CONTINUATION',
        authority_executable: true,
        expert_direction: 'BUY',
        expert_all_broker_native: true,
        expert_long_votes: 3,
        expert_short_votes: 0,
        expert_ensemble_confidence: 0.81,
        expert_freshness_seconds: 9,
      },
    ];
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      m1Rows,
      '1.11340',
      thesisRows,
      auditService as unknown as AuditService,
      [{ sample_count: '12', p90_cost_per_lot: '8.00' }],
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.DEMO_PROFIT_LOCK_TREND_RECHECK,
        resourceId: 'trade-1',
        metadata: expect.objectContaining({
          mode: 'SHADOW_ONLY',
          recommendation: 'HOLD_CANDIDATE',
          reason: 'CONTINUATION_CANDIDATE',
          runnerShadow: expect.objectContaining({
            mode: 'SHADOW_ONLY',
            eligibleForFurtherResearch: true,
            reason: 'BROKER_VALIDATION_REQUIRED',
            estimatedBrokerCosts: 1.6,
            feeSampleCount: 12,
            noTradeAuthority: true,
          }),
          runnerCostEvidence: 'RECENT_CLOSED_TRADES_BEFORE_DECISION',
          originalCloseReason: TradeCloseReason.PROFIT_PROTECTION,
          noTradeAuthority: true,
        }),
      }),
    );
    expect(h.executionService.closeTrade.mock.invocationCallOrder[0]).toBeLessThan(
      auditService.log.mock.invocationCallOrder[0]!,
    );
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('positive_quote_sample_count'),
      expect.any(Array),
    );
    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('last_quote_sample_at'),
      expect.any(Array),
    );
    const feeSql = h.query.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes('past_fees'),
    );
    expect(String(feeSql?.[0])).toContain('t.closed_at < $4::timestamptz');
    expect(feeSql?.[1]).toEqual(['conn-1', 'EURUSD', 'EUR', '2026-10-28T09:05:00.000Z']);
  });

  it('audits protected patience despite a blocked new-entry thesis without postponing the real close', async () => {
    const observedAt = new Date('2026-10-28T09:05:00.000Z');
    const m1Rows = [
      {
        bucket_time: new Date('2026-10-28T09:04:00.000Z'),
        open: '1.11320',
        high: '1.11331',
        low: '1.11318',
        close: '1.11330',
        sample_count: 30,
        positive_quote_sample_count: 12,
        last_quote_sample_at: new Date('2026-10-28T09:04:55.000Z'),
        spread_close: '0.00002',
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-10-28T09:03:00.000Z'),
        open: '1.11310',
        high: '1.11321',
        low: '1.11309',
        close: '1.11320',
        sample_count: 31,
        positive_quote_sample_count: 15,
        last_quote_sample_at: new Date('2026-10-28T09:03:54.000Z'),
        spread_close: '0.00002',
        source: 'ctrader-broker-native',
      },
    ];
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      m1Rows,
      '1.11340',
      [
        {
          direction: 'BUY',
          evaluated_at: new Date('2026-10-28T09:04:45.000Z'),
          execution_authority: 'NONE',
          blockers: ['DRIFT_OUT_OF_DISTRIBUTION', 'MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          governance: {},
          plan_b_strategy_route: 'TREND_CONTINUATION',
          authority_executable: false,
        },
      ],
      auditService as unknown as AuditService,
      [{ sample_count: '12', p90_cost_per_lot: '8.00' }],
      [
        {
          same_side_continuation_at: new Date('2026-10-28T09:03:00.000Z'),
          opposite_executable_reversal: false,
        },
      ],
    );

    await h.service.runOnce(observedAt);

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          recommendation: 'CLOSE_CANDIDATE',
          reason: 'THESIS_NOT_EXECUTABLE',
          protectedGraceShadow: expect.objectContaining({
            mode: 'SHADOW_ONLY',
            wouldConsiderBrokerProtectedGrace: true,
            requiresVerifiedBrokerProfitStop: true,
            maxGraceSeconds: 180,
            noTradeAuthority: true,
            modifiesExecution: false,
          }),
          protectedGraceRunnerShadow: expect.objectContaining({
            mode: 'SHADOW_ONLY',
            reason: 'BROKER_VALIDATION_REQUIRED',
            eligibleForFurtherResearch: true,
            noTradeAuthority: true,
          }),
        }),
      }),
    );
    expect(h.executionService.closeTrade.mock.invocationCallOrder[0]).toBeLessThan(
      auditService.log.mock.invocationCallOrder[0]!,
    );
    const sqlCall = h.query.mock.calls.find((call: unknown[]) =>
      String(call[0]).includes('AS same_side_continuation_at'),
    );
    expect(String(sqlCall?.[0])).toContain('evaluated_at <= $5::timestamptz');
    expect(sqlCall?.[1]).toEqual(['user-1', 'conn-1', 'EURUSD', 'BUY', observedAt.toISOString()]);
  });

  it('rejects shadow HOLD when quote samples were recorded after the decision', async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const h = harness(
      [candidate()],
      '7.00',
      'DEMO',
      [
        {
          bucket_time: new Date('2026-10-28T09:04:00.000Z'),
          open: '1.11320',
          high: '1.11330',
          low: '1.11319',
          close: '1.11329',
          sample_count: 20,
          positive_quote_sample_count: 20,
          last_quote_sample_at: new Date('2026-10-28T09:05:20.000Z'),
          source: 'ctrader-broker-native',
        },
      ],
      '1.11340',
      [],
      audit as unknown as AuditService,
    );
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          recommendation: 'CLOSE_CANDIDATE',
          noTradeAuthority: true,
          m1LiveQuoteBars: 0,
        }),
      }),
    );
  });

  it('does not propose continuation on stale or backfilled-only trend evidence', () => {
    const observedAt = new Date('2026-10-28T09:05:00.000Z');
    const thesis = {
      direction: 'BUY' as const,
      evaluatedAt: new Date('2026-10-28T09:04:40.000Z'),
      executionAuthority: 'BROKER_NATIVE',
      blockers: [],
      planBStrategyRoute: 'TREND_CONTINUATION' as const,
      authorityExecutable: true,
      trainedExpert: {
        direction: 'BUY' as const,
        allBrokerNative: true,
        longVotes: 3,
        shortVotes: 0,
        ensembleConfidence: 0.81,
        freshnessSeconds: 9,
      },
    };
    const m1Evidence = {
      completedBars: 3,
      adverseBars: 0,
      alignedLatestBodyPressure: 0.8,
      alignedMomentum3: 0.35,
      latestAgeSeconds: 0,
      liveQuoteBars: 0,
    };
    expect(
      evaluateLiveDemoProfitLockTrendRecheck({
        tradeDirection: 'BUY',
        observedAt,
        latestThesis: thesis,
        m1Evidence,
      }),
    ).toMatchObject({
      wouldHoldIfEnabled: false,
      reason: 'M1_LIVE_EVIDENCE_MISSING',
    });
    expect(
      evaluateLiveDemoProfitLockTrendRecheck({
        tradeDirection: 'BUY',
        observedAt,
        latestThesis: { ...thesis, evaluatedAt: new Date('2026-10-28T09:02:00.000Z') },
        m1Evidence: { ...m1Evidence, liveQuoteBars: 3 },
      }),
    ).toMatchObject({ wouldHoldIfEnabled: false, reason: 'THESIS_STALE' });
    expect(
      evaluateLiveDemoProfitLockTrendRecheck({
        tradeDirection: 'BUY',
        observedAt,
        latestThesis: { ...thesis, direction: 'SELL' },
        m1Evidence: { ...m1Evidence, liveQuoteBars: 3 },
      }),
    ).toMatchObject({ wouldHoldIfEnabled: false, reason: 'THESIS_OPPOSES_TRADE' });
  });

  it('observes but does not close an M1 trade before the 0.395R rescue floor is armed', async () => {
    const h = harness([candidate({ max_favorable_pnl: '3.00', max_adverse_pnl: '-1.00' })], '2.50');

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE trading.trades'),
      expect.arrayContaining(['trade-1', '3.00000000', '-1.00000000', '0.50000000', 6]),
    );
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
  });

  it('profit-protects a DEMO M1 trade inside the 0.395R sampling-tolerance band', async () => {
    const h = harness([candidate({ max_favorable_pnl: '3.56', max_adverse_pnl: '-1.00' })], '1.42');

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
  });

  it('defers confirmed-reversal profit protection below 1.00R but arms it at 1.00R', async () => {
    const belowFloor = harness(
      [
        candidate({
          strategy_route: 'CONFIRMED_REVERSAL',
          max_favorable_pnl: '8.99',
          max_adverse_pnl: '-1.00',
        }),
      ],
      '6.73',
    );

    await belowFloor.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(belowFloor.executionService.closeTrade).not.toHaveBeenCalled();

    const atFloor = harness(
      [
        candidate({
          strategy_route: 'CONFIRMED_REVERSAL',
          max_favorable_pnl: '9.00',
          max_adverse_pnl: '-1.00',
        }),
      ],
      '7.19',
    );

    await atFloor.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(atFloor.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
  });

  it('still arms early-transition profit protection at 0.75R', async () => {
    const h = harness(
      [
        candidate({
          strategy_route: 'EARLY_TRANSITION',
          max_favorable_pnl: '6.75',
          max_adverse_pnl: '-1.00',
        }),
      ],
      '5.05',
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
  });

  it('keeps sub-0.75R profit protection for trend continuation', async () => {
    const h = harness(
      [candidate({ strategy_route: 'TREND_CONTINUATION', max_favorable_pnl: '5.00' })],
      '3.49',
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.PROFIT_PROTECTION,
    );
  });

  it('loads the originating Plan-B route for route-aware profit protection', async () => {
    const h = harness([candidate()], '7.00');
    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));
    const tradeLoadSql = String(
      h.query.mock.calls.find((call: unknown[]) =>
        String(call[0]).includes('FROM trading.trades t'),
      )?.[0] ?? '',
    );
    expect(tradeLoadSql).toContain('strategy_route');
    expect(tradeLoadSql).toContain('multimodel_plan_b_route');
  });

  it('closes a materially losing DEMO trade when completed broker-native M1 evidence confirms thesis failure', async () => {
    const h = harness(
      [candidate({ max_favorable_pnl: '0.50', max_adverse_pnl: '-5.00' })],
      '-5.00',
      'DEMO',
      [
        {
          bucket_time: new Date('2026-10-28T09:03:00.000Z'),
          open: '1.1000',
          high: '1.1001',
          low: '1.0994',
          close: '1.0995',
          sample_count: 10,
          source: 'ctrader-broker-native',
        },
        {
          bucket_time: new Date('2026-10-28T09:02:00.000Z'),
          open: '1.1005',
          high: '1.1006',
          low: '1.0999',
          close: '1.1000',
          sample_count: 9,
          source: 'ctrader-broker-native',
        },
        {
          bucket_time: new Date('2026-10-28T09:01:00.000Z'),
          open: '1.1008',
          high: '1.1009',
          low: '1.1004',
          close: '1.1005',
          sample_count: 8,
          source: 'ctrader-broker-native',
        },
      ],
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:10.000Z'));

    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM market_data.provider_quote_candles'),
      ['conn-1', 'EURUSD', expect.any(String)],
    );
    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      { source: 'BROKER_ADVERSE_PROTECTION', reasonCode: 'ADVERSE_THESIS_FAILED' },
    );
  });

  it('closes a recovered DEMO position immediately when its authoritative stop was already crossed', async () => {
    const h = harness(
      [candidate({ max_favorable_pnl: '0.50', max_adverse_pnl: '-12.00' })],
      '-12.00',
      'DEMO',
      [],
      '1.11240',
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:10.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.STOP_LOSS_HIT,
    );
    expect(h.query).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM market_data.provider_quote_candles'),
      expect.anything(),
    );
  });

  it('harvests a positive DEMO trade when the latest fresh broker-native expert vote is unanimously opposite', async () => {
    const h = harness(
      [candidate({ max_favorable_pnl: '1.50', max_adverse_pnl: '-1.00' })],
      '1.50',
      'DEMO',
      [],
      '1.11340',
      [
        {
          direction: 'SELL',
          evaluated_at: new Date('2026-10-28T09:04:30.000Z'),
          execution_authority: 'NONE',
          blockers: ['MULTIMODEL_PLAN_B_NOT_ADMITTED'],
          governance: {
            multimodelEnsemble: { strategyRoute: 'EARLY_TRANSITION' },
            multimodelAuthority: { executable: false },
            multimodelTrainedExpert: {
              direction: 'SELL',
              allBrokerNative: true,
              longVotes: 0,
              shortVotes: 3,
              ensembleConfidence: 0.74,
              freshnessSeconds: 30,
            },
          },
        },
      ],
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM trading.m1_tactical_decisions'),
      ['user-1', 'conn-1', 'EURUSD', expect.any(String)],
    );
    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      { source: 'BROKER_THESIS_PROTECTION', reasonCode: 'OPPOSITE_EXPERT_PROFIT_HARVEST' },
    );
  });

  it('cuts a mid-loss DEMO trade after the confirmed-reversal recovery window expires', async () => {
    const h = harness(
      [candidate({ max_favorable_pnl: '0.50', max_adverse_pnl: '-2.50' })],
      '-2.50',
      'DEMO',
      [],
      '1.11340',
      [
        {
          direction: 'SELL',
          evaluated_at: new Date('2026-10-28T09:04:10.000Z'),
          execution_authority: 'BROKER_NATIVE',
          blockers: [],
          governance: {
            multimodelEnsemble: { strategyRoute: 'CONFIRMED_REVERSAL' },
            multimodelAuthority: { executable: true },
            multimodelTrainedExpert: {
              direction: 'SELL',
              allBrokerNative: true,
              longVotes: 0,
              shortVotes: 3,
              ensembleConfidence: 0.72,
              freshnessSeconds: 50,
            },
          },
        },
      ],
    );

    await h.service.runOnce(new Date('2026-10-28T09:05:00.000Z'));

    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      { source: 'BROKER_THESIS_PROTECTION', reasonCode: 'CONFIRMED_REVERSAL_GRACE_EXPIRED' },
    );
    expect(h.query).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM market_data.provider_quote_candles'),
      expect.anything(),
    );
  });

  it('defers the 08:51 EURUSD BUY only if the latest two broker-native M1 minutes are truly quoted', async () => {
    const observedAt = new Date('2026-11-09T08:51:05.000Z');
    const candles = [
      {
        bucket_time: new Date('2026-11-09T08:50:00Z'),
        open: '1.11863',
        high: '1.11863',
        low: '1.11848',
        close: '1.11851',
        sample_count: 21,
        positive_quote_sample_count: 21,
        last_quote_sample_at: new Date('2026-11-09T08:50:58Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-11-09T08:49:00Z'),
        open: '1.11868',
        high: '1.11872',
        low: '1.11866',
        close: '1.11866',
        sample_count: 16,
        positive_quote_sample_count: 16,
        last_quote_sample_at: new Date('2026-11-09T08:49:59Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-11-09T08:48:00Z'),
        open: '1.11881',
        high: '1.11892',
        low: '1.11869',
        close: '1.11870',
        sample_count: 25,
        positive_quote_sample_count: 25,
        last_quote_sample_at: new Date('2026-11-09T08:48:59Z'),
        source: 'ctrader-broker-native',
      },
    ];
    const buy = candidate({
      opened_at: new Date('2026-11-09T08:48:29.000Z'),
      stop_loss: '1.11827',
      max_favorable_pnl: '0',
      max_adverse_pnl: '-5.00',
      initial_risk_pnl: '8',
      is_m1_strategy: true,
      strategy_route: 'TREND_CONTINUATION',
    });
    const aligned = [
      { created_at: new Date('2026-11-09T08:50:29Z'), aligned_m5: '1', aligned_m15: '1' },
    ];
    const h = harness([buy], '-4.96', 'DEMO', candles, '1.11851', [], undefined, [], [], aligned);
    await h.service.runOnce(observedAt);
    expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    expect(h.query).toHaveBeenCalledWith(expect.stringContaining('AS aligned_m5'), [
      'user-1',
      'conn-1',
      'EURUSD',
      'BUY',
      observedAt.toISOString(),
    ]);
    // Grace is tied to opened_at, not renewed by subsequent scheduler scans.
    // Recheck using a NEW harness with later fully completed broker-native
    // M1 bars; never inject future data into the first evaluation.
    const laterCandles = [
      {
        ...candles[0],
        bucket_time: new Date('2026-11-09T08:52:00Z'),
        open: '1.11863',
        high: '1.11864',
        low: '1.11848',
        close: '1.11851',
        last_quote_sample_at: new Date('2026-11-09T08:52:58Z'),
      },
      {
        ...candles[1],
        bucket_time: new Date('2026-11-09T08:51:00Z'),
        open: '1.11865',
        high: '1.11865',
        low: '1.11853',
        close: '1.11855',
        last_quote_sample_at: new Date('2026-11-09T08:51:58Z'),
      },
      candles[0],
    ];
    const hLater = harness(
      [buy],
      '-4.96',
      'DEMO',
      laterCandles,
      '1.11851',
      [],
      undefined,
      [],
      [],
      aligned,
    );
    await hLater.service.runOnce(new Date('2026-11-09T08:53:01Z'));
    expect(hLater.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      { source: 'BROKER_ADVERSE_PROTECTION', reasonCode: 'ADVERSE_THESIS_FAILED' },
    );
  });

  it('does not let a stalled M5/M15 research query block an otherwise required protective close', async () => {
    const currentAt = new Date('2026-11-09T08:51:05Z');
    const bars = [
      {
        bucket_time: new Date('2026-11-09T08:50:00Z'),
        open: '1.11863',
        high: '1.11863',
        low: '1.11848',
        close: '1.11851',
        sample_count: 21,
        positive_quote_sample_count: 21,
        last_quote_sample_at: new Date('2026-11-09T08:50:58Z'),
        source: 'ctrader-broker-native',
      },
      {
        bucket_time: new Date('2026-11-09T08:49:00Z'),
        open: '1.11868',
        high: '1.11872',
        low: '1.11866',
        close: '1.11866',
        sample_count: 16,
        positive_quote_sample_count: 16,
        last_quote_sample_at: new Date('2026-11-09T08:49:59Z'),
        source: 'ctrader-broker-native',
      },
    ];
    const buy = candidate({
      opened_at: new Date('2026-11-09T08:48:29Z'),
      stop_loss: '1.11827',
      max_favorable_pnl: '0',
      initial_risk_pnl: '8',
      is_m1_strategy: true,
      strategy_route: 'TREND_CONTINUATION',
    });
    const h = harness([buy], '-4.96', 'DEMO', bars, '1.11851');
    const originalQuery = h.query.getMockImplementation()!;
    h.query.mockImplementation((sql: string, ...args: unknown[]) => {
      if (sql.includes('AS aligned_m5')) return new Promise(() => undefined);
      return originalQuery(sql, ...args);
    });
    const started = Date.now();
    await h.service.runOnce(currentAt);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(h.executionService.closeTrade).toHaveBeenCalledWith(
      'trade-1',
      'user-1',
      TradeCloseReason.AI_CLOSE_SIGNAL,
      { source: 'BROKER_ADVERSE_PROTECTION', reasonCode: 'ADVERSE_THESIS_FAILED' },
    );
  });

  describe('separate exact-account LIVE profit protection', () => {
    const now = new Date('2026-10-28T09:05:00.000Z');
    const keys = [
      'IREXPRO_OWNER_LIVE_PROFIT_PROTECTION',
      'IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_APPROVED_FROM',
      'IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_CONNECTION_ID',
      'VPS_FOREX_SCANNER_USER_ID',
    ] as const;
    let saved: Record<string, string | undefined>;
    beforeEach(() => {
      saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      jest.spyOn(Date, 'now').mockReturnValue(now.getTime());
      process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION = 'enabled';
      process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_APPROVED_FROM = '2026-10-28T08:00:00Z';
      process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION_CONNECTION_ID = 'conn-1';
      process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    });
    afterEach(() => {
      jest.restoreAllMocks();
      for (const k of keys) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    });

    function liveHarness(
      rowChange: Record<string, unknown> = {},
      connectionChange: Record<string, unknown> = {},
      positionChange: Record<string, unknown> = {},
    ) {
      const row = candidate({
        account_currency: 'USD',
        lot_size: '0.01',
        live_initial_risk_pnl: '1',
        fill_price: '1.11300',
        trade_intent_id: 'intent-1',
        max_favorable_pnl: '1.1',
        path_peak_observed_at: new Date('2026-10-28T09:03:00Z'),
        ...rowChange,
      });
      const h = harness([row], '0.20', 'LIVE');
      const connection = {
        id: 'conn-1',
        userId: 'user-1',
        brokerId: 'pepperstone-ctrader',
        providerBrokerIdentity: 'pepperstone',
        accountType: 'LIVE',
        accountCurrency: 'USD',
        status: 'CONNECTED',
        authorizationStatus: 'ACTIVE',
        credentialStatus: 'VERIFIED',
        credentialGeneration: 3,
        deletedAt: null,
        ...connectionChange,
      };
      const position = {
        externalOrderId: 'position-7001',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '0.01',
        openPrice: '1.11300',
        currentPrice: '1.11340',
        stopLoss: '1.11250',
        takeProfit: '1.11380',
        unrealisedPnl: '0.20',
        markObservedAt: new Date(now.getTime() - 500),
        markSource: 'PROVIDER',
        markIsStale: false,
        ...positionChange,
      };
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
        connection,
        positions: [position],
      });
      h.brokerService.findConnectionById = jest.fn().mockResolvedValue(connection);
      return { ...h, connection, position };
    }

    it.each(['EARLY_TRANSITION', 'TREND_CONTINUATION', 'CONFIRMED_REVERSAL'])(
      'routes an independently approved %s existing position through the durable close boundary',
      async (strategy_route) => {
        const h = liveHarness({ strategy_route });
        await h.service.runOnce(now);
        expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
        expect(h.executionService.closeTrade).toHaveBeenCalledWith(
          'trade-1',
          'user-1',
          TradeCloseReason.PROFIT_PROTECTION,
        );
      },
    );

    it('accepts the canonical FX slash alias without broadening symbol identity', async () => {
      const h = liveHarness({}, {}, { instrument: 'EUR/USD' });
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
    });

    it('does not infer original protection from a symmetric native barrier shift', async () => {
      const h = liveHarness({}, {}, { stopLoss: '1.11247', takeProfit: '1.11377' });
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    });

    it('protects a LIVE position when the broker echo carries wire-double formatting artifacts', async () => {
      // String(wireDouble) can emit a 16-digit representation that never
      // compares exactly equal to the stored numeric(18,8) value.
      const h = liveHarness(
        {},
        {},
        { stopLoss: '1.1125000000000002', takeProfit: '1.1137999999999998' },
      );
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).toHaveBeenCalledTimes(1);
    });

    it('does not act on a broker mark that predates the trade opening', async () => {
      const h = liveHarness({ opened_at: new Date(now.getTime() - 100) });
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    });

    it('default off remains observation-only', async () => {
      delete process.env.IREXPRO_OWNER_LIVE_PROFIT_PROTECTION;
      const h = liveHarness();
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
      expect(h.query).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE trading.trades'),
        expect.anything(),
      );
    });

    it.each([
      [{}, { userId: 'foreign-owner' }, {}],
      [{}, { accountType: 'LIVE', authorizationStatus: 'CONNECTED' }, {}],
      [{}, { credentialStatus: 'ROTATED' }, {}],
      [{}, { id: 'foreign-connection' }, {}],
      [{}, {}, { markObservedAt: null }],
      [{}, {}, { markIsStale: true }],
      [{}, {}, { markSource: 'REST_M5' }],
      [{}, {}, { lotSize: '0.02' }],
      [{}, {}, { stopLoss: '1.11200' }],
      [{}, {}, { direction: 'SELL' }],
      [{ live_initial_risk_pnl: null }, {}, {}],
      [{ opened_at: new Date('2026-10-28T07:00:00Z') }, {}, {}],
      [{ external_position_id: null }, {}, {}],
    ])('refuses unapproved or unproven LIVE scope: %o %o %o', async (row, connection, position) => {
      const h = liveHarness(row, connection, position);
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    });

    it('refuses when the account credential generation changes before the close', async () => {
      const h = liveHarness();
      h.brokerService.findConnectionById.mockResolvedValue({
        ...h.connection,
        credentialGeneration: 4,
      });
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    });

    it('refuses ambiguous provider position identity', async () => {
      const h = liveHarness();
      h.brokerService.getOpenPositionsForConnection.mockResolvedValue({
        connection: h.connection,
        positions: [h.position, h.position],
      });
      await h.service.runOnce(now);
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    });
  });
  it('reviews owner DEMO position once per minute without delaying an already-due profit close', async () => {
    const fields = [
      'IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR',
      'IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK',
      'IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK',
      'IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION',
      'VPS_FOREX_SCANNER_USER_ID',
    ] as const;
    const original = Object.fromEntries(fields.map((k) => [k, process.env[k]]));
    process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_NET_PROFIT_LOCK = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_ALTERNATE_NET_PROFIT_LOCK = 'enabled';
    process.env.IREXPRO_PEPPERSTONE_DEMO_TIERED_RETENTION = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const ownerTrade = candidate({
      account_currency: 'USD',
      strategy_route: 'CONFIRMED_REVERSAL',
      initial_risk_pnl: '9',
      max_favorable_pnl: '10',
    });
    try {
      const h = harness(
        [ownerTrade],
        '7.00',
        'DEMO',
        [],
        '1.1134',
        [],
        auditService,
        [{ sample_count: 9, p90_cost_per_lot: '6.00' }],
        [],
        [],
        'pepperstone-ctrader',
      );
      const monitor = jest
        .spyOn(h.service as any, 'recordPepperstoneDemoExitMonitor')
        .mockResolvedValue(undefined);
      const observed = new Date('2026-10-28T09:05:00.000Z');
      await h.service.runOnce(observed);
      expect(monitor).toHaveBeenCalledTimes(1);
      expect(monitor).toHaveBeenCalledWith(
        expect.objectContaining({ strategy_route: 'CONFIRMED_REVERSAL' }),
        observed,
        7,
        10,
        expect.objectContaining({ direction: 'BUY' }),
      );
      expect(h.executionService.closeTrade).toHaveBeenCalledWith(
        'trade-1',
        'user-1',
        TradeCloseReason.PROFIT_PROTECTION,
      );
      await h.service.runOnce(new Date('2026-10-28T09:05:20.000Z'));
      expect(monitor).toHaveBeenCalledTimes(1);
      const differentBroker = harness(
        [ownerTrade],
        '7.00',
        'LIVE',
        [],
        '1.1134',
        [],
        auditService,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      const noLiveMonitor = jest
        .spyOn(differentBroker.service as any, 'recordPepperstoneDemoExitMonitor')
        .mockResolvedValue(undefined);
      await differentBroker.service.runOnce(observed);
      expect(noLiveMonitor).not.toHaveBeenCalled();
    } finally {
      for (const key of fields) {
        if (original[key] === undefined) delete process.env[key];
        else process.env[key] = original[key];
      }
    }
  });

  it('samples early low-peak owner DEMO positions instead of waiting for 0.25R', async () => {
    const oldFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR;
    const oldOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    try {
      const h = harness(
        [
          candidate({
            account_currency: 'USD',
            strategy_route: 'CONFIRMED_REVERSAL',
            initial_risk_pnl: '9',
            max_favorable_pnl: '0.8',
          }),
        ],
        '0.3',
        'DEMO',
        [],
        '1.1132',
        [],
        {
          log: jest.fn().mockResolvedValue(undefined),
        } as unknown as AuditService,
        [],
        [],
        [],
        'pepperstone-ctrader',
      );
      const monitor = jest
        .spyOn(h.service as any, 'recordPepperstoneDemoExitMonitor')
        .mockResolvedValue(undefined);
      await h.service.runOnce(new Date('2026-10-28T09:05:00Z'));
      expect(monitor).toHaveBeenCalledTimes(1);
      expect(monitor).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Date),
        0.3,
        0.8,
        expect.anything(),
      );
    } finally {
      if (oldFlag === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR = oldFlag;
      if (oldOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = oldOwner;
    }
  });

  it('records a real broker-quote-backed protected-runner preflight but never amends positions', async () => {
    const priorFlag = process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR;
    const priorOwner = process.env.VPS_FOREX_SCANNER_USER_ID;
    process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR = 'enabled';
    process.env.VPS_FOREX_SCANNER_USER_ID = 'user-1';
    const logger = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const h = harness(
      [candidate()],
      '7',
      'DEMO',
      [],
      '1.1134',
      [],
      logger,
      [],
      [],
      [],
      'pepperstone-ctrader',
    );
    const service = h.service as any;
    const at = new Date('2026-11-19T08:01:00Z');
    jest.spyOn(service, 'loadCausalM1Evidence').mockResolvedValue({
      completedBars: 3,
      liveQuoteBars: 3,
      latestAgeSeconds: 18,
      adverseBars: 0,
      alignedLatestBodyPressure: 0.48,
      alignedMomentum3: 0.45,
      latestLiveSpreadPrice: 0.00002,
    });
    jest.spyOn(service, 'loadProfitLockPatienceSignal').mockResolvedValue({
      sameSideContinuationAt: new Date(at.getTime() - 40000),
      oppositeExecutableReversal: false,
    });
    const feeReader = jest
      .spyOn(service, 'loadCausalPepperstoneDemoCostEstimate')
      .mockResolvedValue({ estimatedCost: 1.6, sampleCount: 12, source: 'SAME_SYMBOL' });
    const quoteReader = jest
      .spyOn(service, 'loadVerifiedRunnerAsOfNativeQuote')
      .mockResolvedValue({ bid: 1.11339, ask: 1.11341, observedAt: new Date(at.getTime() - 3000) });
    const trade = candidate({
      account_currency: 'USD',
      initial_risk_pnl: '9',
      strategy_route: 'CONFIRMED_REVERSAL',
      lot_size: '0.20',
      max_favorable_pnl: '10',
    });
    try {
      await service.recordPepperstoneDemoExitMonitor(trade, at, 7, 10, {
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: 0.2,
        entry: 1.113,
        mark: 1.1134,
        stop: 1.1125,
        takeProfit: 1.1138,
      });
      expect(feeReader).toHaveBeenCalledTimes(1);
      expect(quoteReader).toHaveBeenCalledTimes(1);
      expect(logger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AuditAction.DEMO_POSITION_EXIT_INTELLIGENCE_SHADOW,
          metadata: expect.objectContaining({
            mode: 'SHADOW_ONLY',
            recommendation: 'HEALTHY_CONTINUATION_RESEARCH',
            protectedRunnerPreflightReason: 'BROKER_VALIDATION_REQUIRED',
            protectedRunnerReadinessShadow: expect.objectContaining({
              eligibleForIndependentProviderValidation: true,
              reason: 'REQUIRES_BROKER_TICK_MIN_STOP_AND_AMENDMENT_VERIFICATION',
              noTradeAuthority: true,
              modifiesExecution: false,
            }),
          }),
        }),
      );
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
      // Missing causal fee / quote evidence must not lead to any amendment.
      feeReader.mockResolvedValueOnce(null);
      quoteReader.mockResolvedValueOnce(null);
      (logger.log as jest.Mock).mockClear();
      await service.recordPepperstoneDemoExitMonitor(trade, at, 7, 10, {
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: 0.2,
        entry: 1.113,
        mark: 1.1134,
        stop: 1.1125,
        takeProfit: 1.1138,
      });
      expect(logger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            protectedRunnerReadinessShadow: expect.objectContaining({
              eligibleForIndependentProviderValidation: false,
            }),
          }),
        }),
      );
      expect(h.executionService.closeTrade).not.toHaveBeenCalled();
    } finally {
      if (priorFlag === undefined) delete process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR;
      else process.env.IREXPRO_PEPPERSTONE_DEMO_EXIT_MONITOR = priorFlag;
      if (priorOwner === undefined) delete process.env.VPS_FOREX_SCANNER_USER_ID;
      else process.env.VPS_FOREX_SCANNER_USER_ID = priorOwner;
    }
  });
});

describe('bounded M1 continuation recovery grace', () => {
  const observedAt = new Date('2026-11-09T08:51:05.000Z');
  const base = {
    tradeDirection: 'BUY' as const,
    strategyRoute: 'TREND_CONTINUATION',
    elapsedMinutes: 2.6,
    currentR: -0.62,
    adverseReason: 'ADVERSE_THESIS_FAILED' as const,
    m1Evidence: {
      completedBars: 3,
      adverseBars: 3,
      alignedLatestBodyPressure: -0.84,
      alignedMomentum3: -0.47,
      latestAgeSeconds: 5,
      liveQuoteBars: 3,
      consecutiveLiveQuoteBars: 3,
    },
    m5Aligned: 1,
    m15Aligned: 1,
    alignmentObservedAt: new Date('2026-11-09T08:50:29.000Z'),
    observedAt,
    authoritativeStop: 1.11827,
    brokerStop: 1.11827,
    currentPrice: 1.11851,
  };

  it('gives a fixed, non-renewing recovery check to the losing EURUSD continuation example', () => {
    expect(evaluateContinuationRecoveryGrace(base)).toBe(true);
    expect(
      evaluateContinuationRecoveryGrace({
        ...base,
        elapsedMinutes: CONTINUATION_RECOVERY_GRACE_MINUTES,
      }),
    ).toBe(false);
  });

  it.each([
    { currentR: -0.65 },
    { currentR: -0.8 },
    { adverseReason: 'EMERGENCY_ADVERSE_CUT' as const },
    { strategyRoute: 'CONFIRMED_REVERSAL' },
    { strategyRoute: 'EARLY_TRANSITION' },
    { m5Aligned: -1 },
    { m15Aligned: 0 },
    { m5Aligned: null },
    { alignmentObservedAt: new Date('2026-11-09T08:47:00Z') },
    { alignmentObservedAt: new Date('2026-11-09T08:51:06Z') },
    { authoritativeStop: 1.11852 },
    { brokerStop: null },
    { brokerStop: 1.1195 },
    { currentPrice: 1.1182 },
    { m1Evidence: null },
    { m1Evidence: { ...base.m1Evidence, consecutiveLiveQuoteBars: 1 } },
    { m1Evidence: { ...base.m1Evidence, latestAgeSeconds: 120 } },
  ])('does not defer a protective close without complete safe evidence: %p', (override) => {
    expect(evaluateContinuationRecoveryGrace({ ...base, ...override })).toBe(false);
  });

  it('works identically for SELL without weakening the stop direction', () => {
    expect(
      evaluateContinuationRecoveryGrace({
        ...base,
        tradeDirection: 'SELL',
        currentPrice: 1.11851,
        authoritativeStop: 1.1188,
        brokerStop: 1.1188,
      }),
    ).toBe(true);
    expect(
      evaluateContinuationRecoveryGrace({
        ...base,
        tradeDirection: 'SELL',
        currentPrice: 1.11885,
        authoritativeStop: 1.1188,
        brokerStop: 1.1188,
      }),
    ).toBe(false);
  });
});

describe('evaluateLiveDemoAdverseProtection', () => {
  const base = {
    elapsedMinutes: 4,
    currentPnl: -4.5,
    initialRiskPnl: 10,
    maxFavorablePnl: 0.5,
    profitLockArmed: false,
    m1Evidence: {
      completedBars: 3,
      adverseBars: 3,
      alignedLatestBodyPressure: -0.72,
      alignedMomentum3: -0.58,
      latestAgeSeconds: 8,
    },
  } as const;

  it('does not cut before one completed M1 minute exists', () => {
    expect(evaluateLiveDemoAdverseProtection({ ...base, elapsedMinutes: 0.8 })).toMatchObject({
      shouldClose: false,
      reason: 'TOO_EARLY',
    });
  });

  it('leaves a trade to profit protection once the favorable excursion has armed it', () => {
    expect(evaluateLiveDemoAdverseProtection({ ...base, profitLockArmed: true })).toMatchObject({
      shouldClose: false,
      reason: 'PROFIT_PROTECTION_OWNS_TRADE',
    });
  });

  it('cuts a losing thesis before full stop when adverse R and completed M1 evidence agree', () => {
    expect(evaluateLiveDemoAdverseProtection(base)).toMatchObject({
      shouldClose: true,
      reason: 'ADVERSE_THESIS_FAILED',
      currentR: -0.45,
    });
  });

  it('cuts an emergency fast loss when the first completed M1 bar confirms the adverse move', () => {
    expect(
      evaluateLiveDemoAdverseProtection({
        ...base,
        elapsedMinutes: 1.2,
        currentPnl: -7,
        m1Evidence: {
          completedBars: 1,
          adverseBars: 1,
          alignedLatestBodyPressure: -0.8,
          alignedMomentum3: -0.8,
          latestAgeSeconds: 5,
        },
      }),
    ).toMatchObject({ shouldClose: true, reason: 'EMERGENCY_ADVERSE_CUT' });
  });

  it('holds an adverse position when the completed M1 evidence is recovering with the trade direction', () => {
    expect(
      evaluateLiveDemoAdverseProtection({
        ...base,
        currentPnl: -5.2,
        m1Evidence: {
          completedBars: 3,
          adverseBars: 1,
          alignedLatestBodyPressure: 0.48,
          alignedMomentum3: 0.2,
          latestAgeSeconds: 6,
        },
      }),
    ).toMatchObject({ shouldClose: false, reason: 'RECOVERY_FORMING' });
  });

  it('holds when causal completed-M1 evidence is missing or stale', () => {
    expect(evaluateLiveDemoAdverseProtection({ ...base, m1Evidence: null })).toMatchObject({
      shouldClose: false,
      reason: 'M1_EVIDENCE_UNAVAILABLE',
    });
    expect(
      evaluateLiveDemoAdverseProtection({
        ...base,
        m1Evidence: { ...base.m1Evidence, latestAgeSeconds: 150 },
      }),
    ).toMatchObject({ shouldClose: false, reason: 'M1_EVIDENCE_UNAVAILABLE' });
  });
});

describe('evaluateLiveDemoThesisProtection', () => {
  const confirmedOpposite = {
    direction: 'SELL' as const,
    evaluatedAt: new Date('2026-11-02T01:45:00.000Z'),
    executionAuthority: 'BROKER_NATIVE',
    blockers: [] as string[],
    planBStrategyRoute: 'CONFIRMED_REVERSAL' as const,
    authorityExecutable: true,
    trainedExpert: {
      direction: 'SELL' as const,
      allBrokerNative: true,
      longVotes: 0,
      shortVotes: 3,
      ensembleConfidence: 0.74,
      freshnessSeconds: 30,
    },
  };

  it('harvests a positive old thesis when all three fresh broker-native experts unanimously oppose it', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: 2,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:30.000Z'),
        latestThesis: {
          ...confirmedOpposite,
          executionAuthority: 'NONE',
          planBStrategyRoute: 'EARLY_TRANSITION',
          authorityExecutable: false,
        },
      }),
    ).toMatchObject({
      shouldClose: true,
      reason: 'OPPOSITE_EXPERT_PROFIT_HARVEST',
      currentR: 0.2,
    });
  });

  it('does not let advisory expert opposition close a losing trade', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: -2.5,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:30.000Z'),
        latestThesis: {
          ...confirmedOpposite,
          executionAuthority: 'NONE',
          planBStrategyRoute: 'EARLY_TRANSITION',
          authorityExecutable: false,
        },
      }),
    ).toMatchObject({ shouldClose: false, reason: 'OPPOSITE_NOT_CONFIRMED_REVERSAL' });
  });

  it('closes a near-break-even losing old thesis when a broker-authorized confirmed reversal arrives', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: -1,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:20.000Z'),
        latestThesis: confirmedOpposite,
      }),
    ).toMatchObject({
      shouldClose: true,
      reason: 'CONFIRMED_REVERSAL_NEAR_BREAKEVEN',
      currentR: -0.1,
    });
  });

  it('gives a mid-loss old thesis only a short recovery window after a confirmed reversal', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: -2.5,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:30.000Z'),
        latestThesis: confirmedOpposite,
      }),
    ).toMatchObject({ shouldClose: false, reason: 'CONFIRMED_REVERSAL_RECOVERY_WINDOW' });

    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: -2.5,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:50.000Z'),
        latestThesis: confirmedOpposite,
      }),
    ).toMatchObject({ shouldClose: true, reason: 'CONFIRMED_REVERSAL_GRACE_EXPIRED' });
  });

  it('cuts a deeply losing old thesis immediately when the confirmed reversal agrees', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: -4,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:15.000Z'),
        latestThesis: confirmedOpposite,
      }),
    ).toMatchObject({ shouldClose: true, reason: 'CONFIRMED_REVERSAL_HARD_CUT' });
  });

  it('ignores stale or same-direction thesis evidence', () => {
    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: 3,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:48:30.000Z'),
        latestThesis: confirmedOpposite,
      }),
    ).toMatchObject({ shouldClose: false, reason: 'THESIS_STALE' });

    expect(
      evaluateLiveDemoThesisProtection({
        tradeDirection: 'BUY',
        currentPnl: 3,
        initialRiskPnl: 10,
        observedAt: new Date('2026-11-02T01:45:30.000Z'),
        latestThesis: { ...confirmedOpposite, direction: 'BUY' },
      }),
    ).toMatchObject({ shouldClose: false, reason: 'SAME_DIRECTION' });
  });
});
