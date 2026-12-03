import type { DataSource } from 'typeorm';
import { AccountPerformanceReportingPeriodService } from './account-performance-reporting-period.service';

describe('AccountPerformanceReportingPeriodService', () => {
  const user = '11111111-1111-4111-8111-111111111111';
  const connection = '22222222-2222-4222-8222-222222222222';
  const request = '33333333-3333-4333-8333-333333333333';
  const period = '44444444-4444-4444-8444-444444444444';
  const startsAt = '2026-12-03T16:00:00.000Z';
  const row = { connection_id: connection, period_id: period, starts_at: new Date(startsAt) };

  function setup() {
    const query = jest.fn();
    const transaction = jest.fn().mockImplementation(async (fn) => fn({ query }));
    const service = new AccountPerformanceReportingPeriodService({
      query,
      transaction,
    } as unknown as DataSource);
    return { service, query, transaction };
  }

  it('returns the owned account period and never queries risk or billing', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([row]);
    await expect(service.get(user, connection)).resolves.toEqual({
      brokerConnectionId: connection,
      periodId: period,
      startsAt,
      reportOnly: true,
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('c.user_id=$2'), [connection, user]);
  });

  it('returns an explicit absent reporting period for a new account', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([{ ...row, period_id: null, starts_at: null }]);
    await expect(service.get(user, connection)).resolves.toMatchObject({
      periodId: null,
      startsAt: null,
      reportOnly: true,
    });
  });

  it('does not start a period for an account belonging to someone else', async () => {
    const { service, query } = setup();
    query.mockResolvedValue([]);
    await expect(service.start(user, connection, request)).rejects.toThrow(
      'Broker connection not found',
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE'), [connection, user]);
  });

  it('inserts only a scoped, idempotent report marker with a server-generated timestamp', async () => {
    const { service, query, transaction } = setup();
    query
      .mockResolvedValueOnce([{ id: connection }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    await expect(service.start(user, connection, request)).resolves.toMatchObject({
      startsAt,
      reportOnly: true,
    });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('ON CONFLICT (user_id,broker_connection_id,request_id) DO NOTHING'),
      [user, connection, request],
    );
    expect(query.mock.calls.map(([sql]) => sql).join(' ')).not.toMatch(
      /(?:UPDATE|DELETE FROM|INSERT INTO)\s+trading\.(?:orders|trades|risk_grants|trading_sessions)\b/i,
    );
  });

  it('rejects invalid requests before opening a transaction', async () => {
    const { service, query, transaction } = setup();
    await expect(service.start(user, connection, 'invalid')).rejects.toThrow(
      'Valid reporting request id required',
    );
    expect(query).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
  });
});
