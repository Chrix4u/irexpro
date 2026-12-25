import { SnapshotNotFreshError } from '../broker/services/broker-account-snapshot.service';
import { RiskService } from './risk.service';
import { RiskProfile } from './entities/risk-profile.entity';
import { BrokerConnection } from '../broker/entities/broker-connection.entity';
import { CapitalBudget } from '../execution/entities/capital-budget.entity';
import { BrokerMode, BrokerConnectionStatus } from '../broker/interfaces/broker-adapter.interface';
import {
  liveRiskProposalFingerprint,
  readReviewableLiveRiskProposal,
  resolveApprovedLiveExecutionPolicy,
} from './account-live-risk-policy';

describe('release-gated account policy approval', () => {
  const owner = '11111111-1111-4111-8111-111111111111';
  const connectionId = '22222222-2222-4222-8222-222222222222';
  const admin = '33333333-3333-4333-8333-333333333333';
  const key = 'ctrader|pepperstone|synthetic';
  const proposal = readReviewableLiveRiskProposal({
    version: 1,
    maxTradeRiskPercent: '10',
    maxDailyLossPercent: '10',
    maxEffectiveLeverage: 500,
    preferredLots: '0.1',
    currencyExposureReducePercent: 8,
    currencyExposureBlockPercent: 12,
    acknowledgeRisk: true,
  })!;
  const fingerprint = liveRiskProposalFingerprint(
    { userId: owner, connectionId, logicalAccountKey: key, profileRevision: 7 },
    proposal,
  );
  const dto = {
    userId: owner,
    brokerConnectionId: connectionId,
    expectedProfileRevision: 7,
    reviewFingerprint: fingerprint,
  };
  const originalEnabled = process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED;
  const originalFingerprint = process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT;
  afterEach(() => {
    if (originalEnabled === undefined) delete process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED;
    else process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED = originalEnabled;
    if (originalFingerprint === undefined)
      delete process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT;
    else process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT = originalFingerprint;
  });
  function fixture() {
    const profile = {
      id: 'profile',
      userId: owner,
      revision: 7,
      maxTradeRiskPercent: '2',
      maxDailyLossPercent: '5',
      maxLeverageAllowed: 30,
      riskAcknowledgementAccepted: true,
      approvedLiveRiskPolicy: null as Record<string, unknown> | null,
    };
    const connection = {
      id: connectionId,
      userId: owner,
      logicalAccountKey: key,
      accountType: BrokerMode.LIVE,
      brokerId: 'pepperstone-ctrader',
      providerBrokerIdentity: 'pepperstone',
      accountCurrency: 'USD',
      accountLeverage: 500,
      credentialGeneration: 1,
      status: BrokerConnectionStatus.CONNECTED,
      liveTradingEnabled: true,
    };
    const save = jest.fn(async (changes: Partial<typeof profile>) => {
      Object.assign(profile, changes);
      return profile;
    });
    const budget = { accountCurrency: 'USD', liveRiskPolicyProposal: proposal };
    const saveBudget = jest.fn().mockResolvedValue(budget);
    const query = jest.fn().mockResolvedValue([]);
    const em = {
      query,
      getRepository: jest.fn((type) => {
        if (type === RiskProfile) return { findOne: jest.fn().mockResolvedValue(profile), save };
        if (type === BrokerConnection) return { findOne: jest.fn().mockResolvedValue(connection) };
        if (type === CapitalBudget)
          return { findOne: jest.fn().mockResolvedValue(budget), save: saveBudget };
        throw new Error('unexpected repository');
      }),
    };
    const transaction = jest.fn(async (cb) => cb(em));
    const broker = {
      findConnectionById: jest.fn().mockResolvedValue(connection),
      isConnectionExecutable: jest.fn().mockReturnValue(true),
      readLivePolicyNativeExposure: jest
        .fn()
        .mockResolvedValue({ connection, positionCount: 0, pendingOrderCount: 0 }),
    };
    const audit = jest.fn().mockResolvedValue(undefined);
    const auditInTransaction = jest.fn().mockResolvedValue(undefined);
    const bump = jest.fn(async () => {
      profile.revision++;
    });
    const fresh = {
      currency: 'USD',
      equity: '100',
      leverage: 500,
      openPositionsCount: 0,
    };
    const resolveSnapshot = jest.fn().mockResolvedValue(fresh);
    const service = Object.create(RiskService.prototype) as RiskService;
    Object.assign(service, {
      brokerService: broker,
      brokerAccountSnapshotService: {
        resolveFreshSnapshotForNewExposure: resolveSnapshot,
      },
      profileRepo: { manager: { transaction } },
      auditService: { log: audit, logInTransaction: auditInTransaction },
      bumpProfileRevisionAndAuthority: bump,
    });
    return {
      service,
      profile,
      connection,
      save,
      query,
      transaction,
      broker,
      audit,
      bump,
      saveBudget,
      resolveSnapshot,
      auditInTransaction,
      em,
    };
  }
  function enable() {
    process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED = 'enabled';
    process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT = fingerprint;
  }
  it('is disabled by default and refuses a different release fingerprint before any broker call', async () => {
    delete process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED;
    const f = fixture();
    await expect(f.service.approveAccountLiveRiskPolicy(admin, dto)).rejects.toThrow();
    expect(f.broker.findConnectionById).not.toHaveBeenCalled();
    enable();
    await expect(
      f.service.approveAccountLiveRiskPolicy(admin, { ...dto, reviewFingerprint: '0'.repeat(64) }),
    ).rejects.toThrow();
    expect(f.transaction).not.toHaveBeenCalled();
  });
  it('refuses an open broker position and a nonquiescent local session', async () => {
    enable();
    const f = fixture();
    f.broker.readLivePolicyNativeExposure.mockResolvedValueOnce({
      connection: f.connection,
      positionCount: 1,
      pendingOrderCount: 0,
    });
    await expect(f.service.approveAccountLiveRiskPolicy(admin, dto)).rejects.toThrow();
    expect(f.transaction).not.toHaveBeenCalled();
    f.query.mockResolvedValueOnce([{ busy: true }]);
    await expect(f.service.approveAccountLiveRiskPolicy(admin, dto)).rejects.toThrow();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.bump).not.toHaveBeenCalled();
  });
  it('rejects a manual or unrecognized native pending order even with zero open positions', async () => {
    enable();
    const f = fixture();
    f.broker.readLivePolicyNativeExposure.mockResolvedValueOnce({
      connection: f.connection,
      positionCount: 0,
      pendingOrderCount: 1,
    });
    await expect(f.service.approveAccountLiveRiskPolicy(admin, dto)).rejects.toThrow();
    expect(f.transaction).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
  });
  it('stores the reviewed policy at the next authority revision without starting a session', async () => {
    enable();
    const f = fixture();
    const result = await f.service.approveAccountLiveRiskPolicy(admin, dto);
    expect(result).toMatchObject({
      sessionStarted: false,
      reviewFingerprint: fingerprint,
      approvedPolicy: { profileRevision: 8, maxTradeRiskPercent: '10' },
    });
    expect(f.save).toHaveBeenCalledTimes(1);
    expect(f.bump).toHaveBeenCalledTimes(1);
    expect(f.audit).toHaveBeenCalledTimes(1);
    expect(resolveApprovedLiveExecutionPolicy(f.profile, f.connection, 'USD')).toMatchObject({
      profileRevision: 8,
    });
  });

  it('revokes only the exact approval at the current revision and never starts a session', async () => {
    enable();
    const f = fixture();
    await f.service.approveAccountLiveRiskPolicy(admin, dto);
    const revoke = {
      brokerConnectionId: connectionId,
      expectedProfileRevision: 8,
      acknowledgeReturnToBaseline: true as const,
    };
    await expect(
      f.service.revokeAccountLiveRiskPolicy(owner, { ...revoke, expectedProfileRevision: 7 }),
    ).rejects.toThrow();
    f.query.mockResolvedValueOnce([{ busy: true }]);
    await expect(f.service.revokeAccountLiveRiskPolicy(owner, revoke)).rejects.toThrow();
    const result = await f.service.revokeAccountLiveRiskPolicy(owner, revoke);
    expect(result).toEqual({ revoked: true, sessionStarted: false });
    expect(f.profile.approvedLiveRiskPolicy).toBeNull();
    expect(f.profile.revision).toBe(9);
  });
  const ownerDto = {
    brokerConnectionId: connectionId,
    expectedProfileRevision: 7,
    maxTradeRiskPercent: '1.5',
    maxDailyLossPercent: '3',
    maxEffectiveLeverage: 20,
    preferredLots: '0.04',
    currencyExposureReducePercent: 1.5,
    currencyExposureBlockPercent: 2.5,
    acknowledgeRisk: true as const,
  };

  it.each([
    { code: 'SNAPSHOT_STALE', ageMs: 31000, maxAgeMs: 30000 },
    { code: 'SNAPSHOT_MISSING' },
  ] as const)(
    'refreshes $code once during owner authorization without starting trading',
    async (failure) => {
      const f = fixture();
      f.resolveSnapshot.mockRejectedValueOnce(new SnapshotNotFreshError(failure, connectionId));
      await expect(
        f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto),
      ).resolves.toMatchObject({
        sessionStarted: false,
      });
      expect(f.broker.readLivePolicyNativeExposure).toHaveBeenCalledTimes(1);
      expect(f.broker.readLivePolicyNativeExposure).toHaveBeenCalledWith(connectionId, owner, true);
      expect(f.resolveSnapshot).toHaveBeenCalledTimes(2);
    },
  );

  it('refreshes a recent health snapshot that has no verified position count', async () => {
    const f = fixture();
    const fresh = { currency: 'USD', equity: '100', leverage: 500, openPositionsCount: 0 };
    f.resolveSnapshot.mockResolvedValue(fresh).mockResolvedValueOnce({
      ...fresh,
      openPositionsCount: null,
    });
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).resolves.toMatchObject({
      sessionStarted: false,
    });
    expect(f.broker.readLivePolicyNativeExposure.mock.calls).toEqual([[connectionId, owner, true]]);
  });

  it('fails closed if refreshing the exact broker evidence does not yield a usable snapshot', async () => {
    const f = fixture();
    f.resolveSnapshot.mockRejectedValue(
      new SnapshotNotFreshError({ code: 'SNAPSHOT_MISSING' }, connectionId),
    );
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).rejects.toThrow();
    expect(f.broker.readLivePolicyNativeExposure).toHaveBeenCalledTimes(1);
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('refreshes once when the snapshot ages out during the native read', async () => {
    const f = fixture();
    const fresh = { currency: 'USD', equity: '100', leverage: 500, openPositionsCount: 0 };
    f.resolveSnapshot
      .mockResolvedValue(fresh)
      .mockResolvedValueOnce(fresh)
      .mockRejectedValueOnce(
        new SnapshotNotFreshError(
          { code: 'SNAPSHOT_STALE', ageMs: 30001, maxAgeMs: 30000 },
          connectionId,
        ),
      );
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).resolves.toMatchObject({
      sessionStarted: false,
    });
    expect(f.broker.readLivePolicyNativeExposure.mock.calls).toEqual([
      [connectionId, owner],
      [connectionId, owner, true],
    ]);
  });

  it('does not refresh malformed financial evidence', async () => {
    const f = fixture();
    f.resolveSnapshot.mockRejectedValue(
      new SnapshotNotFreshError({ code: 'SNAPSHOT_MALFORMED', field: 'equity' }, connectionId),
    );
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).rejects.toThrow();
    expect(f.broker.readLivePolicyNativeExposure).not.toHaveBeenCalled();
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('allows the authenticated owner to authorize bounded preferences without the admin release gate', async () => {
    delete process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED;
    delete process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT;
    const f = fixture();
    const result = await f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto);
    expect(result).toMatchObject({
      sessionStarted: false,
      approvedPolicy: {
        profileRevision: 8,
        maxTradeRiskPercent: '1.5',
        preferredLots: '0.04',
      },
    });
    expect(f.broker.findConnectionById).toHaveBeenCalledWith(connectionId, owner);
    expect(f.profile.approvedLiveRiskPolicy).toMatchObject({
      approvedBy: owner,
      authorizationKind: 'OWNER_SELF_SERVICE',
      profileRevision: 8,
    });
    expect(f.saveBudget).toHaveBeenCalledTimes(1);
    expect(f.auditInTransaction).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: owner,
        metadata: expect.objectContaining({
          event: 'ACCOUNT_LIVE_RISK_POLICY_OWNER_AUTHORIZED',
          acknowledgedRisk: true,
        }),
      }),
      f.em,
    );
    expect(f.audit).not.toHaveBeenCalled();
  });

  it.each([
    { maxTradeRiskPercent: '2.5' },
    { maxDailyLossPercent: '5' },
    { maxEffectiveLeverage: 31 },
    { currencyExposureReducePercent: 2.1 },
    { currencyExposureBlockPercent: 3.1 },
    { expectedProfileRevision: 6 },
    { maxConcurrentPositions: 6 },
  ])(
    'rejects self-service settings outside the certified envelope or current revision: %p',
    async (edit) => {
      const f = fixture();
      await expect(
        f.service.authorizeAccountLiveRiskPolicy(owner, { ...ownerDto, ...edit }),
      ).rejects.toThrow();
      expect(f.save).not.toHaveBeenCalled();
      expect(f.saveBudget).not.toHaveBeenCalled();
      expect(f.auditInTransaction).not.toHaveBeenCalled();
    },
  );

  it('immediately authorizes five for the owner without a manual approval pin', async () => {
    const f = fixture();
    const receipt = await f.service.authorizeAccountLiveRiskPolicy(owner, {
      ...ownerDto,
      maxConcurrentPositions: 5,
    });
    expect(receipt).toMatchObject({
      sessionStarted: false,
      approvedPolicy: { maxConcurrentPositions: 5, profileRevision: 8 },
    });
    expect(f.auditInTransaction).toHaveBeenCalledTimes(1);
  });

  it('authorizes 10 lots for the exact owner without changing other limits or starting a session', async () => {
    const f = fixture();
    const receipt = await f.service.authorizeAccountLiveRiskPolicy(owner, {
      ...ownerDto,
      maxLotsPerOrder: '10',
    });
    expect(receipt).toMatchObject({
      sessionStarted: false,
      approvedPolicy: {
        maxLotsPerOrder: '10',
        maxTradeRiskPercent: ownerDto.maxTradeRiskPercent,
        maxDailyLossPercent: ownerDto.maxDailyLossPercent,
        profileRevision: 8,
      },
    });
    expect(f.profile.approvedLiveRiskPolicy).toMatchObject({ policy: { maxLotsPerOrder: '10' } });
  });

  it('still permits the owner to select one position', async () => {
    const f = fixture();
    const single = await f.service.authorizeAccountLiveRiskPolicy(owner, {
      ...ownerDto,
      maxConcurrentPositions: 1,
    });
    expect(single.approvedPolicy).toMatchObject({ maxConcurrentPositions: 1 });
  });

  it('retains the legacy pinned admin path for reviewed proposals', async () => {
    const f = fixture();
    // The independently reviewed proposal at capacity 5 carries a distinct
    // v2-concurrency fingerprint and is approvable through the release gate.
    const reviewedProposal = readReviewableLiveRiskProposal({
      version: 1,
      maxTradeRiskPercent: '10',
      maxDailyLossPercent: '10',
      maxEffectiveLeverage: 500,
      preferredLots: '0.1',
      currencyExposureReducePercent: 8,
      currencyExposureBlockPercent: 12,
      acknowledgeRisk: true,
      maxConcurrentPositions: 5,
    })!;
    const reviewedFingerprint = liveRiskProposalFingerprint(
      { userId: owner, connectionId, logicalAccountKey: key, profileRevision: 7 },
      reviewedProposal,
    );
    // A capacity change must move the fingerprint — it is review-bound.
    expect(reviewedFingerprint).not.toBe(
      liveRiskProposalFingerprint(
        { userId: owner, connectionId, logicalAccountKey: key, profileRevision: 7 },
        { ...reviewedProposal, maxConcurrentPositions: 1 },
      ),
    );
    process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_ENABLED = 'enabled';
    process.env.IREXPRO_LIVE_RISK_POLICY_APPROVAL_FINGERPRINT = reviewedFingerprint;
    // The saved account proposal must carry the exact reviewed capacity.
    const budgetRow = await (
      f.em.getRepository(CapitalBudget) as unknown as {
        findOne: () => Promise<Record<string, unknown>>;
      }
    ).findOne();
    budgetRow.liveRiskPolicyProposal = reviewedProposal;
    const approved = await f.service.approveAccountLiveRiskPolicy(admin, {
      userId: owner,
      brokerConnectionId: connectionId,
      expectedProfileRevision: 7,
      reviewFingerprint: reviewedFingerprint,
    });
    expect(approved).toMatchObject({
      sessionStarted: false,
      approvedPolicy: { maxConcurrentPositions: 5 },
    });
    expect(f.profile.approvedLiveRiskPolicy).toMatchObject({
      authorizationKind: 'ADMIN_REVIEW',
    });
  });

  it('rejects missing consent before touching the broker', async () => {
    const f = fixture();
    await expect(
      f.service.authorizeAccountLiveRiskPolicy(owner, {
        ...ownerDto,
        acknowledgeRisk: false as unknown as true,
      }),
    ).rejects.toThrow();
    expect(f.broker.findConnectionById).not.toHaveBeenCalled();
  });

  it('refuses an unowned connection and active trading, and propagates strict audit failures', async () => {
    const f = fixture();
    f.broker.findConnectionById.mockRejectedValueOnce(new Error('not owned'));
    await expect(f.service.authorizeAccountLiveRiskPolicy(admin, ownerDto)).rejects.toThrow();
    expect(f.save).not.toHaveBeenCalled();
    f.query.mockResolvedValueOnce([{ busy: true }]);
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).rejects.toThrow();
    expect(f.save).not.toHaveBeenCalled();
    f.auditInTransaction.mockRejectedValueOnce(new Error('audit failure'));
    await expect(f.service.authorizeAccountLiveRiskPolicy(owner, ownerDto)).rejects.toThrow(
      'audit failure',
    );
    expect(f.audit).not.toHaveBeenCalled();
  });
});
