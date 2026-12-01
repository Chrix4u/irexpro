import {
  accountLiveRiskPolicyView,
  readAccountLiveRiskPolicy,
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
    expect(proposal).toEqual({ ...draft, preferredLots: '0.1', version: 1 });
    expect(
      accountLiveRiskPolicyView({
        max_trade_risk_percent: '2.00',
        max_daily_loss_percent: '5.00',
        max_leverage_allowed: 30,
        account_leverage: 500,
        live_risk_policy_proposal: proposal,
      }),
    ).toMatchObject({
      active: {
        maxTradeRiskPercent: '2',
        maxDailyLossPercent: '4',
        maxEffectiveLeverage: 30,
        preferredLots: '0.1',
      },
      proposal,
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
