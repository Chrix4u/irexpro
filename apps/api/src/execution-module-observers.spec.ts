/**
 * IREX-ATI-001 — production-composition regression for the observer wiring.
 *
 * THE DEFECT THIS FILE FREEZES (docs/research/apg/16 — root-cause report):
 *   LiveDemoProfitProtectionService (the deployed 5s execution monitoring
 *   loop) receives its APG/ATI observers via @Optional() constructor
 *   injection. NestJS resolves optional parameters ONLY against the host
 *   module's import graph. Through APG-001..004, ExecutionModule — the host —
 *   never imported the modules that PROVIDE those observers, so both
 *   injections silently resolved to `undefined`: the observation call sites
 *   existed but could never run. Unit specs construct the service directly,
 *   and bootstrap.spec.ts only proves that REQUIRED dependencies resolve — a
 *   missing OPTIONAL dependency is invisible to both. This spec closes that
 *   gap by (a) booting the REAL feature-module graph, (b) asserting the
 *   optional observers are the real, app-wide singleton instances, and
 *   (c) DRIVING the actual 5s loop once and asserting both observers are
 *   invoked with the verified position payload, in the documented order.
 *
 * A control test reproduces the pre-fix composition (a host module WITHOUT
 * the observer-module imports) and asserts the observers resolve to
 * undefined — proving this spec's assertion technique would have caught the
 * original defect, and will catch any future regression of the same class.
 *
 * Infrastructure stubbing mirrors src/bootstrap.spec.ts exactly (mocked
 * @nestjs/typeorm + @nestjs/bullmq so no PostgreSQL/Redis is required). The
 * real ExecutionModule, ApgModule and AtiModule are imported UNCHANGED.
 */

// ── Infrastructure mocks (hoisted above the real imports by babel-jest) ────────

jest.mock('@nestjs/bullmq', () => {
  const real = jest.requireActual('@nestjs/bullmq');
  const noopModule = () => ({
    module: class NoopBullModule {},
    providers: [],
    exports: [],
  });
  return {
    ...real,
    BullModule: {
      forRoot: jest.fn(() => noopModule()),
      forRootAsync: jest.fn(() => noopModule()),
      registerQueue: jest.fn((...allOpts: Array<{ name: string }>) => {
        const providers: Array<{ provide: symbol; useValue: unknown }> = [];
        for (const opts of allOpts) {
          const token = real.getQueueToken(opts.name);
          providers.push({
            provide: token,
            useValue: {
              add: jest.fn().mockResolvedValue(undefined),
              close: jest.fn().mockResolvedValue(undefined),
              pause: jest.fn().mockResolvedValue(undefined),
              resume: jest.fn().mockResolvedValue(undefined),
              obliterate: jest.fn().mockResolvedValue(undefined),
              getRepeatableJobs: jest.fn().mockResolvedValue([]),
              getJobCounts: jest.fn().mockResolvedValue({}),
              removeRepeatableByKey: jest.fn().mockResolvedValue(undefined),
            },
          });
        }
        return {
          module: class NoopQueueModule {},
          providers,
          exports: providers.map((p) => p.provide),
        };
      }),
    },
  };
});

jest.mock('@nestjs/typeorm', () => {
  const real = jest.requireActual('@nestjs/typeorm');
  const { DataSource } = jest.requireActual('typeorm');
  const mockRepo = () => ({
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
    save: jest.fn().mockResolvedValue({}),
    create: jest.fn().mockReturnValue({}),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
    count: jest.fn().mockResolvedValue(0),
    remove: jest.fn().mockResolvedValue(undefined),
    createQueryBuilder: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    getOne: jest.fn().mockResolvedValue(null),
    getMany: jest.fn().mockResolvedValue([]),
  });
  class TypeOrmModuleMock {
    static forRoot = jest.fn(() => ({
      module: TypeOrmModuleMock,
      global: true,
      providers: [{ provide: DataSource, useValue: mockDataSource }],
      exports: [DataSource],
    }));
    static forRootAsync = jest.fn(() => ({
      module: TypeOrmModuleMock,
      providers: [],
      exports: [],
    }));
    static forFeature = jest.fn((entities: Array<new (...args: unknown[]) => unknown>) => ({
      module: TypeOrmModuleMock,
      providers: entities.map((e: new (...args: unknown[]) => unknown) => ({
        provide: real.getRepositoryToken(e),
        useFactory: mockRepo,
      })),
      exports: entities.map((e: new (...args: unknown[]) => unknown) => real.getRepositoryToken(e)),
    }));
  }
  return {
    ...real,
    TypeOrmModule: TypeOrmModuleMock,
  };
});

