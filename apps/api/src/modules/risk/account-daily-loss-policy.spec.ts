import { ExactDecimal } from '../../common/utils/exact-decimal';
import { accountDailyLossCap, readAccountDailyLossPolicy } from './account-daily-loss-policy';

const scope = {
  userId: 'owner',
  brokerConnectionId: 'broker',
  logicalAccountKey: 'account',
  currency: 'USD',
  accountType: 'LIVE',
};
describe('account-specific daily loss policy', () => {
  it.each(['LIVE', 'DEMO'])(
    'scopes the mode and reset to the full %s account identity',
    async (accountType) => {
      const reset = new Date('2030-01-01T08:00:00Z');
      const query = jest
        .fn()
        .mockResolvedValue([{ mode: 'OWNER_DECISION', pct: '1.25', usd: '15', reset_at: reset }]);
      const policy = await readAccountDailyLossPolicy(query, { ...scope, accountType });
      expect(query.mock.calls[0][1]).toEqual(['owner', 'broker', 'account', 'USD', accountType]);
      expect(query.mock.calls[0][0]).toContain('d.account_type=$5');
      expect(query.mock.calls[0][0]).toContain('d.reset_applied');
      expect(policy).toEqual({
        mode: 'OWNER_DECISION',
        configuredPercent: '1.25',
        configuredUsd: '15',
        persisted: true,
        updatedAt: null,
        resetAt: reset,
      });
    },
  );
  it.each(['AUTOMATIC_PROTECTION', 'DISABLED'])(
    'does not reuse an owner reset in mode %s',
    async (mode) => {
      const result = await readAccountDailyLossPolicy(
        async () => [{ mode, reset_at: '2030-01-01T08:00:00Z' }],
        scope,
      );
      expect(result.resetAt).toBeNull();
    },
  );
  it('preserves distinct missing-row defaults', async () => {
    expect(await readAccountDailyLossPolicy(async () => [], scope)).toMatchObject({
      mode: 'AUTOMATIC_PROTECTION',
      persisted: false,
    });
    expect(
      await readAccountDailyLossPolicy(async () => [], { ...scope, accountType: 'DEMO' }),
    ).toMatchObject({ mode: 'OWNER_DECISION', persisted: false });
  });
  it('selects the smaller exact cap and does not mistake foreign currency for USD', async () => {
    const policy = await readAccountDailyLossPolicy(
      async () => [{ mode: 'OWNER_DECISION', pct: '1.005', usd: '10.051' }],
      scope,
    );
    expect(accountDailyLossCap(policy, ExactDecimal.parse('1000'), '2', 'USD').toString()).toBe(
      '10.05',
    );
    expect(() => accountDailyLossCap(policy, ExactDecimal.parse('1000'), '2', 'EUR')).toThrow(
      'USD',
    );
  });
  it('rejects malformed stored thresholds', async () => {
    await expect(
      readAccountDailyLossPolicy(async () => [{ mode: 'AUTOMATIC_PROTECTION', pct: 'bad' }], scope),
    ).rejects.toThrow('Invalid configured');
  });
});
