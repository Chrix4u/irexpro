import { DataSource, Repository } from 'typeorm';
import { AllocationService, AllocationError } from './allocation.service';
import { BrokerService } from '../../broker/broker.service';
import type { CapitalBudget } from '../entities/capital-budget.entity';
import type { RiskProfile } from '../../risk/entities/risk-profile.entity';
import type { BrokerConnection } from '../../broker/entities/broker-connection.entity';

/**
 * Regression: a stale or unprovable server-approved LIVE policy record must
 * surface as a TYPED allocation failure (stable machine code, HTTP 400 via
 * the controller, fail-closed allowed:false for the scheduler) — never as an
 * unhandled exception (500) from resolveApprovedLiveExecutionPolicy.
 */
describe('Stale approved LIVE policies fail closed with a typed error', () => {
  const user = '11111111-1111-4111-8111-111111111111';
  const connectionId = '22222222-2222-4222-8222-222222222222';
  const logicalAccountKey = 'pepperstone:live:usd:acct';

  const connection = {
    id: connectionId,
    userId: user,
    logicalAccountKey,
    brokerId: 'pepperstone-ctrader',
    providerBrokerIdentity: 'pepperstone',
    accountType: 'LIVE',
    accountCurrency: 'USD',
  } as unknown as BrokerConnection;

  const baseProfile = {
    userId: user,
    revision: 7,
    riskAcknowledgementAccepted: true,
    approvedLiveRiskPolicy: {
      brokerConnectionId: connectionId,
      logicalAccountKey,
      profileRevision: 5, // stale: the profile has moved on (kill switch/edit)
      policy: {
        version: 1,
        maxTradeRiskPercent: '1',
        maxDailyLossPercent: '4',
        maxEffectiveLeverage: 30,
        preferredLots: '0.10',
      },
      currencyExposureReducePercent: 2,
      currencyExposureBlockPercent: 6,
    },
  } as unknown as RiskProfile;

  const dataSource = {
    getRepository: jest.fn(),
    transaction: jest.fn(),
  } as unknown as DataSource;
  const brokerService = {
    findConnectionById: jest.fn(),
    getBrokerAccountState: jest.fn(),
  } as unknown as BrokerService;
  const budgetRepo = {
    findOne: jest.fn(),
  } as unknown as Repository<CapitalBudget>;

  const service = new AllocationService(dataSource, brokerService, {} as never, budgetRepo);

  beforeEach(() => {
    (brokerService.findConnectionById as jest.Mock).mockReset().mockResolvedValue(connection);
    (brokerService.getBrokerAccountState as jest.Mock)
      .mockReset()
      .mockResolvedValue({ equity: '1000.00', currency: 'USD' });
    (budgetRepo.findOne as jest.Mock).mockReset().mockResolvedValue({
      userId: user,
      logicalAccountKey,
      accountCurrency: 'USD',
      totalCapital: '1000',
    });
    (dataSource.getRepository as jest.Mock).mockReset().mockImplementation((entity: unknown) => {
      if (String(entity).includes('RiskProfile')) {
        return { findOne: jest.fn().mockResolvedValue(baseProfile) };
      }
      return { findOne: jest.fn() };
    });
  });

  it('maps a stale approved policy to ALLOCATION_APPROVED_LIVE_POLICY_STALE, not an unhandled 500', async () => {
    await expect(service.getUserCapitalAllocationState(user, connectionId)).rejects.toMatchObject({
      name: 'AllocationError',
      code: 'ALLOCATION_APPROVED_LIVE_POLICY_STALE',
    });
  });

  it('keeps the remediation actionable in the typed message', async () => {
    await expect(service.getUserCapitalAllocationState(user, connectionId)).rejects.toThrow(
      /revoke or re-approve/i,
    );
  });

  it('still resolves a fresh matching approval instead of failing', async () => {
    (dataSource.getRepository as jest.Mock).mockImplementation((entity: unknown) => {
      if (String(entity).includes('RiskProfile')) {
        return {
          findOne: jest.fn().mockResolvedValue({
            ...baseProfile,
            revision: 5,
            approvedLiveRiskPolicy: { ...baseProfile.approvedLiveRiskPolicy, profileRevision: 5 },
          }),
        };
      }
      return { findOne: jest.fn() };
    });
    (dataSource.transaction as jest.Mock).mockResolvedValue({
      committed: '0',
      inFlight: '0',
      pendingOrders: '0',
      openPositions: '0',
    });
    // accountLeverage is required for a provable resolution.
    (brokerService.findConnectionById as jest.Mock).mockResolvedValue({
      ...connection,
      accountLeverage: 30,
    });
    const state = await service.getUserCapitalAllocationState(user, connectionId);
    expect(state.approvedLiveExecutionPolicy).toMatchObject({
      profileRevision: 5,
      maxEffectiveLeverage: 30,
    });
  });

  it('non-LIVE and foreign connections never consult the approved policy', async () => {
    const foreign = {
      ...connection,
      accountType: 'DEMO' as unknown as BrokerConnection['accountType'],
    };
    (brokerService.findConnectionById as jest.Mock).mockReset().mockResolvedValue(foreign);
    (dataSource.transaction as jest.Mock).mockResolvedValue({
      committed: '0',
      inFlight: '0',
      pendingOrders: '0',
      openPositions: '0',
    });
    const state = await service.getUserCapitalAllocationState(user, connectionId);
    expect(state.approvedLiveExecutionPolicy).toBeUndefined();
    expect(dataSource.getRepository).not.toHaveBeenCalled();
  });

  it('exposes the typed code through the AllocationError contract', () => {
    const error = new AllocationError(
      'ALLOCATION_APPROVED_LIVE_POLICY_STALE',
      'the approved LIVE risk policy is stale',
    );
    expect(error.message).toContain('[ALLOCATION_APPROVED_LIVE_POLICY_STALE]');
    expect(error.code).toBe('ALLOCATION_APPROVED_LIVE_POLICY_STALE');
  });
});