// The shared mock DataSource — controllable per test via mockDataSource.query.
// (The `mock` prefix is required for jest.mock factory visibility.)
const mockDataSource = {
  query: jest.fn().mockResolvedValue([]),
  isInitialized: false,
  destroy: jest.fn().mockResolvedValue(undefined),
};

// ── Real imports (feature modules are imported UNCHANGED) ─────────────────────

import { Test, TestingModule } from '@nestjs/testing';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { DataSource } from 'typeorm';
import { Module } from '@nestjs/common';
import configuration from './config/configuration';
import { validationSchema } from './config/validation.schema';

import { EventsModule } from './modules/events/events.module';
import { AuthModule } from './modules/auth/auth.module';
import { UsersModule } from './modules/users/users.module';
import { AuditModule } from './modules/audit/audit.module';
import { GlobalConfigModule } from './modules/global-config/global-config.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { BrokerModule } from './modules/broker/broker.module';
import { RiskModule } from './modules/risk/risk.module';
import { ExecutionModule } from './modules/execution/execution.module';
import { TradingModule } from './modules/trading/trading.module';
import { StrategyModule } from './modules/strategy/strategy.module';
import { AiModule } from './modules/ai/ai.module';
import { RealtimeModule } from './modules/realtime/realtime.module';
import { HealthModule } from './health/health.module';
import { MarketDataModule } from './modules/market-data/market-data.module';
import { AiEngineClientModule } from './modules/ai-engine-client/ai-engine-client.module';
import { PerformanceFeesModule } from './modules/performance-fees/performance-fees.module';
import { BrokerReconciliationModule } from './modules/broker-reconciliation/broker-reconciliation.module';
import { PerformanceBillingModule } from './modules/performance-billing/performance-billing.module';

import { LiveDemoProfitProtectionService } from './modules/execution/reconciliation/live-demo-profit-protection.service';
import { BrokerService } from './modules/broker/broker.service';
import { ExecutionService } from './modules/execution/execution.service';
import { ApgIntegrationService } from './modules/trading/apg/apg-integration.service';
import { ApgGuardianService } from './modules/trading/apg/apg-guardian.service';
import { ApgTrailProtectionService } from './modules/trading/apg/trail-protection';
import { AtiOrchestratorService } from './modules/trading/ati/ati-orchestrator.service';
import { F6bShadowObserverService } from './modules/trading/f6b/f6b-shadow-observer.service';
import { SphShadowObserverService } from './modules/trading/sph/sph-shadow-observer.service';

/** The real feature-module graph — identical to AppModule's import list. */
function realFeatureModules() {
  return [
    EventsModule,
    AuthModule,
    UsersModule,
    AuditModule,
    GlobalConfigModule,
    PaymentsModule,
    NotificationsModule,
    BrokerModule,
    RiskModule,
    ExecutionModule,
    TradingModule,
    StrategyModule,
    AiModule,
    RealtimeModule,
    HealthModule,
    MarketDataModule,
    AiEngineClientModule,
    PerformanceFeesModule,
    BrokerReconciliationModule,
    PerformanceBillingModule,
  ];
}

// ── Loop-drive fixture ─────────────────────────────────────────────────────────

const TRADE_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '88888888-8888-4888-8888-888888888888';
const CONNECTION_ID = 'conn-composition-1';
const POSITION_ID = '7001234';
const TICK_AT = new Date('2026-12-26T09:30:00Z');

/** One verified open DEMO trade row in loadOpenAiTrades()'s SQL shape. */
function openTradeRow(): Record<string, unknown> {
  return {
    trade_id: TRADE_ID,
    user_id: USER_ID,
    broker_connection_id: CONNECTION_ID,
    external_order_id: POSITION_ID,
    external_position_id: POSITION_ID,
    verified_stored_position_id: null,
    instrument: 'EURUSD',
    direction: 'BUY',
    lot_size: '0.05',
    fill_price: '1.10000',
    trade_intent_id: null,
    account_currency: 'USD',
    max_favorable_pnl: '3.20',
    max_adverse_pnl: '-1.10',
    profit_giveback: '0.30',
    path_observation_count: 4,
    path_peak_observed_at: new Date(TICK_AT.getTime() - 60_000),
    opened_at: new Date(TICK_AT.getTime() - 900_000),
    strategy_route: 'TREND_CONTINUATION',
    guarded_pullback_continuation: false,
    initial_risk_pnl: '15.00',
    live_initial_risk_pnl: '15.00',
    stop_loss: '1.09700',
    take_profit: '1.10600',
    path_last_observed_at: new Date(TICK_AT.getTime() - 5_000),
    is_m1_strategy: true,
  };
}

