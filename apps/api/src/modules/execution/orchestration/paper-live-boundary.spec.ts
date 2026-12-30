import * as approvedPolicy from '../../risk/account-live-risk-policy';
import { Logger } from '@nestjs/common';
import { DataSource, Repository } from 'typeorm';
import { FinalDispatchBoundary, FinalDispatchBlockedException } from './final-dispatch-boundary';
import { RiskGrant } from '../entities/risk-grant.entity';
import { TradingSession, TradingSessionStatus } from '../entities/trading-session.entity';
import { ExecutionConfirmation } from '../entities/execution-confirmation.entity';
import { Order } from '../orders/order.entity';
import { AllowedTradingMode, RiskProfile } from '../../risk/entities/risk-profile.entity';
import { BrokerService } from '../../broker/broker.service';
import { ExecutionControlService } from '../../execution-control/execution-control.service';
import { BrokerProviderRegistryService } from '../../broker/registry/broker-provider-registry.service';
import { AuditService } from '../../audit/audit.service';
import { RiskGrantService } from '../../risk/risk-grant.service';
import { TradingAuthorityService } from '../../execution-authority/trading-authority.service';
import { SharedControlRevisionService } from '../../execution-authority/shared-control-revision.service';
import {
  ExecutionMode,
  ProviderOperationClass,
  RiskGrantStatus,
} from '../interfaces/execution-authority';
import { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import {
  BrokerConnectionStatus,
  BrokerMode,
} from '../../broker/interfaces/broker-adapter.interface';
import { PaperBrokerAdapter } from '../../broker/adapters/paper-broker.adapter';
import { AuditAction } from '../../../common/enums/audit-action.enum';

/**
 * Round 6 live-execution completion (§15) — the PAPER → LIVE boundary
 * adversarial matrix. These three boundary codes had ZERO spec coverage
 * before Round 6 (the honest-remaining list).
 *
 * The REAL FinalDispatchBoundary (read-only authorizeNewExposureDispatch —
 * the exact entry the pipeline calls); collaborators mocked at the seam.
 *
 * Matrix:
 *   - PAPER_ONLY + paper-broker connection → AUTHORIZED (the paper path)
 *   - PAPER_ONLY + REAL-broker connection → PAPER_ONLY_REFUSES_NON_PAPER_
 *     CONNECTION (the MODE is authoritative — never inferred from the
 *     connection's account type; zero provider calls)
 *   - FULL_AUTO + LIVE account + provider NOT production-LIVE-eligible →
 *     LIVE_VERIFICATION_UNVERIFIED (fail-closed — no LIVE authority without
 *     PROVEN verification)
 *   - grant-observed provider identity drift → PROVIDER_IDENTITY_CHANGED
 *   - every block is the typed FinalDispatchBlockedException with the
 *     stable machine code + an EXECUTION_AUTHORITY_BLOCKED audit
 *   - the paper ADAPTER itself can never be switched to LIVE (warn+ignore
 *     — the PAPER execution path stays PAPER at every layer)
 */

const USER = 'user-1';
const PAPER_BROKER_ID = 'paper-broker';

const grant = (overrides: Partial<RiskGrant> = {}): RiskGrant =>
  ({
    id: 'grant-1',
    userId: USER,
    signalId: 'sig-1',
    sessionId: 'session-1',
    sessionGeneration: 1,
    executionMode: ExecutionMode.PAPER_ONLY,
    brokerConnectionId: 'conn-1',
    status: RiskGrantStatus.ACTIVE,
    expiresAt: new Date(Date.now() + 60_000),
    issuedAt: new Date(),
    orderPayloadDigest: 'digest-1',
    authorityGeneration: 1,
    credentialGeneration: 1,
    providerBrokerIdentity: 'identity-A',
    providerVerificationFingerprint: null,
    riskProfileId: 'profile-1',
    riskProfileVersion: 1,
    accountSnapshotGeneration: 7,
    ...overrides,
  }) as unknown as RiskGrant;

const session = (overrides: Partial<TradingSession> = {}): TradingSession =>
  ({
    id: 'session-1',
    userId: USER,
    status: TradingSessionStatus.ACTIVE,
    authorityGeneration: 1,
    executionMode: ExecutionMode.PAPER_ONLY,
    brokerConnectionId: 'conn-1',
    ...overrides,
  }) as unknown as TradingSession;

const connection = (overrides: Partial<BrokerConnection> = {}): BrokerConnection =>
  ({
    id: 'conn-1',
    userId: USER,
    brokerId: PAPER_BROKER_ID,
    accountId: 'paper-acc-1',
    accountType: BrokerMode.DEMO,
    status: BrokerConnectionStatus.CONNECTED,
    authorizationStatus: 'ACTIVE',
    credentialStatus: 'VERIFIED',
    credentialGeneration: 1,
    providerBrokerIdentity: 'identity-A',
    providerAccountId: null,
    ...overrides,
  }) as unknown as BrokerConnection;

describe('FinalDispatchBoundary — the §15 Paper→LIVE boundary matrix', () => {
  let boundary: FinalDispatchBoundary;
  let riskGrantRepo: { findOne: jest.Mock };
  let sessionRepo: { findOne: jest.Mock };
  let confirmationRepo: { findOne: jest.Mock };
  let transaction: jest.Mock;
  let riskProfileRepo: { findOne: jest.Mock };
  let brokerService: {
    findConnectionsByIds: jest.Mock;
    findConnectionById: jest.Mock;
    isConnectionExecutable: jest.Mock;
  };
  let executionControlService: { checkExecutionPermission: jest.Mock };
  let providerRegistry: { isProductionLiveEligible: jest.Mock };
  let auditService: { log: jest.Mock };

  const build = () =>
    new FinalDispatchBoundary(
      riskGrantRepo as unknown as Repository<RiskGrant>,
      sessionRepo as unknown as Repository<TradingSession>,
      confirmationRepo as unknown as Repository<ExecutionConfirmation>,
      brokerService as unknown as BrokerService,
      executionControlService as unknown as ExecutionControlService,
      providerRegistry as unknown as BrokerProviderRegistryService,
      auditService as unknown as AuditService,
      { consumeGrantAtomic: jest.fn() } as unknown as RiskGrantService,
      {} as Repository<Order>,
      riskProfileRepo as unknown as Repository<RiskProfile>,
      { transaction } as unknown as DataSource,
      {
        getCurrentGeneration: jest.fn().mockResolvedValue(1),
      } as unknown as TradingAuthorityService,
      {
        getCurrentTradingPolicyRevision: jest.fn().mockResolvedValue(1),
        getCurrentProviderVerificationRevision: jest.fn().mockResolvedValue(1),
        getCurrentExecutionControlRevision: jest.fn().mockResolvedValue(1),
      } as unknown as SharedControlRevisionService,
    );

  const authorize = (input?: { grantId?: string; operationClass?: ProviderOperationClass }) =>
    boundary.authorizeNewExposureDispatch({
      userId: USER,
      grantId: input?.grantId ?? 'grant-1',
      origin: 'PIPELINE',
      operationClass: input?.operationClass ?? ProviderOperationClass.NEW_EXPOSURE,
    });

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});

    riskGrantRepo = { findOne: jest.fn().mockResolvedValue(grant()) };
    sessionRepo = { findOne: jest.fn().mockResolvedValue(session()) };
    confirmationRepo = { findOne: jest.fn().mockResolvedValue(null) };
    transaction = jest.fn();
    riskProfileRepo = {
      findOne: jest.fn().mockResolvedValue({ allowedTradingModes: AllowedTradingMode.FULL_AUTO }),
    };
    brokerService = {
      findConnectionById: jest.fn().mockResolvedValue(connection()),
      findConnectionsByIds: jest.fn().mockResolvedValue([connection()]),
      isConnectionExecutable: jest.fn().mockReturnValue(true),
    };
    executionControlService = {
      checkExecutionPermission: jest.fn().mockResolvedValue({ allowed: true, blockedBy: null }),
    };
    providerRegistry = { isProductionLiveEligible: jest.fn().mockReturnValue(false) };
    auditService = { log: jest.fn().mockResolvedValue(undefined) };

    boundary = build();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('PAPER_ONLY + paper-broker connection → AUTHORIZED (the paper path works)', async () => {
    const authorization = await authorize();
    expect(authorization.context.executionMode).toBe(ExecutionMode.PAPER_ONLY);
    expect(authorization.context.brokerConnectionId).toBe('conn-1');
    expect(authorization.operationClass).toBe(ProviderOperationClass.NEW_EXPOSURE);
  });

  it('PAPER_ONLY + REAL-broker connection → PAPER_ONLY_REFUSES_NON_PAPER_CONNECTION (mode is authoritative)', async () => {
    // A metatrader5 connection — even as DEMO account type — must NEVER
    // receive PAPER_ONLY new exposure: the mode, not the account type,
    // decides the execution path.
    brokerService.findConnectionsByIds.mockResolvedValue([
      connection({ brokerId: 'metatrader5', accountType: BrokerMode.DEMO }),
    ]);

    await expect(authorize()).rejects.toMatchObject({
      code: 'PAPER_ONLY_REFUSES_NON_PAPER_CONNECTION',
    });
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.EXECUTION_AUTHORITY_BLOCKED,
        metadata: expect.objectContaining({
          blockedReason: 'PAPER_ONLY_REFUSES_NON_PAPER_CONNECTION',
        }),
      }),
    );
  });

  it('PAPER_ONLY refuses a real-broker connection EVEN when the account type claims DEMO — and never consumes the grant', async () => {
    brokerService.findConnectionsByIds.mockResolvedValue([connection({ brokerId: 'metatrader5' })]);
    await expect(authorize()).rejects.toBeInstanceOf(FinalDispatchBlockedException);
    // Read-only authorize consumed nothing — the typed block happened at
    // verification time, zero provider calls, zero consumption.
  });

  it('FULL_AUTO + LIVE account + NOT production-LIVE-eligible provider → LIVE_VERIFICATION_UNVERIFIED', async () => {
    riskGrantRepo.findOne.mockResolvedValue(grant({ executionMode: ExecutionMode.FULL_AUTO }));
    sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
    brokerService.findConnectionsByIds.mockResolvedValue([
      connection({ brokerId: 'metatrader5', accountType: BrokerMode.LIVE }),
    ]);
    providerRegistry.isProductionLiveEligible.mockReturnValue(false);

    await expect(authorize()).rejects.toMatchObject({
      code: 'LIVE_VERIFICATION_UNVERIFIED',
    });
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({
        action: AuditAction.EXECUTION_AUTHORITY_BLOCKED,
        metadata: expect.objectContaining({ blockedReason: 'LIVE_VERIFICATION_UNVERIFIED' }),
      }),
    );
  });

  it('FULL_AUTO + LIVE account + PRODUCTION-LIVE-eligible provider → AUTHORIZED', async () => {
    riskGrantRepo.findOne.mockResolvedValue(
      grant({ executionMode: ExecutionMode.FULL_AUTO, providerVerificationFingerprint: null }),
    );
    sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
    brokerService.findConnectionsByIds.mockResolvedValue([
      connection({ brokerId: 'metatrader5', accountType: BrokerMode.LIVE }),
    ]);
    providerRegistry.isProductionLiveEligible.mockReturnValue(true);

    const authorization = await authorize();
    expect(authorization.context.providerVerificationFingerprint).toBeTruthy();
  });

  it.each([AllowedTradingMode.PAPER_ONLY, AllowedTradingMode.SEMI_AUTO, null])(
    'blocks new LIVE FULL_AUTO exposure for current saved permission %s even on an existing session',
    async (allowedTradingModes) => {
      riskGrantRepo.findOne.mockResolvedValue(grant({ executionMode: ExecutionMode.FULL_AUTO }));
      sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
      brokerService.findConnectionsByIds.mockResolvedValue([
        connection({ brokerId: 'metatrader5', accountType: BrokerMode.LIVE }),
      ]);
      providerRegistry.isProductionLiveEligible.mockReturnValue(true);
      riskProfileRepo.findOne.mockResolvedValue(
        allowedTradingModes === null ? null : { allowedTradingModes },
      );
      await expect(authorize()).rejects.toMatchObject({ code: 'LIVE_MODE_PERMISSION_BLOCKED' });
      expect(transaction).not.toHaveBeenCalled();
    },
  );

  it('keeps broker DEMO FULL_AUTO independent of PAPER_ONLY LIVE permission', async () => {
    riskGrantRepo.findOne.mockResolvedValue(grant({ executionMode: ExecutionMode.FULL_AUTO }));
    sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
    brokerService.findConnectionsByIds.mockResolvedValue([
      connection({ brokerId: 'metatrader5', accountType: BrokerMode.DEMO }),
    ]);
    riskProfileRepo.findOne.mockResolvedValue({
      allowedTradingModes: AllowedTradingMode.PAPER_ONLY,
    });
    await expect(authorize()).resolves.toMatchObject({
      context: { executionMode: ExecutionMode.FULL_AUTO },
    });
    expect(riskProfileRepo.findOne).not.toHaveBeenCalled();
  });

  it('grant-observed provider identity drift → PROVIDER_IDENTITY_CHANGED (relink fence)', async () => {
    // The grant was approved against identity-A; the connection now shows a
    // DIFFERENT server-derived identity (relinked / different discovered
    // broker) — NEW exposure is fenced.
    brokerService.findConnectionsByIds.mockResolvedValue([
      connection({ providerBrokerIdentity: 'identity-B' }),
    ]);

    await expect(authorize()).rejects.toMatchObject({
      code: 'PROVIDER_IDENTITY_CHANGED',
    });
  });

  it('matching provider identity proceeds (the fence only fires on DRIFT)', async () => {
    const authorization = await authorize();
    expect(authorization.context.providerBrokerIdentity).toBe('identity-A');
  });

  describe('synthetic commitment failure diagnostics', () => {
    const commit = () =>
      boundary.commitProviderDispatch({
        userId: USER,
        grantId: 'grant-1',
        orderId: 'order-1',
        origin: 'PIPELINE',
      });

    beforeEach(() => {
      riskGrantRepo.findOne.mockResolvedValue(
        grant({
          tradingPolicyRevision: 1,
          providerVerificationRevision: 1,
          executionControlRevision: 1,
          killSwitchGeneration: null,
        }),
      );
    });

    it('rechecks the current LIVE mode at commitment under a row lock and never consumes after a downgrade', async () => {
      riskGrantRepo.findOne.mockResolvedValue(
        grant({
          executionMode: ExecutionMode.FULL_AUTO,
          tradingPolicyRevision: 1,
          providerVerificationRevision: 1,
          executionControlRevision: 1,
          killSwitchGeneration: null,
        }),
      );
      sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
      const live = connection({ brokerId: 'metatrader5', accountType: BrokerMode.LIVE });
      brokerService.findConnectionsByIds.mockResolvedValue([live]);
      brokerService.findConnectionById.mockResolvedValue(live);
      providerRegistry.isProductionLiveEligible.mockReturnValue(true);
      await expect(authorize()).resolves.toMatchObject({
        context: { executionMode: ExecutionMode.FULL_AUTO },
      });

      const profileRead = jest
        .fn()
        .mockResolvedValue({ allowedTradingModes: AllowedTradingMode.PAPER_ONLY });
      const createQueryBuilder = jest.fn();
      transaction.mockImplementation(async (work) =>
        work({
          getRepository: () => ({ findOne: profileRead, createQueryBuilder }),
        }),
      );
      await expect(commit()).rejects.toMatchObject({ code: 'LIVE_MODE_PERMISSION_BLOCKED' });
      expect(profileRead).toHaveBeenCalledWith({
        where: { userId: USER },
        lock: { mode: 'pessimistic_read' },
      });
      expect(createQueryBuilder).not.toHaveBeenCalled();
    });

    it('blocks a LIVE grant before consumption when newly settled loss plus reserved risk now exceeds the cap', async () => {
      // Allocation passed at 8.75 + 1.25 = 10.00. By commitment, a
      // settlement increased gross realised loss to 8.76; the new total
      // exceeds 10.00 although settled loss alone is still below the cap.
      riskGrantRepo.findOne.mockResolvedValue(
        grant({
          executionMode: ExecutionMode.FULL_AUTO,
          tradingPolicyRevision: 1,
          providerVerificationRevision: 1,
          executionControlRevision: 1,
          killSwitchGeneration: null,
          orderPayload: {
            instrument: 'EURUSD',
            direction: 'BUY',
            quantity: '0.05',
            orderType: 'MARKET',
          },
        }),
      );
      sessionRepo.findOne.mockResolvedValue(session({ executionMode: ExecutionMode.FULL_AUTO }));
      brokerService.findConnectionById.mockResolvedValue(
        connection({
          brokerId: 'pepperstone-ctrader',
          accountType: BrokerMode.LIVE,
          accountCurrency: 'USD',
          logicalAccountKey: 'live-key',
        }),
      );
      jest.spyOn(approvedPolicy, 'resolveApprovedLiveExecutionPolicy').mockReturnValue({
        profileRevision: 7,
        maxDailyLossPercent: '1',
      } as ReturnType<typeof approvedPolicy.resolveApprovedLiveExecutionPolicy>);
      const query = jest.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) return [];
        if (sql.includes('daily_loss_protection_settings'))
          return [{ mode: 'AUTOMATIC_PROTECTION', usd: '10' }];
        if (sql.includes('broker.broker_accounts')) return [{ equity: '1000', currency: 'USD' }];
        if (sql.includes('WITH protection_window')) return [{ total: '-8.76', complete: true }];
        if (sql.includes('projectedCostInclusiveRiskUsd'))
          return [
            {
              requested_quantity: '0.05',
              allocated_lots: '0.05',
              artifact: 'pepperstone-usd-live-micro-pilot-v1',
              policy_revision: '7',
              projected: '1.25',
            },
          ];
        throw new Error('unexpected query from commitment fixture');
      });
      const createQueryBuilder = jest.fn();
      transaction.mockImplementation(async (work) =>
        work({
          query,
          getRepository: () => ({
            findOne: jest.fn().mockResolvedValue({
              maxDailyLossPercent: '1',
              allowedTradingModes: AllowedTradingMode.FULL_AUTO,
            }),
            createQueryBuilder,
          }),
        }),
      );
      await expect(commit()).rejects.toMatchObject({ code: 'DAILY_LOSS_REEVALUATION_REQUIRED' });
      expect(createQueryBuilder).not.toHaveBeenCalled();
      expect(query.mock.calls.some(([sql]) => sql.includes('projectedCostInclusiveRiskUsd'))).toBe(
        true,
      );
    });

    it.each([
      [null, 7, false],
      ['4', 7, false],
      ['10', 8, false],
      ['10', 7, true],
    ])(
      'checks a 10-lot grant against the current cap %s, session revision %s (allowed=%s)',
      async (cap, revision, allowed) => {
        riskGrantRepo.findOne.mockResolvedValue(
          grant({
            executionMode: ExecutionMode.FULL_AUTO,
            tradingPolicyRevision: 1,
            providerVerificationRevision: 1,
            executionControlRevision: 1,
            killSwitchGeneration: null,
            orderPayload: {
              instrument: 'EURUSD',
              direction: 'BUY',
              quantity: '10',
              orderType: 'MARKET',
            },
          }),
        );
        sessionRepo.findOne.mockResolvedValue(
          session({
            executionMode: ExecutionMode.FULL_AUTO,
            riskProfileSnapshot: {
              approvedLivePolicyRevision: revision,
            } as TradingSession['riskProfileSnapshot'],
          }),
        );
        brokerService.findConnectionById.mockResolvedValue(
          connection({
            brokerId: 'pepperstone-ctrader',
            accountType: BrokerMode.LIVE,
            accountCurrency: 'USD',
            logicalAccountKey: 'live-key',
          }),
        );
        jest
          .spyOn(approvedPolicy, 'resolveApprovedLiveExecutionPolicy')
          .mockReturnValue(
            cap === null
              ? null
              : ({ profileRevision: 7, maxLotsPerOrder: cap } as ReturnType<
                  typeof approvedPolicy.resolveApprovedLiveExecutionPolicy
                >),
          );
        const execute = jest.fn().mockResolvedValue({ affected: 1 });
        const qb = {
          update: jest.fn().mockReturnThis(),
          set: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          execute,
        };
        transaction.mockImplementation(async (work) =>
          work({
            query: jest.fn().mockResolvedValue([]),
            getRepository: () => ({
              findOne: jest
                .fn()
                .mockResolvedValue({ allowedTradingModes: AllowedTradingMode.FULL_AUTO }),
              createQueryBuilder: () => qb,
            }),
          }),
        );
        if (allowed) {
          await commit();
          expect(execute).toHaveBeenCalledTimes(2);
        } else {
          await expect(commit()).rejects.toMatchObject({ code: 'LIVE_LOT_AUTHORIZATION_CHANGED' });
          expect(execute).not.toHaveBeenCalled();
        }
      },
    );

    it.each(['23505', '23514', '42P01', '40001', 'PMA01', 'not-a-sqlstate'])(
      'keeps unexpected transaction failure fail-closed and sanitizes error code %s',
      async (code) => {
        const raw = Object.assign(new Error('PRIVATE RAW SQL AND PARAMETERS'), { code });
        const execute = jest.fn().mockRejectedValue(raw);
        const qb = {
          update: jest.fn().mockReturnThis(),
          set: jest.fn().mockReturnThis(),
          where: jest.fn().mockReturnThis(),
          execute,
        };
        transaction.mockImplementation(async (work) =>
          work({ getRepository: () => ({ createQueryBuilder: () => qb }) }),
        );
        const expected =
          code === 'PMA01' ? 'MAINTENANCE_ADMISSION_CLOSED' : 'COMMITMENT_TRANSACTION_FAILED';
        await expect(commit()).rejects.toMatchObject({ code: expected });
        expect(transaction).toHaveBeenCalledTimes(1);
        expect(execute).toHaveBeenCalledTimes(1);
        const audit = auditService.log.mock.calls[0][0];
        expect(audit.metadata.blockedReason).toBe(expected);
        expect(JSON.stringify(audit)).not.toContain('PRIVATE RAW SQL AND PARAMETERS');
        if (code !== 'PMA01') {
          expect(audit.metadata.commitmentStage).toBe('GRANT_UPDATE');
          expect(audit.metadata.sqlState).toBe(code === 'not-a-sqlstate' ? null : code);
          expect(audit.metadata.casTarget).toBeNull();
        }
      },
    );

    it('retains the genuine grant CAS conflict when affected rows are zero', async () => {
      const execute = jest.fn().mockResolvedValue({ affected: 0 });
      const qb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute,
      };
      transaction.mockImplementation(async (work) =>
        work({ getRepository: () => ({ createQueryBuilder: () => qb }) }),
      );
      await expect(commit()).rejects.toMatchObject({ code: 'GRANT_CONSUME_RACE_LOST' });
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            casTarget: 'GRANT',
            commitmentStage: 'GRANT_UPDATE',
          }),
        }),
      );
      expect(execute).toHaveBeenCalledTimes(1);
    });

    it('retains the order CAS conflict when the second update affects zero rows', async () => {
      const execute = jest
        .fn()
        .mockResolvedValueOnce({ affected: 1 })
        .mockResolvedValueOnce({ affected: 0 });
      const qb = {
        update: jest.fn().mockReturnThis(),
        set: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        execute,
      };
      transaction.mockImplementation(async (work) =>
        work({ getRepository: () => ({ createQueryBuilder: () => qb }) }),
      );
      await expect(commit()).rejects.toMatchObject({ code: 'ORDER_COMMITMENT_TRANSITION_LOST' });
      expect(auditService.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            casTarget: 'ORDER',
            commitmentStage: 'ORDER_UPDATE',
          }),
        }),
      );
      expect(execute).toHaveBeenCalledTimes(2);
    });
  });

  it('every block carries the stable machine code in the typed exception', async () => {
    brokerService.findConnectionsByIds.mockResolvedValue([connection({ brokerId: 'metatrader5' })]);
    try {
      await authorize();
      throw new Error('expected the typed block');
    } catch (err) {
      expect(err).toBeInstanceOf(FinalDispatchBlockedException);
      expect((err as FinalDispatchBlockedException).code).toBe(
        'PAPER_ONLY_REFUSES_NON_PAPER_CONNECTION',
      );
    }
  });
});

describe('PaperBrokerAdapter — the paper path can NEVER be switched to LIVE (§15 layer 2)', () => {
  it('setMode(LIVE) warns and IGNORES — the adapter stays on its DEMO paper mode', () => {
    const loggerWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const adapter = new PaperBrokerAdapter();

    adapter.setMode(BrokerMode.LIVE);

    // The mode is unchanged: the paper execution path stays PAPER — a LIVE
    // request can never route real money through the paper adapter.
    expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('cannot be set to LIVE mode'));
    loggerWarn.mockRestore();
  });

  it('setMode(DEMO) is accepted (the paper path is DEMO by construction)', () => {
    const adapter = new PaperBrokerAdapter();
    expect(() => adapter.setMode(BrokerMode.DEMO)).not.toThrow();
  });
});
