import {
  accountLiveRiskPolicyView,
  normalizeLiveRiskProposal,
  readReviewableLiveRiskProposal,
  liveRiskProposalFingerprint,
  readAccountLiveRiskPolicy,
  resolveApprovedLiveExecutionPolicy,
  validateAccountLiveRiskPolicy,
} from './account-live-risk-policy';

const draft = {
  maxTradeRiskPercent: '10',
  maxDailyLossPercent: '10',
  maxEffectiveLeverage: 500,
  preferredLots: '0.10',
};

describe('Account-local LIVE risk policy proposal', () => {
  it('normalizes the proposal but never substitutes it for the active policy', () => {
    const proposal = validateAccountLiveRiskPolicy(draft);
    const storedFive = { ...proposal, maxConcurrentPositions: 5 };
    expect(proposal).toEqual({
      ...draft,
      preferredLots: '0.1',
      version: 1,
      // Absent concurrency normalizes to the certified single position.
      maxConcurrentPositions: 1,
    });
    expect(
      accountLiveRiskPolicyView({
        max_trade_risk_percent: '2.00',
        max_daily_loss_percent: '5.00',
        max_leverage_allowed: 30,
        account_leverage: 500,
        live_risk_policy_proposal: storedFive,
      }),
    ).toMatchObject({
      active: {
        maxTradeRiskPercent: '2',
        maxDailyLossPercent: '4',
        maxEffectiveLeverage: 30,
        preferredLots: '0.1',
        maxConcurrentPositions: 1,
      },
      ownerAuthorizationLimits: { maxConcurrentPositions: 5 },
      proposal: storedFive,
      proposalOnly: true,
      brokerLeverage: 500,
    });
  });
  it.each([
    { maxTradeRiskPercent: '11' },
    { maxDailyLossPercent: '4' },
    { maxTradeRiskPercent: 'NaN' },
    { maxTradeRiskPercent: '1e1' },
    { maxEffectiveLeverage: 501 },
    { maxEffectiveLeverage: 10.5 },
    { preferredLots: '0' },
    { preferredLots: '1.01' },
  ])('rejects inconsistent or malformed proposals %j', (change) => {
    expect(() => validateAccountLiveRiskPolicy({ ...draft, ...change })).toThrow();
  });
  it('rejects malformed persisted proposals instead of silently treating them as valid', () => {
    expect(readAccountLiveRiskPolicy({ ...draft, version: 2 })).toBeNull();
    expect(readAccountLiveRiskPolicy({ ...draft, version: 1, preferredLots: null })).toBeNull();
  });
  it('preserves stricter profile limits and refuses unprovable active profile data', () => {
    expect(
      accountLiveRiskPolicyView({
        max_trade_risk_percent: '1',
        max_daily_loss_percent: '2',
        max_leverage_allowed: 20,
      }),
    ).toMatchObject({
      active: { maxTradeRiskPercent: '1', maxDailyLossPercent: '2', maxEffectiveLeverage: 20 },
      proposal: null,
      brokerLeverage: null,
    });
    expect(() => accountLiveRiskPolicyView({})).toThrow('ACCOUNT_RISK_PROFILE_UNPROVABLE');
  });
});

describe('Approved exact-account executable policy', () => {
  const connection = {
    id: 'connection',
    userId: 'owner',
    logicalAccountKey: 'ctrader|pepperstone|account',
    brokerId: 'pepperstone-ctrader',
    providerBrokerIdentity: 'pepperstone',
    accountType: 'LIVE' as never,
    accountCurrency: 'USD',
    accountLeverage: 300,
  };
  const profile = {
    userId: 'owner',
    revision: 7,
    riskAcknowledgementAccepted: true,
    approvedLiveRiskPolicy: {
      brokerConnectionId: connection.id,
      logicalAccountKey: connection.logicalAccountKey,
      profileRevision: 7,
      policy: validateAccountLiveRiskPolicy(draft),
      currencyExposureReducePercent: 8,
      currencyExposureBlockPercent: 12,
    },
  };
  it('resolves only a separate approved record and clamps leverage to the broker', () => {
    expect(resolveApprovedLiveExecutionPolicy(profile, connection, 'USD')).toMatchObject({
      maxTradeRiskPercent: '10',
      maxEffectiveLeverage: 300,
      profileRevision: 7,
      currencyExposureReducePercent: 8,
      currencyExposureBlockPercent: 12,
    });
    expect(
      resolveApprovedLiveExecutionPolicy(
        { ...profile, approvedLiveRiskPolicy: null },
        connection,
        'USD',
      ),
    ).toBeNull();
  });
  it('cannot cross into DEMO, another owner, another account or currency', () => {
    for (const changed of [
      { accountType: 'DEMO' as never },
      { userId: 'other' },
      { id: 'other' },
      { logicalAccountKey: 'other' },
      { accountCurrency: 'EUR' },
      { providerBrokerIdentity: 'other' },
    ])
      expect(
        resolveApprovedLiveExecutionPolicy(profile, { ...connection, ...changed }, 'USD'),
      ).toBeNull();
    expect(resolveApprovedLiveExecutionPolicy(profile, connection, 'EUR')).toBeNull();
  });
  it('fails closed on stale authority, missing acknowledgement or invalid exposure thresholds', () => {
    expect(() =>
      resolveApprovedLiveExecutionPolicy({ ...profile, revision: 8 }, connection, 'USD'),
    ).toThrow();
    expect(() =>
      resolveApprovedLiveExecutionPolicy(
        { ...profile, riskAcknowledgementAccepted: false },
        connection,
        'USD',
      ),
    ).toThrow();
    expect(() =>
      resolveApprovedLiveExecutionPolicy(profile, { ...connection, accountLeverage: 0 }, 'USD'),
    ).toThrow();
    expect(() =>
      resolveApprovedLiveExecutionPolicy(
        {
          ...profile,
          approvedLiveRiskPolicy: {
            ...profile.approvedLiveRiskPolicy,
            currencyExposureBlockPercent: 8,
          },
        },
        connection,
        'USD',
      ),
    ).toThrow();
  });
});

