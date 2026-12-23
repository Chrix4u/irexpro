import { ConflictException } from '@nestjs/common';
import { resumeExistingLiveDailyLossSession } from './live-recovery-session';
const scope = {
  userId: 'test-owner',
  connectionId: 'test-broker',
  logicalAccountKey: 'test-account',
  reviewedRevision: 4,
};
const row = {
  id: 'test-session',
  status: 'SUSPENDED_RISK_LIMIT',
  execution_mode: 'FULL_AUTO',
  authority_generation: 11,
  approved_revision: '4',
};
describe('LIVE recovery session transition', () => {
  it('resumes only the exact daily-loss suspension and advances its authority', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ reason: 'DAILY_LOSS_LIMIT_REACHED' }])
      .mockResolvedValueOnce([{ id: row.id }]);
    await expect(resumeExistingLiveDailyLossSession(query, scope)).resolves.toEqual({
      sessionId: row.id,
      resumed: true,
    });
    expect(query.mock.calls[2][0]).toContain('authority_generation=authority_generation+1');
    expect(query.mock.calls[2][0]).not.toMatch(/peak_equity|opening_balance/i);
  });
  it.each(['MAX_DRAWDOWN_REACHED', 'BROKER_DISCONNECTED', null])(
    'never lifts a non-daily-loss suspension: %s',
    async (reason) => {
      const query = jest.fn().mockResolvedValueOnce([row]).mockResolvedValueOnce([{ reason }]);
      await expect(resumeExistingLiveDailyLossSession(query, scope)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(query).toHaveBeenCalledTimes(2);
    },
  );
  it('never starts a new session', async () => {
    const query = jest.fn().mockResolvedValueOnce([]);
    await expect(resumeExistingLiveDailyLossSession(query, scope)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('does not resume a session that the owner paused', async () => {
    const query = jest.fn().mockResolvedValueOnce([{ ...row, status: 'PAUSED' }]);
    await expect(resumeExistingLiveDailyLossSession(query, scope)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(query).toHaveBeenCalledTimes(1);
  });
});
