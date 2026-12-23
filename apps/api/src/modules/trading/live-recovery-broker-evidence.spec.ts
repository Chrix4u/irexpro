import { ConflictException } from '@nestjs/common';
import { verifyFlatLiveBrokerExposure } from './live-recovery-broker-evidence';

const account = {
  id: 'test-connection',
  userId: 'test-owner',
  logicalAccountKey: 'test-logical',
  credentialGeneration: 7,
  brokerId: 'pepperstone-ctrader',
  providerBrokerIdentity: 'pepperstone',
  accountType: 'LIVE',
  accountCurrency: 'USD',
  status: 'CONNECTED',
  deletedAt: null,
  liveTradingEnabled: true,
};
const now = 1_000_000;

describe('LIVE recovery broker evidence', () => {
  it('returns only a server timestamp after a flat native reconciliation', async () => {
    const read = jest
      .fn()
      .mockResolvedValue({ connection: account, positionCount: 0, pendingOrderCount: 0 });
    await expect(verifyFlatLiveBrokerExposure(account, read, () => now)).resolves.toEqual({
      verifiedAt: new Date(now),
    });
    expect(read).toHaveBeenCalledWith(account.id, account.userId);
  });

  it.each([
    { positionCount: 1 },
    { pendingOrderCount: 1 },
    { positionCount: undefined },
    { pendingOrderCount: '0' },
    { connection: { ...account, credentialGeneration: 8 } },
    { connection: { ...account, logicalAccountKey: 'other' } },
    { connection: { ...account, userId: 'other' } },
    { connection: { ...account, accountType: 'DEMO' } },
    { connection: { ...account, liveTradingEnabled: false } },
  ])('refuses mismatched scope or nonzero/unknown exposure: %j', async (override) => {
    const read = jest.fn().mockResolvedValue({
      connection: account,
      positionCount: 0,
      pendingOrderCount: 0,
      ...override,
    });
    await expect(verifyFlatLiveBrokerExposure(account, read, () => now)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('does not treat an unavailable provider as a flat account', async () => {
    const read = jest.fn().mockRejectedValue(new Error('unavailable'));
    await expect(verifyFlatLiveBrokerExposure(account, read, () => now)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });

  it('refuses a reconciliation that takes too long to establish current truth', async () => {
    const time = jest
      .fn()
      .mockReturnValueOnce(now)
      .mockReturnValueOnce(now + 10_001);
    const read = jest
      .fn()
      .mockResolvedValue({ connection: account, positionCount: 0, pendingOrderCount: 0 });
    await expect(verifyFlatLiveBrokerExposure(account, read, time)).rejects.toBeInstanceOf(
      ConflictException,
    );
  });
});