/** One matching broker position on a plain 'ctrader' DEMO connection. */
function brokerSnapshot() {
  return {
    connection: {
      id: CONNECTION_ID,
      brokerId: 'ctrader',
      accountType: 'DEMO',
      accountCurrency: 'USD',
      userId: USER_ID,
    },
    positions: [
      {
        externalOrderId: POSITION_ID,
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '0.05',
        openPrice: '1.10000',
        currentPrice: '1.10080',
        stopLoss: '1.09700',
        takeProfit: '1.10600',
        unrealisedPnl: '3.50',
        commission: '-0.35',
        swap: '0',
        openedAt: new Date(TICK_AT.getTime() - 900_000),
        markIsStale: false,
        markObservedAt: new Date(TICK_AT.getTime() - 1_000),
      },
    ],
  };
}

describe('IREX-ATI-001 — production composition: the 5s loop actually invokes APG and ATI', () => {
  let moduleRef: TestingModule;
  let loop: LiveDemoProfitProtectionService;
  let apgObserveSpy: jest.SpyInstance;
  let atiObserveSpy: jest.SpyInstance;
  let f6bObserveSpy: jest.SpyInstance;
  let sphObserveSpy: jest.SpyInstance;
  let closeTradeSpy: jest.SpyInstance;

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'test_jwt_secret_at_least_32_characters_long!!';
    process.env.COOKIE_SECRET = 'test_cookie_secret_16+';
    process.env.BROKER_ENCRYPTION_KEY = 'test_broker_encryption_key_32_chars!!';
    process.env.DB_HOST = 'localhost';
    process.env.DB_NAME = 'irexpro_test';
    process.env.DB_USER = 'irexpro';
    process.env.DB_PASSWORD = 'test_db_password';
    process.env.NESTJS_INTERNAL_API_KEY = 'test_internal_api_key';
    // Observers must be observable: keep APG/ATI in their composed default
    // modes (no env activation of anything — SHADOW/DISABLED defaults).
    delete process.env.IREXPRO_APG_MODE;
    delete process.env.IREXPRO_ATI_MODE;

    moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [configuration],
          validationSchema,
          validationOptions: { abortEarly: false },
        }),
        BullModule.forRoot({ connection: { host: 'localhost', port: 6379 } }),
        TypeOrmModule.forRoot({ type: 'sqlite', database: ':memory:' }),
        ...realFeatureModules(),
      ],
    }).compile();
    await moduleRef.init();

    loop = moduleRef.get(LiveDemoProfitProtectionService);

    // The loop's own externals, stubbed for the driven tick: the shared mock
    // DataSource answers the open-trades load with exactly one verified DEMO
    // trade and fail-closed empty results for every other query (the loop's
    // evidence loaders are designed to fail closed on missing rows).
    mockDataSource.query.mockImplementation(async (sql: string) =>
      sql.includes('FROM trading.trades t') ? [openTradeRow()] : [],
    );
    const broker = moduleRef.get(BrokerService);
    jest
      .spyOn(broker, 'getOpenPositionsForConnection')
      .mockResolvedValue(brokerSnapshot() as never);
    const execution = moduleRef.get(ExecutionService);
    closeTradeSpy = jest.spyOn(execution, 'closeTrade').mockResolvedValue({} as never);

    // The composed REAL observer singletons, observed at the boundary.
    apgObserveSpy = jest
      .spyOn(moduleRef.get(ApgIntegrationService), 'observePosition')
      .mockResolvedValue(undefined);
    atiObserveSpy = jest
      .spyOn(moduleRef.get(AtiOrchestratorService), 'observePosition')
      .mockResolvedValue(undefined);
    f6bObserveSpy = jest
      .spyOn(moduleRef.get(F6bShadowObserverService), 'observePosition')
      .mockResolvedValue(undefined);
    sphObserveSpy = jest
      .spyOn(moduleRef.get(SphShadowObserverService), 'observePosition')
      .mockResolvedValue(undefined);
  }, 120000);

  afterAll(async () => {
    if (moduleRef) await moduleRef.close();
  });

  it('the composed loop resolves the standalone F6B and SPH observer singletons', () => {
    const internals = loop as unknown as {
      f6bShadow?: F6bShadowObserverService;
      sphShadow?: SphShadowObserverService;
    };
    expect(internals.f6bShadow).toBe(moduleRef.get(F6bShadowObserverService));
    expect(internals.sphShadow).toBe(moduleRef.get(SphShadowObserverService));
  });

  it('the composed loop carries REAL APG/ATI observer instances (not undefined)', () => {
    const internals = loop as unknown as {
      apgIntegration?: ApgIntegrationService;
      atiOrchestrator?: AtiOrchestratorService;
    };
    // This is the exact assertion that fails on the pre-fix composition.
    expect(internals.apgIntegration).toBeInstanceOf(ApgIntegrationService);
    expect(internals.atiOrchestrator).toBeInstanceOf(AtiOrchestratorService);
  });

  it('the observers are the app-wide singletons (one APG, one ATI for the whole graph)', () => {
    const internals = loop as unknown as {
      apgIntegration?: ApgIntegrationService;
      atiOrchestrator?: AtiOrchestratorService;
    };
    expect(internals.apgIntegration).toBe(moduleRef.get(ApgIntegrationService));
    expect(internals.atiOrchestrator).toBe(moduleRef.get(AtiOrchestratorService));
  });

  it('runOnce() invokes BOTH observers with the verified position payload, APG first', async () => {
    await loop.runOnce(TICK_AT);

    expect(apgObserveSpy).toHaveBeenCalledTimes(1);
    expect(atiObserveSpy).toHaveBeenCalledTimes(1);
    expect(f6bObserveSpy).toHaveBeenCalledTimes(1);
    expect(sphObserveSpy).toHaveBeenCalledTimes(1);
    expect(sphObserveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tradeId: TRADE_ID,
        userId: USER_ID,
        brokerConnectionId: CONNECTION_ID,
        accountType: 'DEMO',
        admission: expect.objectContaining({
          originalStop: 1.097,
          originalTarget: 1.106,
          riskPnl: 15,
          direction: 'BUY',
          entry: 1.1,
          commission: 0.35,
        }),
        mark: expect.objectContaining({ netPnl: 3.5 }),
      }),
    );
    expect(f6bObserveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        tradeId: TRADE_ID,
        userId: USER_ID,
        brokerConnectionId: CONNECTION_ID,
        accountType: 'DEMO',
        admission: expect.objectContaining({
          originalStop: 1.097,
          originalTarget: 1.106,
          riskPnl: 15,
          direction: 'BUY',
          entry: 1.1,
        }),
        mark: expect.objectContaining({ netPnl: 3.5 }),
      }),
    );

    const apgInput = apgObserveSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(apgInput).toMatchObject({
      tradeId: TRADE_ID,
      userId: USER_ID,
      brokerConnectionId: CONNECTION_ID,
      accountType: 'DEMO',
      instrument: 'EURUSD',
      direction: 'BUY',
      positionId: POSITION_ID,
    });
    expect((apgInput.mark as Record<string, unknown>).netPnl).toBe(3.5);

    const atiInput = atiObserveSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(atiInput).toMatchObject({
      tradeId: TRADE_ID,
      userId: USER_ID,
      brokerConnectionId: CONNECTION_ID,
      accountType: 'DEMO',
      instrument: 'EURUSD',
      direction: 'BUY',
      positionId: POSITION_ID,
    });

    // Documented order: APG observation first, ATI immediately after
    // (ati-orchestrator.service.ts header contract).
    expect(apgObserveSpy.mock.invocationCallOrder[0]).toBeLessThan(
      atiObserveSpy.mock.invocationCallOrder[0],
    );

    // The driven tick is observation-only: no protective close was dispatched
    // by the loop itself with this fail-closed fixture.
    expect(closeTradeSpy).not.toHaveBeenCalled();
  });

  it('the composed execution posture is fail-closed (ATI: no delegate; APG: refusing adapters)', async () => {
    // AtiModule constructs the orchestrator WITHOUT an execution delegate —
    // flipping env flags alone can never dispatch anything (ati.module.ts).
    const ati = moduleRef.get(AtiOrchestratorService) as unknown as {
      delegate: unknown;
    };
    expect(ati.delegate).toBeNull();

    // ApgModule constructs the guardian with the null-delegate stub: a
    // DEMO_ACTIVE close decision still fails closed at the adapter.
    const guardian = moduleRef.get(ApgGuardianService) as unknown as {
      executionAdapter: {
        execute: (
          decision: unknown,
          facts: unknown,
          stop: unknown,
        ) => Promise<{
          status: string;
          code?: string;
        }>;
      };
    };
    const outcome = await guardian.executionAdapter.execute(
      {
        decisionId: 'composition-probe-close-1',
        positionId: 'composition-probe-pos',
        tradeId: TRADE_ID,
        tickObservedAt: TICK_AT.toISOString(),
        featureSchemaVersion: 'apg-features-v1',
        mode: 'DEMO_ACTIVE',
        situationClass: 'MOMENTUM_EXHAUSTION',
        detectorConfidence: 0.8,
        recoveryProbabilities: [],
        expectedExitValue: null,
        givebackFloorR: 0.5,
        selectedAction: 'CLOSE_FULL',
        reasonCodes: ['ACTION_CLOSE_MOMENTUM_EXHAUSTION'],
        executionStatus: 'NOT_DISPATCHED_SHADOW',
        hysteresisState: { consecutiveSignalTicks: 2, requiredSignalTicks: 2 },
      },
      {
        positionId: 'composition-probe-pos',
        tradeId: TRADE_ID,
        userId: USER_ID,
        brokerConnectionId: CONNECTION_ID,
        accountKey: `${USER_ID}:${CONNECTION_ID}:USD`,
        accountType: 'DEMO',
        accountCurrency: 'USD',
        brokerId: 'ctrader',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: 0.05,
        entryPrice: 1.1,
        originalStopLoss: 1.097,
        originalTakeProfit: 1.106,
        openedAt: new Date(TICK_AT.getTime() - 900_000),
        initialRiskPnl: 15,
        strategyRoute: 'TREND_CONTINUATION',
        isM1Strategy: true,
      },
      null,
    );
    expect(outcome.status).toBe('REFUSED');
    expect(outcome.code).toBe('REFUSED_UNPROVABLE_STATE');

    // ApgTrailProtectionService (C15/F6B research trail) is likewise built
    // with the refusing broker-delegate stub.
    const trail = moduleRef.get(ApgTrailProtectionService) as unknown as {
      delegate: {
        closeTrade: (tradeId: string, userId: string, reason: string) => Promise<unknown>;
      };
    };
    await expect(
      trail.delegate.closeTrade(TRADE_ID, USER_ID, 'COMPOSITION_PROBE'),
    ).rejects.toThrow();
  });
});

