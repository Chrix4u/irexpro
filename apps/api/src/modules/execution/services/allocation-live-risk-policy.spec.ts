import { DataSource } from 'typeorm';
import { AllocationService } from './allocation.service';
import { BrokerService } from '../../broker/broker.service';

describe('Account-scoped policy proposals are not execution authority', () => {
  const user = '11111111-1111-4111-8111-111111111111';
  const connection = '22222222-2222-4222-8222-222222222222';
  const dto = {
    brokerConnectionId: connection,
    maxTradeRiskPercent: '10',
    maxDailyLossPercent: '10',
    maxEffectiveLeverage: 500,
    preferredLots: '0.10',
  };
  const query = jest.fn();
  const service = new AllocationService(
    { query } as unknown as DataSource,
    {} as BrokerService,
    {} as never,
    {} as never,
  );
  beforeEach(() => query.mockReset());
  it('scopes the read by exact user, connection, currency, broker and LIVE mode', async () => {
    query.mockResolvedValue([
      { max_trade_risk_percent: '2', max_daily_loss_percent: '4', max_leverage_allowed: 30 },
    ]);
    expect(await service.getAccountLiveRiskPolicy(user, connection)).toMatchObject({
      proposalOnly: true,
    });
    const [sql, args] = query.mock.calls[0];
    expect(args).toEqual([user, connection]);
    expect(sql).toContain('b.user_id=$1 AND b.id=$2 AND b.deleted_at IS NULL');
    expect(sql).toContain("b.account_type='LIVE' AND b.account_currency='USD'");
    expect(sql).toContain('c.logical_account_key=b.logical_account_key');
    expect(sql).toContain('c.account_currency=b.account_currency');
  });
  it('reports the allocation loss and actual day boundary without granting authority', async () => {
    query.mockResolvedValue([
      {
        max_trade_risk_percent: '2',
        max_daily_loss_percent: '5',
        max_leverage_allowed: 30,
        allocation_day_timezone: 'America/Toronto',
        allocation_day_start: new Date('2026-12-09T05:00:00Z'),
        allocation_day_end: new Date('2026-12-10T05:00:00Z'),
        diagnostic_observed_at: new Date('2026-12-09T21:00:00Z'),
        diagnostic_equity: '46.96',
        diagnostic_equity_at: new Date('2026-12-09T20:59:50Z'),
        daily_loss: '2.43',
      },
    ]);
    expect(await service.getAccountLiveRiskPolicy(user, connection)).toMatchObject({
      allocationLossDiagnostic: {
        grossRealisedLossUsd: '2.43',
        capPercent: '4',
        snapshotCapUsd: '1.8784',
        snapshotThresholdReached: true,
        periodEnd: '2026-12-10T05:00:00.000Z',
        timeZone: 'America/Toronto',
        executionAuthority: 'NONE',
      },
    });
    const [sql, args] = query.mock.calls[0];
    expect(args).toEqual([user, connection]);
    expect(sql).toContain('t.broker_connection_id=b.id');
    expect(sql).toContain("t.closed_at >= date_trunc('day', NOW())");
    expect(sql).not.toMatch(/UPDATE |INSERT |DELETE /);
  });

  it('does not infer the threshold from a stale equity snapshot', async () => {
    query.mockResolvedValue([
      {
        max_trade_risk_percent: '2',
        max_daily_loss_percent: '5',
        max_leverage_allowed: 30,
        allocation_day_timezone: 'UTC',
        allocation_day_start: '2026-12-09T00:00:00Z',
        allocation_day_end: '2026-12-10T00:00:00Z',
        diagnostic_observed_at: '2026-12-09T21:00:00Z',
        diagnostic_equity: '46.96',
        diagnostic_equity_at: '2026-12-09T20:58:00Z',
        daily_loss: '2.43',
      },
    ]);
    expect(await service.getAccountLiveRiskPolicy(user, connection)).toMatchObject({
      allocationLossDiagnostic: {
        snapshotCapUsd: null,
        snapshotThresholdReached: null,
        executionAuthority: 'NONE',
      },
    });
  });

  it('updates only the proposal column and never updates executable limits', async () => {
    query
      .mockResolvedValueOnce([{ id: 'budget' }])
      .mockResolvedValueOnce([
        { max_trade_risk_percent: '2', max_daily_loss_percent: '4', max_leverage_allowed: 30 },
      ]);
    await service.saveAccountLiveRiskPolicyProposal(user, dto);
    const [sql, args] = query.mock.calls[0];
    expect(args.slice(0, 2)).toEqual([user, connection]);
    expect(JSON.parse(args[2])).toMatchObject({ version: 1, maxTradeRiskPercent: '10' });
    expect(sql).toContain('SET live_risk_policy_proposal=$3::jsonb, updated_at=NOW()');
    expect(sql).not.toMatch(
      /SET\s+max_|UPDATE trading\.risk_profiles|UPDATE trading\.trading_sessions/,
    );
    expect(sql).toContain("b.account_type='LIVE' AND b.account_currency='USD'");
  });
  it('rejects inconsistent proposals without querying the database', async () => {
    await expect(
      service.saveAccountLiveRiskPolicyProposal(user, { ...dto, maxDailyLossPercent: '4' }),
    ).rejects.toThrow();
    expect(query).not.toHaveBeenCalled();
  });
  it('fails closed on missing or foreign accounts', async () => {
    query.mockResolvedValue([]);
    await expect(service.getAccountLiveRiskPolicy(user, connection)).rejects.toThrow(
      'Account risk policy unavailable',
    );
    await expect(service.saveAccountLiveRiskPolicyProposal(user, dto)).rejects.toThrow(
      'Account risk policy unavailable',
    );
  });
});
