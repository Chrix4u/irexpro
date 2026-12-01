import { DataSource } from 'typeorm';
import { AllocationService } from './allocation.service';
import { BrokerService } from '../../broker/broker.service';
describe('account-scoped historical lot sizing', () => {
  const user = '11111111-1111-4111-8111-111111111111';
  const connection = '22222222-2222-4222-8222-222222222222';
  const trade = '33333333-3333-4333-8333-333333333333';
  const query = jest.fn();
  const service = new AllocationService(
    { query } as unknown as DataSource,
    {} as BrokerService,
    {} as never,
    {} as never,
  );
  beforeEach(() => query.mockReset());
  it('uses a parameterized exact ownership/account/trade join, with no broker mutation', async () => {
    query.mockResolvedValue([
      {
        allocated_lots: '0.01',
        trade_lots: '0.01',
        account_currency: 'USD',
        sizing_inputs: { accountCurrency: 'USD' },
      },
    ]);
    expect(await service.getTradeLotSizingEvidence(user, connection, trade)).toMatchObject({
      allocatedLots: '0.01',
    });
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, args] = query.mock.calls[0];
    expect(args).toEqual([user, connection, trade]);
    expect(sql).toMatch(/WHERE t\.user_id = \$1 AND t\.broker_connection_id = \$2 AND t\.id = \$3/);
    expect(sql).toContain('a.user_id = t.user_id');
    expect(sql).toContain('a.broker_connection_id = t.broker_connection_id');
    expect(sql).toContain('a.logical_account_key = t.logical_account_key');
    expect(sql).toContain('a.account_currency = t.account_currency');
    expect(sql).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/i);
  });
  it('returns no evidence for unavailable or unauthorized records', async () => {
    query.mockResolvedValue([]);
    expect(await service.getTradeLotSizingEvidence(user, connection, trade)).toBeNull();
  });
});