describe('control — the pre-fix composition (host module WITHOUT the observer imports)', () => {
  it('resolves both optional observers to undefined: the original defect signature', async () => {
    // This mirrors ExecutionModule BEFORE the IREX-ATI-001 wiring fix: the
    // loop's host imports everything EXCEPT the observer-providing modules,
    // so Nest cannot resolve the optional parameters. It demonstrates that
    // the assertions above detect exactly this failure class.
    @Module({
      providers: [
        LiveDemoProfitProtectionService,
        { provide: DataSource, useValue: { query: jest.fn().mockResolvedValue([]) } },
        { provide: BrokerService, useValue: {} },
        { provide: ExecutionService, useValue: {} },
      ],
    })
    class PreFixHostModule {}

    const ref = await Test.createTestingModule({ imports: [PreFixHostModule] }).compile();
    const loop = ref.get(LiveDemoProfitProtectionService);
    const internals = loop as unknown as {
      apgIntegration?: ApgIntegrationService;
      atiOrchestrator?: AtiOrchestratorService;
    };
    expect(internals.apgIntegration).toBeUndefined();
    expect(internals.atiOrchestrator).toBeUndefined();
    // The defect was observational silence, never an execution risk: the
    // loop still runs to completion with the observers absent.
    await expect(loop.runOnce(TICK_AT)).resolves.toBeUndefined();
    await ref.close();
  });
});