describe('reviewable proposal lineage', () => {
  it('requires separate exposure settings and explicit consent before a review fingerprint exists', () => {
    const policy = normalizeLiveRiskProposal(draft);
    expect(readReviewableLiveRiskProposal(policy)).toBeNull();
    expect(() =>
      normalizeLiveRiskProposal({ ...draft, currencyExposureReducePercent: 8 }),
    ).toThrow();
    expect(() =>
      normalizeLiveRiskProposal({
        ...draft,
        currencyExposureReducePercent: 8,
        currencyExposureBlockPercent: 12,
        acknowledgeRisk: false,
      }),
    ).toThrow();
    const reviewable = readReviewableLiveRiskProposal(
      normalizeLiveRiskProposal({
        ...draft,
        currencyExposureReducePercent: 8,
        currencyExposureBlockPercent: 12,
        acknowledgeRisk: true,
      }),
    )!;
    const scope = {
      userId: 'owner',
      connectionId: 'account',
      logicalAccountKey: 'key',
      profileRevision: 7,
    };
    const fingerprint = liveRiskProposalFingerprint(scope, reviewable);
    expect(fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(liveRiskProposalFingerprint({ ...scope, profileRevision: 8 }, reviewable)).not.toBe(
      fingerprint,
    );
    expect(liveRiskProposalFingerprint({ ...scope, connectionId: 'other' }, reviewable)).not.toBe(
      fingerprint,
    );
    expect(
      liveRiskProposalFingerprint(scope, { ...reviewable, currencyExposureBlockPercent: 13 }),
    ).not.toBe(fingerprint);
  });
});

describe('owner-authorized per-order lot ceiling', () => {
  it('validates and round-trips an explicit larger cap without changing the legacy default', () => {
    expect(validateAccountLiveRiskPolicy(draft)).not.toHaveProperty('maxLotsPerOrder');
    const p = validateAccountLiveRiskPolicy({ ...draft, maxLotsPerOrder: '10.00' });
    expect(p).toHaveProperty('maxLotsPerOrder', '10');
    expect(readAccountLiveRiskPolicy(p)).toEqual(p);
  });

  it.each(['0.99', '10.01', '1e1', null, 10])('rejects an invalid cap: %p', (cap) => {
    const p = { ...draft, maxLotsPerOrder: cap };
    expect(() =>
      validateAccountLiveRiskPolicy(p as Parameters<typeof validateAccountLiveRiskPolicy>[0]),
    ).toThrow();
    expect(readAccountLiveRiskPolicy({ ...p, version: 1 })).toBeNull();
  });

  it('binds consent to the exact cap and preserves the legacy baseline fingerprint', () => {
    const scope = { userId: 'u', connectionId: 'c', logicalAccountKey: 'a', profileRevision: 3 };
    const p = {
      ...validateAccountLiveRiskPolicy(draft),
      currencyExposureReducePercent: 2,
      currencyExposureBlockPercent: 3,
      acknowledgeRisk: true as const,
    };
    const baseline = liveRiskProposalFingerprint(scope, p);
    expect(liveRiskProposalFingerprint(scope, { ...p, maxLotsPerOrder: '1' })).toBe(baseline);
    expect(liveRiskProposalFingerprint(scope, { ...p, maxLotsPerOrder: '4' })).not.toBe(
      liveRiskProposalFingerprint(scope, { ...p, maxLotsPerOrder: '10' }),
    );
  });
});
