import { readLiveRecoveryAuthority } from './live-recovery-authority';

const scope = {
  userId: 'isolated-owner',
  brokerConnectionId: 'isolated-connection',
  logicalAccountKey: 'isolated-account',
  currency: 'USD',
  profileRevision: 9,
  credentialGeneration: 3,
};

describe('shared LIVE recovery authority', () => {
  it('does not query or relax baseline protection while the feature is off', async () => {
    const query = jest.fn();
    await expect(readLiveRecoveryAuthority(query, scope, false)).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });
  it('returns only fresh positive headroom for the exact approved scope', async () => {
    const query = jest.fn().mockResolvedValue([
      {
        grossLossUsd: '5.4',
        baselineUsd: '5.3',
        additionalUsd: '1',
        totalLimitUsd: '6.3',
      },
    ]);
    await expect(readLiveRecoveryAuthority(query, scope, true)).resolves.toEqual({
      grossLossUsd: '5.4',
      baselineUsd: '5.3',
      additionalUsd: '1',
      totalLimitUsd: '6.3',
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining("status = 'CONSUMED'"), [
      scope.userId,
      scope.brokerConnectionId,
      scope.logicalAccountKey,
      scope.currency,
      scope.profileRevision,
      scope.credentialGeneration,
    ]);
  });
  it.each([
    { grossLossUsd: '6.3', baselineUsd: '5.3', additionalUsd: '1', totalLimitUsd: '6.3' },
    { grossLossUsd: '5.2', baselineUsd: '5.3', additionalUsd: '1', totalLimitUsd: '6.3' },
    { grossLossUsd: '5.4', baselineUsd: '5.3', additionalUsd: '1', totalLimitUsd: '6.4' },
  ])('does not offer exhausted, rebased, or inconsistent authority: %j', async (row) => {
    await expect(
      readLiveRecoveryAuthority(jest.fn().mockResolvedValue([row]), scope, true),
    ).resolves.toBeNull();
  });
});
