import { readAccountDailyLossPolicy } from '../risk/account-daily-loss-policy';
import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { TradingService } from './trading.service';
import { BrokerService } from '../broker/broker.service';
import { SubscriptionsService } from '../subscriptions/subscriptions.service';
import { RiskService } from '../risk/risk.service';
import { ExecutionService } from '../execution/execution.service';
import { AllocationService } from '../execution/services/allocation.service';
import { AuditService } from '../audit/audit.service';
import { DomainEventBus } from '../events/event-bus.service';
import { AiEngineClient } from '../ai-engine-client/ai-engine-client.service';
import { OnboardingService } from '../users/onboarding.service';
import { TradingNotReadyException } from '../../common/exceptions/trading-not-ready.exception';
import { TradingSession, TradingSessionStatus } from '../execution/entities/trading-session.entity';
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import { BrokerConnectionRequiredException } from '../execution/execution-session.resolution';
import { AllowedTradingMode } from '../risk/entities/risk-profile.entity';
import {
  BrokerAccountSnapshotService,
  SnapshotNotFreshError,
} from '../broker/services/broker-account-snapshot.service';
import { BrokerConnectionStatus, BrokerMode } from '../broker/interfaces/broker-adapter.interface';
import { BrokerAuthorizationStatus } from '../broker/authorization/broker-authorization-status';
import { TradeCloseReason, TradeStatus } from '../execution/entities/trade.entity';
import { AuthService } from '../auth/auth.service';
import { AiRuntimePreference } from './entities/ai-runtime-preference.entity';
import { getRepositoryToken } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { RiskRejectionCode } from '../risk/interfaces/risk.interface';
import { DailyRiskPeriodService } from '../execution/services/daily-risk-period.service';

/**
 * TradingService tests — Sprint 29 amendment + free-access regression +
 * Round 5 session-authority gates (#295/#298).
 *
 * Verifies the centralized canStartTrading() gate is enforced INSIDE
 * startTradingSession() and cannot be bypassed. Also verifies:
 *   - subscription state is NOT an access/trading prerequisite
 *   - structured 403 TRADING_NOT_READY error with missingSteps
 *   - requested execution mode enforcement against riskProfile.allowedTradingModes
 *   - the EXACT broker connection is required (no discovery fallback)
 *   - broker health freshness check (stale → reject)
 *   - live trading requires explicit broker enablement
 *   - no session row created on rejected requests
 *   - positive test: session starts only when required safety conditions pass
 */
const mockSession = (overrides: Partial<TradingSession> = {}): TradingSession =>
  ({
    id: 'session-1',
    userId: 'user-1',
    brokerConnectionId: 'conn-1',
    executionMode: ExecutionMode.PAPER_ONLY,
    authorityGeneration: 1,
    status: TradingSessionStatus.ACTIVE,
    openingBalance: '10000.00',
    peakEquity: '10000.00',
    startedAt: new Date(),
    endedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    riskProfileSnapshot: null,
    ...overrides,
  }) as TradingSession;

function buildHealthyConnection(overrides: Record<string, unknown> = {}) {
  return {
    id: 'conn-1',
    userId: 'user-1',
    brokerId: 'paper-broker',
    brokerName: 'Paper Trading Broker',
    status: BrokerConnectionStatus.CONNECTED,
    accountType: BrokerMode.DEMO,
    lastHealthCheckAt: new Date(),
    consecutiveFailureCount: 0,
    liveTradingEnabled: false,
    demoValidated: true,
    ...overrides,
  };
}

/** Round 6 (§6): a coherent accepted account-snapshot fixture. */
function buildAcceptedSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    id: 'snap-1',
    generation: 7,
    connectionId: 'conn-1',
    currency: 'EUR',
    balance: '12000.00',
    equity: '12100.00',
    providerObservedAt: new Date(),
    acceptedAt: new Date(),
    ...overrides,
  };
}

jest.mock('../risk/account-daily-loss-policy');
const readDailyPolicy = jest.mocked(readAccountDailyLossPolicy);

describe('TradingService (Sprint 29 amendment — centralized readiness gate)', () => {
  let module: TestingModule;
  let service: TradingService;
  let brokerService: Record<string, jest.Mock>;
  let subscriptionsService: Record<string, jest.Mock>;
  let riskService: Record<string, jest.Mock>;
  let executionService: Record<string, jest.Mock>;
  let allocationService: Record<string, jest.Mock>;
  let auditService: Record<string, jest.Mock>;
  let eventBus: Record<string, jest.Mock>;
  let aiEngineClient: Record<string, jest.Mock>;
  let onboardingService: Record<string, jest.Mock>;
  let brokerAccountSnapshotService: Record<string, jest.Mock>;
  let authService: Record<string, jest.Mock>;
  let aiRuntimePreferenceRepo: Record<string, unknown>;
  let queryPolicyDatabase: jest.Mock;
  let configService: { get: jest.Mock };
  let dailyRiskPeriodService: Record<string, jest.Mock>;

  beforeEach(async () => {
    jest.clearAllMocks();

    brokerService = {
      hasActiveConnection: jest.fn().mockResolvedValue(true),
      // Round 5 (#295): kept as a NEVER-CALLED regression sentinel — session
      // start must bind the EXACT requested connection, never discovery.
      findActiveConnectionForUser: jest.fn(),
      findConnectionsByUser: jest.fn().mockResolvedValue([buildHealthyConnection()]),
      findConnectionsByIds: jest.fn().mockResolvedValue([buildHealthyConnection()]),
      findConnectionById: jest.fn().mockResolvedValue(buildHealthyConnection()),
      observeAccountSnapshotNow: jest.fn().mockResolvedValue(undefined),
      getBrokerAccountState: jest.fn().mockResolvedValue({
        balance: '10000.00',
        equity: '10000.00',
        freeMargin: '9000.00',
        currency: 'USD',
      }),
      isProductionLiveEligible: jest.fn().mockReturnValue(false),
      getSupportedInstrumentsForConnection: jest.fn().mockResolvedValue(
        ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'].map((symbol) => ({
          symbol,
        })),
      ),
    };

    // Round 6 (§6/#297/#312): the durable account-snapshot authority seam.
    // Default: no accepted snapshot (the strict projection read path); the
    // §6 tests below override these implementations per scenario.
    brokerAccountSnapshotService = {
      readLatestAcceptedSnapshot: jest.fn().mockResolvedValue(null),
      resolveFreshSnapshotForNewExposure: jest.fn(),
    };

    // Deliberately retained as an unused external capability so the regression
    // test can prove TradingService never consults subscription state.
    subscriptionsService = {
      canUserStartAiAutoTrading: jest.fn().mockResolvedValue(true),
    };

    riskService = {
      isKillSwitchActive: jest.fn().mockResolvedValue(false),
      getOrCreateProfile: jest.fn().mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.PAPER_ONLY,
        riskAcknowledgementAccepted: true,
      }),
      createRiskProfileSnapshot: jest.fn().mockImplementation((profile) => ({
        maxDailyTrades: profile.maxDailyTrades ?? 10,
        maxOpenTrades: profile.maxOpenTrades ?? 3,
        snapshotVersion: 1,
        snapshotCreatedAt: new Date().toISOString(),
      })),
      getViolations: jest.fn().mockResolvedValue([]),
    };

    dailyRiskPeriodService = {
      getDailyLossResetAt: jest.fn().mockResolvedValue(null),
      recordDailyLossReset: jest.fn().mockResolvedValue({
        resetAt: new Date('2026-10-28T15:00:00.000Z'),
        resetCount: 1,
      }),
    };

    allocationService = {
      getUserCapitalAllocationState: jest.fn().mockResolvedValue({
        brokerConnectionId: 'conn-1',
        logicalAccountKey: 'paper-broker|demo|account-1',
        accountCurrency: 'USD',
        brokerEquity: '10000',
        hasAllocation: true,
        allocatedCapital: '1000',
        committedCapital: '0',
        availableCapital: '1000',
      }),
    };

    executionService = {
      startSession: jest.fn().mockResolvedValue(mockSession()),
      endSession: jest.fn().mockResolvedValue(undefined),
      getActiveSessionForClient: jest.fn().mockResolvedValue(mockSession()),
      getSessionByIdForUser: jest.fn().mockResolvedValue(mockSession()),
      listOpenSessions: jest.fn().mockResolvedValue([mockSession()]),
      getOpenSessionForConnection: jest.fn().mockResolvedValue(mockSession()),
      pauseSession: jest.fn().mockResolvedValue(mockSession()),
      resumeSession: jest.fn().mockResolvedValue(mockSession()),
      findSessionById: jest.fn().mockResolvedValue(mockSession()),
      changeExecutionMode: jest
        .fn()
        .mockResolvedValue(
          mockSession({ executionMode: ExecutionMode.SEMI_AUTO, authorityGeneration: 2 }),
        ),
      closeAllAiOpenPositions: jest.fn().mockResolvedValue([]),
      resumeRiskSuspendedSession: jest
        .fn()
        .mockResolvedValue(
          mockSession({ status: TradingSessionStatus.ACTIVE, authorityGeneration: 3 }),
        ),
    };

    auditService = { log: jest.fn().mockResolvedValue(undefined) };
    eventBus = { publish: jest.fn(), subscribe: jest.fn().mockReturnValue(() => {}) };
    configService = {
      get: jest.fn((_key: string, fallback?: unknown) => fallback),
    };

    aiEngineClient = {
      isSchedulerIntegrationEnabled: jest.fn().mockReturnValue(true),
      notifySessionStarted: jest.fn().mockResolvedValue({
        registered: true,
        trading_session_id: 'session-1',
        message: 'Session scheduler registered',
      }),
      notifySessionStopped: jest.fn().mockResolvedValue(undefined),
      getSessionStatus: jest.fn().mockResolvedValue({
        enabled: true,
        registered: true,
        trading_session_id: 'session-1',
        active: true,
        instruments: ['EURUSD'],
        timeframe: 'H1',
        interval_seconds: 60,
        source: 'broker',
        last_run_at: null,
        next_run_at: null,
        last_decision: null,
        last_reason: null,
        last_confidence_score: null,
        confidence_threshold: 0.6,
        last_publish_failed: false,
      }),
    };

    onboardingService = {
      canStartTrading: jest.fn().mockResolvedValue({ allowed: true, missingSteps: [] }),
      getOnboardingStatus: jest.fn(),
    };

    authService = {
      verifyAdvancedControlsStepUpToken: jest.fn().mockResolvedValue(undefined),
    };

    readDailyPolicy.mockReset();
    readDailyPolicy.mockResolvedValue({
      mode: 'OWNER_DECISION',
      resetAt: null,
      persisted: false,
      configuredUsd: null,
      configuredPercent: null,
      updatedAt: null,
    });
    queryPolicyDatabase = jest.fn().mockResolvedValue([]);
    aiRuntimePreferenceRepo = {
      manager: { query: queryPolicyDatabase },
      findOne: jest.fn().mockResolvedValue(null),
      create: jest.fn((value) => value),
      save: jest.fn(async (value) => ({ id: 'pref-1', revision: 1, ...value })),
    };

    module = await Test.createTestingModule({
      providers: [
        TradingService,
        { provide: BrokerService, useValue: brokerService },
        // Compatibility-only provider: TradingService must not inject or call it.
        { provide: SubscriptionsService, useValue: subscriptionsService },
        { provide: RiskService, useValue: riskService },
        { provide: ExecutionService, useValue: executionService },
        { provide: AllocationService, useValue: allocationService },
        { provide: DailyRiskPeriodService, useValue: dailyRiskPeriodService },
        { provide: AuditService, useValue: auditService },
        { provide: DomainEventBus, useValue: eventBus },
        { provide: AiEngineClient, useValue: aiEngineClient },
        { provide: ConfigService, useValue: configService },
        { provide: OnboardingService, useValue: onboardingService },
        { provide: BrokerAccountSnapshotService, useValue: brokerAccountSnapshotService },
        { provide: AuthService, useValue: authService },
        { provide: getRepositoryToken(AiRuntimePreference), useValue: aiRuntimePreferenceRepo },
      ],
    }).compile();

    service = module.get<TradingService>(TradingService);
  });

  afterEach(async () => {
    await module.close();
  });

  describe('startTradingSession — centralized canStartTrading gate', () => {
    it('should call OnboardingService.canStartTrading() as the FIRST gate', async () => {
      await service.startTradingSession('user-1', 'conn-1');
      expect(onboardingService.canStartTrading).toHaveBeenCalledWith('user-1');
    });

    it('should throw TradingNotReadyException when profile is incomplete', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['PROFILE', 'RISK_PROFILE', 'BROKER_CONNECTION'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should throw TradingNotReadyException when risk profile missing', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['RISK_PROFILE'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should throw TradingNotReadyException when risk acknowledgement is false', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['RISK_PROFILE'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should throw TradingNotReadyException when broker is disconnected', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['BROKER_CONNECTION'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should throw TradingNotReadyException when kill switch is active', async () => {
      onboardingService.canStartTrading.mockResolvedValue({ allowed: false, missingSteps: [] });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should throw TradingNotReadyException when user is SUSPENDED', async () => {
      onboardingService.canStartTrading.mockResolvedValue({ allowed: false, missingSteps: [] });
      await expect(service.startTradingSession('user-1')).rejects.toThrow(TradingNotReadyException);
    });

    it('should return structured 403 with missingSteps in the response', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['PROFILE', 'RISK_PROFILE'],
      });

      try {
        await service.startTradingSession('user-1');
        fail('Expected TradingNotReadyException');
      } catch (err) {
        expect(err).toBeInstanceOf(TradingNotReadyException);
        const response = (err as TradingNotReadyException).getResponse() as {
          statusCode: number;
          code: string;
          message: string;
          missingSteps: string[];
        };
        expect(response.statusCode).toBe(403);
        expect(response.code).toBe('TRADING_NOT_READY');
        expect(response.message).toBe('Your trading setup is not ready.');
        expect(response.missingSteps).toEqual(['PROFILE', 'RISK_PROFILE']);
      }
    });

    it('should NOT create a session row when readiness gate fails', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['PROFILE'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow();
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('should NOT notify AI engine when readiness gate fails', async () => {
      onboardingService.canStartTrading.mockResolvedValue({
        allowed: false,
        missingSteps: ['PROFILE'],
      });
      await expect(service.startTradingSession('user-1')).rejects.toThrow();
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
    });
  });

  describe('startTradingSession — daily risk cooldown', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('blocks a fresh session for the rest of the UTC day after DAILY_LOSS_LIMIT_REACHED', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-28T14:30:00.000Z'));
      riskService.getViolations.mockResolvedValue([
        {
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          rejectionReason:
            'Daily loss 54.68 has reached limit (5.00% = 49.41 of opening balance 988.13)',
          evaluatedAt: new Date('2026-10-28T13:43:13.000Z'),
          riskContext: { brokerConnectionId: 'conn-1' },
        },
      ]);

      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'DAILY_RISK_COOLDOWN_ACTIVE',
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          resumeAt: '2026-10-29T00:00:00.000Z',
        }),
      });
      expect(brokerService.findConnectionById).toHaveBeenCalledWith('conn-1', 'user-1');
      expect(allocationService.getUserCapitalAllocationState).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
      );
      expect(dailyRiskPeriodService.getDailyLossResetAt).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          logicalAccountKey: 'paper-broker|demo|account-1',
          accountCurrency: 'USD',
        }),
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('allows a fresh session after the user explicitly reset today’s daily-loss window', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-28T15:30:00.000Z'));
      riskService.getViolations.mockResolvedValue([
        {
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          rejectionReason: 'Daily loss limit reached',
          evaluatedAt: new Date('2026-10-28T13:43:13.000Z'),
          riskContext: { brokerConnectionId: 'conn-1' },
        },
      ]);
      dailyRiskPeriodService.getDailyLossResetAt.mockResolvedValue(
        new Date('2026-10-28T15:00:00.000Z'),
      );
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: new Date() }),
      );
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({ lastHealthCheckAt: new Date() }),
      ]);

      await expect(service.startTradingSession('user-1', 'conn-1')).resolves.toEqual(
        expect.objectContaining({ id: 'session-1' }),
      );
      expect(executionService.startSession).toHaveBeenCalled();
    });

    it('does not carry a DAILY loss cooldown into the next UTC risk day', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-29T00:05:00.000Z'));
      riskService.getViolations.mockResolvedValue([
        {
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          rejectionReason: 'Daily loss limit reached',
          evaluatedAt: new Date('2026-10-28T23:55:00.000Z'),
          riskContext: { brokerConnectionId: 'conn-1' },
        },
      ]);
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: new Date() }),
      );
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({ lastHealthCheckAt: new Date() }),
      ]);

      await expect(service.startTradingSession('user-1', 'conn-1')).resolves.toEqual(
        expect.objectContaining({ id: 'session-1' }),
      );
      expect(executionService.startSession).toHaveBeenCalled();
    });
    it('does not inherit a cooldown from an unattributed or differently attributed violation', async () => {
      const now = new Date('2026-10-28T15:30:00.000Z');
      jest.useFakeTimers().setSystemTime(now);
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: now }),
      );
      riskService.getViolations.mockResolvedValue([
        { rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED, evaluatedAt: now },
        {
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          evaluatedAt: now,
          riskContext: { brokerConnectionId: 'conn-2' },
        },
      ]);
      await expect(service.startTradingSession('user-1', 'conn-1')).resolves.toMatchObject({
        id: 'session-1',
      });
      expect(readDailyPolicy).not.toHaveBeenCalled();
    });

    it('uses the broker allocation risk day for the LIVE session cooldown', async () => {
      const now = new Date('2026-10-29T00:30:00.000Z');
      jest.useFakeTimers().setSystemTime(now);
      riskService.getViolations.mockResolvedValue([
        {
          rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
          evaluatedAt: new Date('2026-10-28T23:00:00.000Z'),
          riskContext: { brokerConnectionId: 'live-connection' },
        },
      ]);
      queryPolicyDatabase.mockResolvedValueOnce([
        {
          start: new Date('2026-10-28T05:00:00.000Z'),
          finish: new Date('2026-10-29T05:00:00.000Z'),
        },
      ]);
      readDailyPolicy.mockResolvedValueOnce({
        mode: 'AUTOMATIC_PROTECTION',
        persisted: false,
        configuredUsd: null,
        configuredPercent: null,
        resetAt: null,
        updatedAt: null,
      });
      const scopedStartCheck = service as unknown as {
        assertDailyRiskCooldownAllowsStart(
          owner: string,
          connection: string,
          key: string,
          currency: string,
          type: BrokerMode,
        ): Promise<void>;
      };
      await expect(
        scopedStartCheck.assertDailyRiskCooldownAllowsStart(
          'user-1',
          'live-connection',
          'live-account-key',
          'USD',
          BrokerMode.LIVE,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'DAILY_RISK_COOLDOWN_ACTIVE',
          resumeAt: '2026-10-29T05:00:00.000Z',
          resetAllowed: false,
        }),
      });
      expect(readDailyPolicy).toHaveBeenCalledWith(expect.any(Function), {
        userId: 'user-1',
        brokerConnectionId: 'live-connection',
        logicalAccountKey: 'live-account-key',
        currency: 'USD',
        accountType: 'LIVE',
      });
      expect(dailyRiskPeriodService.getDailyLossResetAt).not.toHaveBeenCalled();
    });

    it.each(['DISABLED', 'OWNER_DECISION', 'AUTOMATIC_PROTECTION'] as const)(
      'threads persisted %s policy into session-start cooldown',
      async (mode) => {
        const now = new Date('2026-10-28T15:30:00.000Z');
        jest.useFakeTimers().setSystemTime(now);
        brokerService.findConnectionById.mockResolvedValue(
          buildHealthyConnection({ lastHealthCheckAt: now }),
        );
        riskService.getViolations.mockResolvedValue([
          {
            rejectionCode: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED,
            evaluatedAt: new Date('2026-10-28T13:43:13.000Z'),
            riskContext: { brokerConnectionId: 'conn-1' },
          },
        ]);
        readDailyPolicy.mockResolvedValueOnce({
          mode,
          persisted: true,
          configuredUsd: null,
          configuredPercent: null,
          resetAt: mode === 'OWNER_DECISION' ? new Date('2026-10-28T15:00:00.000Z') : null,
          updatedAt: null,
        });
        const result = service.startTradingSession('user-1', 'conn-1');
        if (mode === 'AUTOMATIC_PROTECTION') {
          await expect(result).rejects.toMatchObject({
            response: expect.objectContaining({
              code: 'DAILY_RISK_COOLDOWN_ACTIVE',
              resetAllowed: false,
            }),
          });
        } else {
          await expect(result).resolves.toMatchObject({ id: 'session-1' });
        }
        expect(dailyRiskPeriodService.getDailyLossResetAt).not.toHaveBeenCalled();
      },
    );
  });

  describe('startTradingSession — free access regression', () => {
    it('should not require or consult an active subscription', async () => {
      subscriptionsService.canUserStartAiAutoTrading.mockResolvedValue(false);

      const session = await service.startTradingSession('user-1', 'conn-1');

      expect(session.id).toBe('session-1');
      expect(subscriptionsService.canUserStartAiAutoTrading).not.toHaveBeenCalled();
      expect(executionService.startSession).toHaveBeenCalled();
    });

    it('does not register the legacy AI scheduler when the exact VPS scanner binding owns the PAPER session', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'conn-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );

      const session = await service.startTradingSession('user-1', 'conn-1');

      expect(session.id).toBe('session-1');
      expect(executionService.startSession).toHaveBeenCalled();
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
    });

    it('does not register the legacy scheduler for a different DEMO broker owned by the multi-model user', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          id: 'conn-1',
          brokerId: 'ctrader',
          brokerName: 'cTrader (Open API)',
          accountType: BrokerMode.DEMO,
          demoValidated: true,
          authorizationStatus: BrokerAuthorizationStatus.ACTIVE,
          liveTradingEnabled: false,
        }),
      );
      executionService.startSession.mockResolvedValue(
        mockSession({ brokerConnectionId: 'conn-1', executionMode: ExecutionMode.FULL_AUTO }),
      );

      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.FULL_AUTO,
      );

      expect(session.id).toBe('session-1');
      expect(executionService.startSession.mock.calls[0]?.[0]).toBe('user-1');
      expect(executionService.startSession.mock.calls[0]?.[1]).toBe('conn-1');
      expect(executionService.startSession.mock.calls[0]?.[4]).toBe(ExecutionMode.FULL_AUTO);
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
    });

    it('rejects scanner-owned FULL_AUTO when the external DEMO has not passed validation', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          id: 'conn-1',
          brokerId: 'ctrader',
          brokerName: 'cTrader (Open API)',
          accountType: BrokerMode.DEMO,
          demoValidated: false,
          authorizationStatus: BrokerAuthorizationStatus.CONNECTED,
          liveTradingEnabled: false,
        }),
      );

      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.FULL_AUTO),
      ).rejects.toThrow(ForbiddenException);
      expect(allocationService.getUserCapitalAllocationState).not.toHaveBeenCalled();
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('rejects scanner-owned FULL_AUTO on LIVE even when live trading is separately enabled', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          id: 'conn-1',
          brokerId: 'ctrader',
          brokerName: 'cTrader (Open API)',
          accountType: BrokerMode.LIVE,
          demoValidated: true,
          authorizationStatus: BrokerAuthorizationStatus.ACTIVE,
          liveTradingEnabled: true,
        }),
      );

      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.FULL_AUTO),
      ).rejects.toThrow(ForbiddenException);
      expect(allocationService.getUserCapitalAllocationState).not.toHaveBeenCalled();
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('allows owner-selected Pepperstone LIVE only after provider certification and exact account authorization', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      });
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      brokerService.isProductionLiveEligible.mockReturnValue(true);
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          id: 'conn-1',
          brokerId: 'pepperstone-ctrader',
          accountType: BrokerMode.LIVE,
          accountCurrency: 'USD',
          status: BrokerConnectionStatus.CONNECTED,
          authorizationStatus: BrokerAuthorizationStatus.ACTIVE,
          demoValidated: false,
          liveTradingEnabled: true,
        }),
      );
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockResolvedValue(
        buildAcceptedSnapshot({ currency: 'USD', balance: '50.00', equity: '50.00' }),
      );
      allocationService.getUserCapitalAllocationState.mockResolvedValue({
        brokerConnectionId: 'conn-1',
        logicalAccountKey: 'pepperstone-live-unique',
        accountCurrency: 'USD',
        brokerEquity: '50.00',
        hasAllocation: true,
        allocatedCapital: '50.00',
        committedCapital: '0',
        availableCapital: '50.00',
      });
      executionService.startSession.mockResolvedValue(
        mockSession({ executionMode: ExecutionMode.FULL_AUTO }),
      );

      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.FULL_AUTO,
      );
      expect(session.executionMode).toBe(ExecutionMode.FULL_AUTO);
      expect(brokerService.isProductionLiveEligible).toHaveBeenCalledWith('pepperstone-ctrader');
      expect(brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure).toHaveBeenCalledWith(
        'conn-1',
      );
      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '50.00',
        expect.any(Object),
        ExecutionMode.FULL_AUTO,
        expect.objectContaining({ accountCurrency: 'USD' }),
      );
      // User-owned multi-model execution never silently becomes the
      // unrelated legacy Python scheduler.
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
    });

    it.each([
      { certified: false, authorized: true, enabled: true, currency: 'USD' },
      { certified: true, authorized: false, enabled: true, currency: 'USD' },
      { certified: true, authorized: true, enabled: false, currency: 'USD' },
      { certified: true, authorized: true, enabled: true, currency: 'EUR' },
    ])(
      'does not start a LIVE scanner session without complete certification and binding %j',
      async ({ certified, authorized, enabled, currency }) => {
        const values: Record<string, unknown> = {
          'vpsForexScanner.enabled': true,
          'vpsForexScanner.apiKey': 'real-key-123456',
          'vpsForexScanner.userId': 'user-1',
          'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
        };
        configService.get.mockImplementation((key: string, fallback?: unknown) =>
          key in values ? values[key] : fallback,
        );
        brokerService.isProductionLiveEligible.mockReturnValue(certified);
        brokerService.findConnectionById.mockResolvedValue(
          buildHealthyConnection({
            brokerId: 'pepperstone-ctrader',
            accountType: BrokerMode.LIVE,
            accountCurrency: currency,
            authorizationStatus: authorized
              ? BrokerAuthorizationStatus.ACTIVE
              : BrokerAuthorizationStatus.CONNECTED,
            liveTradingEnabled: enabled,
          }),
        );
        await expect(
          service.startTradingSession('user-1', 'conn-1', ExecutionMode.FULL_AUTO),
        ).rejects.toThrow(ForbiddenException);
        expect(executionService.startSession).not.toHaveBeenCalled();
      },
    );

    it('keeps PAPER execution bound while using a connected MT5 DEMO account for market data', async () => {
      brokerService.findConnectionsByUser.mockResolvedValue([
        buildHealthyConnection(),
        buildHealthyConnection({
          id: 'market-data-1',
          brokerId: 'metatrader5',
          brokerName: 'MetaTrader 5',
          accountType: BrokerMode.DEMO,
          encryptedCredentials: 'ciphertext',
          credentialIv: 'iv',
          credentialTag: 'tag',
        }),
      ]);

      await service.startTradingSession('user-1', 'conn-1');

      expect(aiEngineClient.notifySessionStarted).toHaveBeenCalledWith(
        expect.objectContaining({
          brokerConnectionId: 'conn-1',
          marketDataConnectionId: 'market-data-1',
          brokerId: 'paper-broker',
          researchUat: true,
        }),
      );
    });

    it('registers only preferred instruments the bound broker actually supports', async () => {
      brokerService.getSupportedInstrumentsForConnection.mockResolvedValue([
        { symbol: 'EURUSD' },
        { symbol: 'XAUUSD' },
      ]);

      await service.startTradingSession('user-1', 'conn-1');

      expect(brokerService.getSupportedInstrumentsForConnection).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
      );
      expect(aiEngineClient.notifySessionStarted).toHaveBeenCalledWith(
        expect.objectContaining({
          instruments: ['EURUSD'],
          brokerId: 'paper-broker',
          researchUat: true,
          replayStepsPerCycle: 1,
          intervalSeconds: 10,
        }),
      );
    });
  });

  describe('startTradingSession — Round 5 exact-connection binding (#295)', () => {
    it('rejects with a typed error when brokerConnectionId is omitted (no discovery fallback)', async () => {
      await expect(service.startTradingSession('user-1')).rejects.toThrow(
        BrokerConnectionRequiredException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('NEVER calls findActiveConnectionForUser — the connection is resolved by exact id', async () => {
      await service.startTradingSession('user-1', 'conn-1');
      expect(brokerService.findActiveConnectionForUser).not.toHaveBeenCalled();
      expect(brokerService.findConnectionById).toHaveBeenCalledWith('conn-1', 'user-1');
    });

    it('rejects when the exact connection is not CONNECTED', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ status: BrokerConnectionStatus.DISCONNECTED }),
      );
      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('passes the executionMode through to ExecutionService.startSession', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.SEMI_AUTO,
        riskAcknowledgementAccepted: true,
      } as never);
      await service.startTradingSession('user-1', 'conn-1', ExecutionMode.SEMI_AUTO);
      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '10000.00',
        expect.objectContaining({ snapshotVersion: 1 }),
        ExecutionMode.SEMI_AUTO,
        // Round 6 (§6): no accepted snapshot on this path — no fabricated binding.
        undefined,
      );
    });
  });

  describe('startTradingSession — broker health freshness', () => {
    it('should reject when broker has no health check on record', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: null }),
      );
      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('should reject when broker health check is stale (> 5 minutes)', async () => {
      const stale = new Date(Date.now() - 10 * 60 * 1000);
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: stale }),
      );
      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should reject when broker has 3+ consecutive failures', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ consecutiveFailureCount: 3 }),
      );
      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('should accept when broker health check is fresh (< 5 minutes)', async () => {
      const fresh = new Date(Date.now() - 60 * 1000);
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ lastHealthCheckAt: fresh }),
      );
      const session = await service.startTradingSession('user-1', 'conn-1');
      expect(session.id).toBe('session-1');
    });
  });

  // ─── Round 6 (§6/#297/#312): fail-closed coherent opening state ────────────

  describe('startTradingSession — Round 6 fail-closed opening financial state (§6)', () => {
    it('PAPER connection with an accepted snapshot binds it (currency/id/generation/peak)', async () => {
      brokerAccountSnapshotService.readLatestAcceptedSnapshot.mockResolvedValue(
        buildAcceptedSnapshot(),
      );

      await service.startTradingSession('user-1', 'conn-1');

      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '12000.00',
        expect.objectContaining({ snapshotVersion: 1 }),
        ExecutionMode.PAPER_ONLY,
        expect.objectContaining({
          accountCurrency: 'EUR',
          openingSnapshotId: 'snap-1',
          openingSnapshotGeneration: 7,
          initialPeakEquity: '12100.00',
        }),
      );
      // The projection read is NEVER blended into a snapshot-backed opening.
      expect(brokerService.getBrokerAccountState).not.toHaveBeenCalled();
    });

    it('PAPER connection without a snapshot uses the STRICT projection read (5-arg contract, no invented zero)', async () => {
      brokerAccountSnapshotService.readLatestAcceptedSnapshot.mockResolvedValue(null);

      await service.startTradingSession('user-1', 'conn-1');

      expect(brokerService.getBrokerAccountState).toHaveBeenCalledWith('conn-1');
      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '10000.00',
        expect.objectContaining({ snapshotVersion: 1 }),
        ExecutionMode.PAPER_ONLY,
        undefined,
      );
    });

    it('PAPER connection with NO snapshot and a MISSING balance starts NO session (fail-closed)', async () => {
      brokerAccountSnapshotService.readLatestAcceptedSnapshot.mockResolvedValue(null);
      brokerService.getBrokerAccountState.mockResolvedValue({
        balance: null,
        equity: '10000.00',
        freeMargin: '9000.00',
        currency: 'USD',
      });

      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('PAPER connection with NO snapshot and an UNKNOWN currency starts NO session (fail-closed)', async () => {
      brokerAccountSnapshotService.readLatestAcceptedSnapshot.mockResolvedValue(null);
      brokerService.getBrokerAccountState.mockResolvedValue({
        balance: '10000.00',
        equity: '10000.00',
        freeMargin: '9000.00',
        currency: null,
      });

      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('LIVE connection with NO fresh snapshot starts NO session (fail-closed, audited)', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ accountType: 'LIVE' }),
      );
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockRejectedValue(
        new Error('SNAPSHOT_STALE'),
      );

      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.startSession).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ blockedReason: 'OPENING_SNAPSHOT_UNAVAILABLE' }),
        }),
      );
    });

    it.each([
      { code: 'SNAPSHOT_STALE' as const, ageMs: 42581, maxAgeMs: 30000 },
      { code: 'SNAPSHOT_MISSING' as const },
    ])(
      'LIVE opening refreshes $code exactly once and binds the newly accepted state',
      async (failure) => {
        brokerService.findConnectionById.mockResolvedValue(
          buildHealthyConnection({ accountType: 'LIVE' }),
        );
        brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure
          .mockRejectedValueOnce(new SnapshotNotFreshError(failure, 'conn-1'))
          .mockResolvedValueOnce(
            buildAcceptedSnapshot({
              id: 'snap-2',
              generation: 8,
              currency: 'USD',
              balance: '49.93',
              equity: '49.93',
            }),
          );
        await service.startTradingSession('user-1', 'conn-1');
        expect(brokerService.observeAccountSnapshotNow).toHaveBeenCalledTimes(1);
        expect(brokerService.observeAccountSnapshotNow).toHaveBeenCalledWith('user-1', 'conn-1');
        expect(
          brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure,
        ).toHaveBeenCalledTimes(2);
        expect(executionService.startSession).toHaveBeenCalledWith(
          'user-1',
          'conn-1',
          '49.93',
          expect.anything(),
          ExecutionMode.PAPER_ONLY,
          expect.objectContaining({ openingSnapshotId: 'snap-2', openingSnapshotGeneration: 8 }),
        );
      },
    );

    it.each(['refresh failed', 'still stale'])(
      'LIVE opening fails closed when %s',
      async (scenario) => {
        brokerService.findConnectionById.mockResolvedValue(
          buildHealthyConnection({ accountType: 'LIVE' }),
        );
        const stale = new SnapshotNotFreshError(
          { code: 'SNAPSHOT_STALE', ageMs: 42581, maxAgeMs: 30000 },
          'conn-1',
        );
        brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockRejectedValue(stale);
        if (scenario === 'refresh failed')
          brokerService.observeAccountSnapshotNow.mockRejectedValueOnce(
            new Error('provider unavailable'),
          );
        await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
          ForbiddenException,
        );
        expect(brokerService.observeAccountSnapshotNow).toHaveBeenCalledTimes(1);
        expect(executionService.startSession).not.toHaveBeenCalled();
      },
    );

    it('LIVE malformed snapshot is rejected without refresh or fallback', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ accountType: 'LIVE' }),
      );
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockRejectedValue(
        new SnapshotNotFreshError({ code: 'SNAPSHOT_MALFORMED', field: 'equity' }, 'conn-1'),
      );
      await expect(service.startTradingSession('user-1', 'conn-1')).rejects.toThrow(
        ForbiddenException,
      );
      expect(brokerService.observeAccountSnapshotNow).not.toHaveBeenCalled();
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('LIVE connection with a fresh accepted snapshot binds it as the opening authority', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ accountType: 'LIVE' }),
      );
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockResolvedValue(
        buildAcceptedSnapshot({ currency: 'USD', balance: '50000.00', equity: '50100.00' }),
      );

      await service.startTradingSession('user-1', 'conn-1');

      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '50000.00',
        expect.objectContaining({ snapshotVersion: 1 }),
        ExecutionMode.PAPER_ONLY,
        expect.objectContaining({
          accountCurrency: 'USD',
          openingSnapshotId: 'snap-1',
          openingSnapshotGeneration: 7,
          initialPeakEquity: '50100.00',
        }),
      );
    });
  });

  describe('startTradingSession — automation mode authority', () => {
    it('allows PAPER_ONLY for paper/demo automation', async () => {
      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.PAPER_ONLY,
      );
      expect(session.id).toBe('session-1');
    });

    it('does not require LIVE permission for DEMO SEMI_AUTO', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.PAPER_ONLY,
        riskAcknowledgementAccepted: false,
      } as never);
      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.SEMI_AUTO,
      );
      expect(session.id).toBe('session-1');
    });

    it('allows FULL_AUTO for a real-provider DEMO account without enabling LIVE funds', async () => {
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.DEMO,
          liveTradingEnabled: false,
        }),
      );
      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.FULL_AUTO,
      );
      expect(session.id).toBe('session-1');
    });

    it.each([
      [AllowedTradingMode.PAPER_ONLY, ExecutionMode.SEMI_AUTO],
      [AllowedTradingMode.PAPER_ONLY, ExecutionMode.FULL_AUTO],
      [AllowedTradingMode.SEMI_AUTO, ExecutionMode.FULL_AUTO],
      [null, ExecutionMode.FULL_AUTO],
    ])(
      'refuses LIVE mode %s / %s even when broker is authorized',
      async (allowedMode, requested) => {
        brokerService.findConnectionById.mockResolvedValue(
          buildHealthyConnection({
            brokerId: 'metatrader5',
            accountType: BrokerMode.LIVE,
            liveTradingEnabled: true,
          }),
        );
        riskService.getOrCreateProfile.mockResolvedValue({ allowedTradingModes: allowedMode });
        await expect(
          service.startTradingSession('user-1', 'conn-1', requested as ExecutionMode),
        ).rejects.toThrow(/saved LIVE trading mode/);
        expect(executionService.startSession).not.toHaveBeenCalled();
        expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
      },
    );

    it('rejects FULL_AUTO for a LIVE connection when live trading is not enabled', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      });
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.LIVE,
          liveTradingEnabled: false,
        }),
      );
      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.FULL_AUTO),
      ).rejects.toThrow(ForbiddenException);
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('allows FULL_AUTO when the exact LIVE broker connection is live-enabled', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      });
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.LIVE,
          liveTradingEnabled: true,
        }),
      );
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockResolvedValue(
        buildAcceptedSnapshot({ currency: 'USD', balance: '50000.00', equity: '50100.00' }),
      );
      const session = await service.startTradingSession(
        'user-1',
        'conn-1',
        ExecutionMode.FULL_AUTO,
      );
      expect(session.id).toBe('session-1');
    });

    it('should default to PAPER_ONLY when no mode is requested', async () => {
      const session = await service.startTradingSession('user-1', 'conn-1');
      expect(session.id).toBe('session-1');
      expect(executionService.startSession).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(String),
        expect.any(String),
        expect.any(Object),
        ExecutionMode.PAPER_ONLY,
        // No accepted account snapshot exists on the default fixture path.
        undefined,
      );
    });
  });

  describe('startTradingSession — positive test (all conditions met)', () => {
    it('should create a session only when all required safety conditions are satisfied', async () => {
      const session = await service.startTradingSession('user-1', 'conn-1');

      expect(session.id).toBe('session-1');
      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '10000.00',
        expect.objectContaining({
          maxDailyTrades: expect.any(Number),
          maxOpenTrades: expect.any(Number),
          snapshotVersion: 1,
        }),
        ExecutionMode.PAPER_ONLY,
        // Round 6 (§6): no accepted snapshot on this path — no fabricated binding.
        undefined,
      );
      expect(subscriptionsService.canUserStartAiAutoTrading).not.toHaveBeenCalled();
      expect(brokerService.findActiveConnectionForUser).not.toHaveBeenCalled();
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'user-1',
          action: 'AI_TRADING_ENABLED',
          metadata: expect.objectContaining({
            executionMode: ExecutionMode.PAPER_ONLY,
            authorityGeneration: 1,
          }),
        }),
      );
      expect(eventBus.publish).toHaveBeenCalledWith(
        'trading.session.started',
        'user-1',
        expect.objectContaining({ sessionId: 'session-1' }),
      );
      // Round 5 (#298): the AI engine notification carries the SESSION's
      // durable executionMode — never a hardcoded 'paper' literal.
      expect(aiEngineClient.notifySessionStarted).toHaveBeenCalledWith(
        expect.objectContaining({ mode: ExecutionMode.PAPER_ONLY }),
      );
    });
  });

  describe('changeExecutionMode() — Round 5 audited mode change (#298)', () => {
    it('delegates to ExecutionService.changeExecutionMode with the requested mode', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.SEMI_AUTO,
        riskAcknowledgementAccepted: true,
      } as never);
      const updated = await service.changeExecutionMode(
        'user-1',
        'session-1',
        ExecutionMode.SEMI_AUTO,
      );
      expect(executionService.changeExecutionMode).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        ExecutionMode.SEMI_AUTO,
      );
      expect(updated.authorityGeneration).toBe(2);
      expect(updated.executionMode).toBe(ExecutionMode.SEMI_AUTO);
    });

    it('throws NotFoundException when the session does not exist', async () => {
      executionService.findSessionById.mockResolvedValue(null);
      await expect(
        service.changeExecutionMode('user-1', 'session-1', ExecutionMode.SEMI_AUTO),
      ).rejects.toThrow(NotFoundException);
      expect(executionService.changeExecutionMode).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the session belongs to another user', async () => {
      executionService.findSessionById.mockResolvedValue(mockSession({ userId: 'other-user' }));
      await expect(
        service.changeExecutionMode('user-1', 'session-1', ExecutionMode.SEMI_AUTO),
      ).rejects.toThrow(NotFoundException);
      expect(executionService.changeExecutionMode).not.toHaveBeenCalled();
    });

    it('does not require LIVE permission for a DEMO mode change', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.PAPER_ONLY,
        riskAcknowledgementAccepted: false,
      } as never);
      await service.changeExecutionMode('user-1', 'session-1', ExecutionMode.SEMI_AUTO);
      expect(executionService.changeExecutionMode).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        ExecutionMode.SEMI_AUTO,
      );
    });

    it.each([
      [AllowedTradingMode.PAPER_ONLY, ExecutionMode.SEMI_AUTO],
      [AllowedTradingMode.PAPER_ONLY, ExecutionMode.FULL_AUTO],
      [AllowedTradingMode.SEMI_AUTO, ExecutionMode.FULL_AUTO],
    ])('refuses LIVE mode escalation %s / %s', async (allowedMode, requested) => {
      riskService.getOrCreateProfile.mockResolvedValue({ allowedTradingModes: allowedMode });
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({ accountType: BrokerMode.LIVE, liveTradingEnabled: true }),
      ]);
      await expect(
        service.changeExecutionMode('user-1', 'session-1', requested as ExecutionMode),
      ).rejects.toThrow(/saved LIVE trading mode/);
      expect(executionService.changeExecutionMode).not.toHaveBeenCalled();
    });

    it('allows FULL_AUTO mode changes for DEMO provider connections without LIVE enablement', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      } as never);
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.DEMO,
          liveTradingEnabled: false,
        }),
      ]);
      await service.changeExecutionMode('user-1', 'session-1', ExecutionMode.FULL_AUTO);
      expect(executionService.changeExecutionMode).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        ExecutionMode.FULL_AUTO,
      );
    });

    it('rejects FULL_AUTO mode changes for LIVE connections without live enablement', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      } as never);
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.LIVE,
          liveTradingEnabled: false,
        }),
      ]);
      await expect(
        service.changeExecutionMode('user-1', 'session-1', ExecutionMode.FULL_AUTO),
      ).rejects.toThrow(ForbiddenException);
      expect(executionService.changeExecutionMode).not.toHaveBeenCalled();
    });

    it('allows FULL_AUTO when live trading is enabled on the LIVE session connection', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        allowedTradingModes: AllowedTradingMode.FULL_AUTO,
        riskAcknowledgementAccepted: true,
      } as never);
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.LIVE,
          liveTradingEnabled: true,
        }),
      ]);
      await service.changeExecutionMode('user-1', 'session-1', ExecutionMode.FULL_AUTO);
      expect(executionService.changeExecutionMode).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        ExecutionMode.FULL_AUTO,
      );
    });
  });

  describe('resetDailyLossProtection()', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('refuses the legacy endpoint for a daily-loss suspension without changing its cutoff', async () => {
      executionService.getSessionByIdForUser.mockResolvedValue(
        mockSession({ status: TradingSessionStatus.SUSPENDED_RISK_LIMIT, authorityGeneration: 2 }),
      );
      queryPolicyDatabase.mockResolvedValueOnce([
        { reason: RiskRejectionCode.DAILY_LOSS_LIMIT_REACHED },
      ]);
      await expect(service.resetDailyLossProtection('user-1', 'session-1', true)).rejects.toThrow(
        'Daily-loss suspensions require the account owner decision',
      );
      expect(dailyRiskPeriodService.recordDailyLossReset).not.toHaveBeenCalled();
      expect(executionService.resumeRiskSuspendedSession).not.toHaveBeenCalled();
    });

    it('resets drawdown protection to fresh broker equity after explicit user confirmation', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-10-29T12:00:00.000Z'));
      executionService.getSessionByIdForUser.mockResolvedValue(
        mockSession({
          status: TradingSessionStatus.SUSPENDED_RISK_LIMIT,
          peakEquity: '920.12',
          authorityGeneration: 2,
        }),
      );
      brokerService.getBrokerAccountState.mockResolvedValue({
        balance: '880.00',
        equity: '825.54',
        freeMargin: '700.00',
        currency: 'USD',
      });
      riskService.getViolations.mockResolvedValue([
        {
          rejectionCode: RiskRejectionCode.MAX_DRAWDOWN_REACHED,
          rejectionReason: 'Maximum drawdown reached',
          evaluatedAt: new Date('2026-10-29T04:55:12.000Z'),
          riskContext: { sessionId: 'session-1', brokerConnectionId: 'conn-1' },
        },
      ]);

      queryPolicyDatabase.mockResolvedValueOnce([
        {
          reason: RiskRejectionCode.MAX_DRAWDOWN_REACHED,
          evaluated_at: new Date('2026-10-29T04:55:12.000Z'),
        },
      ]);
      const result = await service.resetDailyLossProtection('user-1', 'session-1', true);

      expect(dailyRiskPeriodService.recordDailyLossReset).not.toHaveBeenCalled();
      expect(executionService.resumeRiskSuspendedSession).toHaveBeenCalledWith(
        'user-1',
        'session-1',
        { resetPeakEquityTo: '825.54', expectedGeneration: 2 },
      );
      expect(result.session.status).toBe(TradingSessionStatus.ACTIVE);
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'RISK_PROTECTION_RESET_CONFIRMED',
          metadata: expect.objectContaining({
            triggeredBy: RiskRejectionCode.MAX_DRAWDOWN_REACHED,
            previousPeakEquity: '920.12',
            resetPeakEquityTo: '825.54',
          }),
        }),
      );
    });

    it('fails closed unless the user explicitly confirms the risk reset', async () => {
      executionService.getActiveSessionForClient.mockResolvedValue(
        mockSession({ status: TradingSessionStatus.SUSPENDED_RISK_LIMIT }),
      );

      await expect(service.resetDailyLossProtection('user-1', 'session-1', false)).rejects.toThrow(
        ForbiddenException,
      );

      expect(dailyRiskPeriodService.recordDailyLossReset).not.toHaveBeenCalled();
      expect(executionService.resumeRiskSuspendedSession).not.toHaveBeenCalled();
    });
  });

  describe('resetDailyLossProtectionForBroker()', () => {
    it('rejects the retired broker reset without writing a daily cutoff', async () => {
      await expect(
        service.resetDailyLossProtectionForBroker('user-1', 'conn-1', true),
      ).rejects.toThrow('Use the authenticated account daily-loss protection decision');
      expect(dailyRiskPeriodService.recordDailyLossReset).not.toHaveBeenCalled();
      expect(executionService.resumeRiskSuspendedSession).not.toHaveBeenCalled();
    });
  });

  describe('stopTradingSession()', () => {
    it('ends execution authority BEFORE requesting AI-position closure', async () => {
      await service.stopTradingSession('user-1', 'session-1');

      expect(executionService.endSession).toHaveBeenCalledWith(
        'user-1',
        TradingSessionStatus.ENDED,
        {
          closeAiPositionsOnStop: true,
          expectedSessionId: 'session-1',
        },
      );
      expect(executionService.closeAllAiOpenPositions).toHaveBeenCalledWith(
        'user-1',
        TradeCloseReason.MANUAL_CLOSE,
        { brokerConnectionId: 'conn-1', sessionId: 'session-1' },
      );
      expect(executionService.endSession.mock.invocationCallOrder[0]).toBeLessThan(
        executionService.closeAllAiOpenPositions.mock.invocationCallOrder[0],
      );
    });

    it('stops authority first, then hands the exact session/account scope to routed flatten', async () => {
      const routed = jest.fn();
      executionService.closeAllAiOpenPositions.mockResolvedValue([
        { tradeId: 'trade-1', closed: false, status: TradeStatus.OPEN },
      ]);
      const result = await service.stopTradingSession('user-1', 'session-1', routed);
      expect(executionService.endSession.mock.invocationCallOrder[0]).toBeLessThan(
        executionService.closeAllAiOpenPositions.mock.invocationCallOrder[0],
      );
      expect(executionService.closeAllAiOpenPositions).toHaveBeenCalledWith(
        'user-1',
        TradeCloseReason.MANUAL_CLOSE,
        { brokerConnectionId: 'conn-1', sessionId: 'session-1' },
        routed,
      );
      expect(result.positionCloseSummary).toEqual({
        state: 'PARTIAL',
        targetCount: 1,
        closedCount: 0,
        unresolvedCount: 1,
      });
    });
    it('returns COMPLETE only when every AI-opened position is confirmed closed', async () => {
      executionService.closeAllAiOpenPositions.mockResolvedValue([
        { tradeId: 'trade-1', closed: true, status: TradeStatus.CLOSED },
        { tradeId: 'trade-2', closed: true, status: TradeStatus.CLOSED },
      ]);

      const result = await service.stopTradingSession('user-1', 'session-1');

      expect(result.positionCloseSummary).toEqual({
        state: 'COMPLETE',
        targetCount: 2,
        closedCount: 2,
        unresolvedCount: 0,
      });
      expect(result.message).toMatch(/all 2 AI-opened positions were confirmed closed/i);
    });

    it('returns PARTIAL without reactivating AI Trading when a broker close is unresolved', async () => {
      executionService.closeAllAiOpenPositions.mockResolvedValue([
        { tradeId: 'trade-1', closed: true, status: TradeStatus.CLOSED },
        { tradeId: 'trade-2', closed: false, status: TradeStatus.RECONCILIATION_PENDING },
      ]);

      const result = await service.stopTradingSession('user-1', 'session-1');

      expect(result.positionCloseSummary).toEqual({
        state: 'PARTIAL',
        targetCount: 2,
        closedCount: 1,
        unresolvedCount: 1,
      });
      expect(executionService.endSession).toHaveBeenCalledTimes(1);
    });

    it('returns UNKNOWN when the flatten cannot be verified but keeps the session ENDED', async () => {
      executionService.closeAllAiOpenPositions.mockRejectedValue(
        new Error('trade store unavailable'),
      );

      const result = await service.stopTradingSession('user-1', 'session-1');

      expect(result.positionCloseSummary).toEqual({
        state: 'UNKNOWN',
        targetCount: null,
        closedCount: 0,
        unresolvedCount: null,
      });
      expect(executionService.endSession).toHaveBeenCalledTimes(1);
    });

    it('can explicitly end and flatten a risk-suspended current session', async () => {
      executionService.getSessionByIdForUser.mockResolvedValue(
        mockSession({ status: TradingSessionStatus.SUSPENDED_RISK_LIMIT }),
      );

      const result = await service.stopTradingSession('user-1', 'session-1');

      expect(executionService.endSession).toHaveBeenCalledWith(
        'user-1',
        TradingSessionStatus.ENDED,
        expect.objectContaining({ expectedSessionId: 'session-1' }),
      );
      expect(executionService.closeAllAiOpenPositions).toHaveBeenCalled();
      expect(result.sessionId).toBe('session-1');
    });

    it('throws NotFoundException when no current non-ended session exists', async () => {
      executionService.getSessionByIdForUser.mockResolvedValue(null);
      await expect(service.stopTradingSession('user-1', 'session-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(executionService.closeAllAiOpenPositions).not.toHaveBeenCalled();
    });

    it('throws ForbiddenException when session ID does not match', async () => {
      await expect(service.stopTradingSession('user-1', 'other-session')).rejects.toThrow(
        ForbiddenException,
      );
      expect(executionService.closeAllAiOpenPositions).not.toHaveBeenCalled();
    });

    it('audit-logs the stop-and-flatten summary', async () => {
      await service.stopTradingSession('user-1', 'session-1');
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          actorUserId: 'user-1',
          action: 'AI_TRADING_DISABLED',
          metadata: expect.objectContaining({
            reason: 'user-requested-stop-and-flatten',
            positionCloseSummary: expect.objectContaining({ state: 'COMPLETE' }),
          }),
        }),
      );
    });
  });

  describe('durable DEMO scheduler recovery', () => {
    it('managed candidates do not auto-start recovery or heal jobs from public status reads', async () => {
      const runtime = {
        withAccountWork: jest.fn(),
        canRunAccount: jest.fn().mockResolvedValue(false),
      };
      Object.defineProperty(service, 'runtimeOrderOperations', { value: runtime });
      const set = jest.spyOn(global, 'setInterval');
      try {
        service.onModuleInit();
        expect(set).not.toHaveBeenCalled();
      } finally {
        set.mockRestore();
      }
      aiEngineClient.getSessionStatus.mockResolvedValue({
        enabled: true,
        registered: false,
        active: false,
      });
      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');
      expect(status.registered).toBe(false);
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
      expect(aiEngineClient.notifySessionStopped).not.toHaveBeenCalled();
    });

    it('managed recovery only enters actual owner work and does not touch another account', async () => {
      const runtime = {
        canRunAccount: jest.fn().mockImplementation(async (conn) => conn === 'conn-1'),
        withAccountWork: jest.fn().mockImplementation(async (_conn, run) => run()),
      };
      Object.defineProperty(service, 'runtimeOrderOperations', { value: runtime });
      queryPolicyDatabase
        .mockResolvedValueOnce([{ open: true }])
        .mockResolvedValueOnce([
          { id: 'session-1', user_id: 'user-1', broker_connection_id: 'conn-1' },
          { id: 'session-2', user_id: 'user-2', broker_connection_id: 'conn-2' },
        ])
        .mockResolvedValueOnce([{ open: true }]);
      const cycle = service.getManagedSchedulerRecoveryCycle();
      expect(cycle.intervalMs).toBe(30000);
      await cycle.run();
      expect(runtime.canRunAccount).toHaveBeenCalledWith('conn-2');
      expect(runtime.withAccountWork).toHaveBeenCalledTimes(1);
      expect(runtime.withAccountWork).toHaveBeenCalledWith('conn-1', expect.any(Function));
      expect(aiEngineClient.getSessionStatus).toHaveBeenCalledWith('session-1');
      expect(aiEngineClient.getSessionStatus).not.toHaveBeenCalledWith('session-2');
    });

    it('does not recover any scheduler jobs when maintenance is fenced', async () => {
      queryPolicyDatabase.mockResolvedValueOnce([{ open: false }]);
      const heal = jest.spyOn(service, 'getAutomationRuntimeStatus');
      await service['recoverActiveDemoSchedulerJobs']();
      expect(heal).not.toHaveBeenCalled();
      expect(queryPolicyDatabase).toHaveBeenCalledTimes(1);
    });

    it('recovers only the existing selected DEMO session via the identity-bound path', async () => {
      queryPolicyDatabase
        .mockResolvedValueOnce([{ open: true }])
        .mockResolvedValueOnce([{ id: 'session-1', user_id: 'user-1' }])
        .mockResolvedValueOnce([{ open: true }]);
      const heal = jest
        .spyOn(service, 'getAutomationRuntimeStatus')
        .mockImplementation(async () => {
          throw new Error('synthetic scheduler unavailable');
        });
      await service['recoverActiveDemoSchedulerJobs']();
      expect(queryPolicyDatabase.mock.calls[1][0]).toContain("c.account_type='DEMO'");
      expect(queryPolicyDatabase.mock.calls[1][0]).toContain("s.status='ACTIVE'");
      expect(heal).toHaveBeenCalledWith('user-1', 'session-1');
      expect(executionService.startSession).not.toHaveBeenCalled();
    });
  });

  describe('getAutomationRuntimeStatus()', () => {
    it('returns the registered paper scheduler runtime', async () => {
      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(status.registered).toBe(true);
      expect(status.active).toBe(true);
      expect(aiEngineClient.getSessionStatus).toHaveBeenCalledWith('session-1');
    });

    it('keeps the legacy scheduler stopped when the VPS scanner owns the exact PAPER binding', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'conn-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      aiEngineClient.getSessionStatus.mockResolvedValue({
        enabled: true,
        registered: true,
        trading_session_id: 'session-1',
        active: true,
        instruments: ['USDJPY'],
        timeframe: 'M1',
        interval_seconds: 10,
        source: 'broker',
        last_run_at: null,
        next_run_at: null,
        last_decision: null,
        last_reason: null,
        last_confidence_score: null,
        confidence_threshold: 0.6,
        last_publish_failed: false,
      });

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(aiEngineClient.notifySessionStopped).toHaveBeenCalledWith({
        tradingSessionId: 'session-1',
      });
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
      expect(status).toEqual(
        expect.objectContaining({
          registered: true,
          active: true,
          source: 'vps-twelvedata',
          timeframe: 'M5',
          interval_seconds: 600,
          last_decision: 'MULTI_MODEL_SHADOW',
          last_reason: 'multimodel_evidence_binding_owns_session',
          model_version: 'irexpro-multimodel-ensemble-v1',
          model_mode: 'PROSPECTIVE_SHADOW_ONLY',
        }),
      );
      expect(status.instruments).toEqual([
        'EURUSD',
        'GBPUSD',
        'USDJPY',
        'AUDUSD',
        'USDCAD',
        'USDCHF',
      ]);
    });

    it('keeps VPS-owned automation status available when the legacy scheduler is unreachable', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'conn-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      aiEngineClient.getSessionStatus.mockRejectedValue(new TypeError('fetch failed'));

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(aiEngineClient.notifySessionStopped).not.toHaveBeenCalled();
      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
      expect(status).toEqual(
        expect.objectContaining({
          enabled: true,
          registered: true,
          active: true,
          source: 'vps-twelvedata',
          last_decision: 'MULTI_MODEL_SHADOW',
          last_reason: 'multimodel_evidence_binding_owns_session',
          model_version: 'irexpro-multimodel-ensemble-v1',
        }),
      );
    });

    it('reports multi-model shadow and suppresses legacy self-heal on a non-evidence DEMO broker session', async () => {
      const values: Record<string, unknown> = {
        'vpsForexScanner.enabled': true,
        'vpsForexScanner.apiKey': 'real-key-123456',
        'vpsForexScanner.userId': 'user-1',
        'vpsForexScanner.brokerConnectionId': 'paper-evidence-1',
      };
      configService.get.mockImplementation((key: string, fallback?: unknown) =>
        key in values ? values[key] : fallback,
      );
      brokerService.findConnectionById.mockResolvedValue(
        buildHealthyConnection({ brokerId: 'metatrader5', brokerName: 'MetaTrader 5' }),
      );
      aiEngineClient.getSessionStatus.mockResolvedValue({
        enabled: true,
        registered: false,
        trading_session_id: 'session-1',
        active: false,
        instruments: [],
        timeframe: null,
        interval_seconds: null,
        source: null,
        last_run_at: null,
        next_run_at: null,
        last_decision: null,
        last_reason: null,
        last_confidence_score: null,
        confidence_threshold: null,
        last_publish_failed: false,
      });

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(aiEngineClient.notifySessionStarted).not.toHaveBeenCalled();
      expect(status).toEqual(
        expect.objectContaining({
          registered: true,
          active: true,
          source: 'vps-twelvedata+broker-mtf',
          last_decision: 'MULTI_MODEL_SHADOW',
          last_reason: 'multimodel_user_owns_broker_session',
          model_version: 'irexpro-multimodel-ensemble-v1',
          model_mode: 'PROSPECTIVE_SHADOW_ONLY',
        }),
      );
    });

    it('self-heals a missing scheduler job for an ACTIVE paper session', async () => {
      aiEngineClient.getSessionStatus
        .mockResolvedValueOnce({
          enabled: true,
          registered: false,
          trading_session_id: 'session-1',
          active: false,
          instruments: [],
          timeframe: null,
          interval_seconds: null,
          source: null,
          last_run_at: null,
          next_run_at: null,
          last_decision: null,
          last_reason: null,
          last_confidence_score: null,
          confidence_threshold: 0.6,
          last_publish_failed: false,
        })
        .mockResolvedValueOnce({
          enabled: true,
          registered: true,
          trading_session_id: 'session-1',
          active: true,
          instruments: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'],
          timeframe: 'H1',
          interval_seconds: 60,
          source: 'broker',
          last_run_at: null,
          next_run_at: null,
          last_decision: null,
          last_reason: null,
          last_confidence_score: null,
          confidence_threshold: 0.6,
          last_publish_failed: false,
        });

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(aiEngineClient.notifySessionStarted).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          tradingSessionId: 'session-1',
          brokerConnectionId: 'conn-1',
          accountType: BrokerMode.DEMO,
          mode: ExecutionMode.PAPER_ONLY,
          instruments: ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'],
        }),
      );
      expect(status.registered).toBe(true);
    });

    it('self-heal also narrows the scheduler watchlist to broker-supported pairs', async () => {
      brokerService.getSupportedInstrumentsForConnection.mockResolvedValue([{ symbol: 'EURUSD' }]);
      aiEngineClient.getSessionStatus
        .mockResolvedValueOnce({
          enabled: true,
          registered: false,
          trading_session_id: 'session-1',
          active: false,
          instruments: [],
          timeframe: null,
          interval_seconds: null,
          source: null,
          last_run_at: null,
          next_run_at: null,
          last_decision: null,
          last_reason: null,
          last_confidence_score: null,
          confidence_threshold: 0.6,
          last_publish_failed: false,
        })
        .mockResolvedValueOnce({
          enabled: true,
          registered: true,
          trading_session_id: 'session-1',
          active: true,
          instruments: ['EURUSD'],
          timeframe: 'H1',
          interval_seconds: 60,
          source: 'broker',
          last_run_at: null,
          next_run_at: null,
          last_decision: null,
          last_reason: null,
          last_confidence_score: null,
          confidence_threshold: 0.6,
          last_publish_failed: false,
        });

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(aiEngineClient.notifySessionStarted).toHaveBeenCalledWith(
        expect.objectContaining({ instruments: ['EURUSD'] }),
      );
      expect(status.instruments).toEqual(['EURUSD']);
    });

    it('keeps DEMO FULL_AUTO automation on the scheduler path', async () => {
      executionService.findSessionById.mockResolvedValue(
        mockSession({ executionMode: ExecutionMode.FULL_AUTO }),
      );
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.DEMO,
          liveTradingEnabled: false,
        }),
      ]);

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(status.registered).toBe(true);
      expect(aiEngineClient.getSessionStatus).toHaveBeenCalledWith('session-1');
    });

    it('reports LIVE automation blocked by model governance', async () => {
      executionService.findSessionById.mockResolvedValue(
        mockSession({ executionMode: ExecutionMode.FULL_AUTO }),
      );
      brokerService.findConnectionsByIds.mockResolvedValue([
        buildHealthyConnection({
          brokerId: 'metatrader5',
          accountType: BrokerMode.LIVE,
          liveTradingEnabled: true,
        }),
      ]);

      const status = await service.getAutomationRuntimeStatus('user-1', 'session-1');

      expect(status.registered).toBe(false);
      expect(status.last_decision).toBe('BLOCKED');
      expect(status.last_reason).toBe('model_not_approved_for_live');
      expect(aiEngineClient.getSessionStatus).not.toHaveBeenCalled();
    });
  });

  describe('listOpenSessions() + getSessionById()', () => {
    it('returns every open session so DEMO and LIVE are never merged', async () => {
      executionService.listOpenSessions.mockResolvedValue([mockSession()]);
      const sessions = await service.listOpenSessions('user-1');
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.id).toBe('session-1');
      expect(executionService.listOpenSessions).toHaveBeenCalledWith('user-1');
    });

    it('returns an empty list when no session is open', async () => {
      executionService.listOpenSessions.mockResolvedValue([]);
      const sessions = await service.listOpenSessions('user-1');
      expect(sessions).toEqual([]);
    });

    it('resolves the open session for one exact account', async () => {
      executionService.getOpenSessionForConnection.mockResolvedValue(mockSession());
      const session = await service.getOpenSessionForConnection('user-1', 'conn-1');
      expect(session?.id).toBe('session-1');
      expect(executionService.getOpenSessionForConnection).toHaveBeenCalledWith('user-1', 'conn-1');
    });

    it('returns session owned by user', async () => {
      const session = await service.getSessionById('user-1', 'session-1');
      expect(session?.id).toBe('session-1');
    });

    it('returns null for session owned by a different user', async () => {
      executionService.findSessionById.mockResolvedValue(mockSession({ userId: 'other-user' }));
      const session = await service.getSessionById('user-1', 'session-1');
      expect(session).toBeNull();
    });
  });
  // ─── Account LIVE risk policy: stale approval is a typed conflict ─────────
  describe('startTradingSession — stale approved LIVE policy (typed conflict, never 500)', () => {
    const staleRecord = {
      brokerConnectionId: 'conn-1',
      logicalAccountKey: 'pepperstone:live:usd:acct-1',
      profileRevision: 4, // profile has since moved to revision 7
      policy: {
        version: 1,
        maxTradeRiskPercent: '1',
        maxDailyLossPercent: '4',
        maxEffectiveLeverage: 30,
        preferredLots: '0.10',
      },
      currencyExposureReducePercent: 2,
      currencyExposureBlockPercent: 6,
    };
    const liveConnection = () =>
      buildHealthyConnection({
        accountType: BrokerMode.LIVE,
        brokerId: 'pepperstone-ctrader',
        providerBrokerIdentity: 'pepperstone',
        accountCurrency: 'USD',
        logicalAccountKey: 'pepperstone:live:usd:acct-1',
        accountLeverage: 30,
        liveTradingEnabled: true,
      });

    beforeEach(() => {
      brokerService.findConnectionById.mockReset().mockResolvedValue(liveConnection());
      brokerAccountSnapshotService.readLatestAcceptedSnapshot.mockResolvedValue(null);
      brokerAccountSnapshotService.resolveFreshSnapshotForNewExposure.mockResolvedValue(
        buildAcceptedSnapshot({ currency: 'USD', balance: '1000.00', equity: '1010.00' }),
      );
      allocationService.getUserCapitalAllocationState.mockResolvedValue({
        brokerConnectionId: 'conn-1',
        logicalAccountKey: 'pepperstone:live:usd:acct-1',
        accountCurrency: 'USD',
        hasAllocation: true,
        allocatedCapital: '1000',
      });
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        revision: 7,
        allowedTradingModes: AllowedTradingMode.SEMI_AUTO,
        riskAcknowledgementAccepted: true,
        approvedLiveRiskPolicy: staleRecord,
      });
      riskService.createRiskProfileSnapshot.mockImplementation((profile) => ({
        maxDailyTrades: profile.maxDailyTrades ?? 10,
        maxOpenTrades: profile.maxOpenTrades ?? 3,
        snapshotVersion: 1,
        snapshotCreatedAt: new Date().toISOString(),
      }));
      riskService.getViolations.mockResolvedValue([]);
    });

    it('rejects a session start with a typed ConflictException when the approval is stale', async () => {
      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.SEMI_AUTO),
      ).rejects.toThrow(ConflictException);
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('keeps the remediation actionable in the conflict message', async () => {
      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.SEMI_AUTO),
      ).rejects.toThrow(/revoke or re-approve the account policy/i);
    });

    it('starts no session row on a stale approval (fail-closed)', async () => {
      await expect(
        service.startTradingSession('user-1', 'conn-1', ExecutionMode.SEMI_AUTO),
      ).rejects.toThrow();
      expect(executionService.startSession).not.toHaveBeenCalled();
    });

    it('binds the approved revision into the snapshot when the approval is fresh', async () => {
      riskService.getOrCreateProfile.mockResolvedValue({
        id: 'profile-1',
        userId: 'user-1',
        revision: 4,
        allowedTradingModes: AllowedTradingMode.SEMI_AUTO,
        riskAcknowledgementAccepted: true,
        approvedLiveRiskPolicy: { ...staleRecord, profileRevision: 4 },
      });
      await service.startTradingSession('user-1', 'conn-1', ExecutionMode.SEMI_AUTO);
      expect(executionService.startSession).toHaveBeenCalledWith(
        'user-1',
        'conn-1',
        '1000.00',
        expect.objectContaining({
          approvedLivePolicyRevision: 4,
          maxTradeRiskPercent: '1',
          maxDailyLossPercent: '4',
          maxLeverageAllowed: 30,
        }),
        ExecutionMode.SEMI_AUTO,
        expect.objectContaining({ accountCurrency: 'USD' }),
      );
    });
  });
});
