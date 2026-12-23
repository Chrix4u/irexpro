import { ConflictException } from '@nestjs/common';
import { DailyLossProtectionService } from './daily-loss-protection.service';

const connection = {
  id: 'isolated-connection',
  userId: 'isolated-owner',
  logicalAccountKey: 'isolated-account',
  credentialGeneration: 2,
  accountType: 'LIVE',
  accountCurrency: 'USD',
  providerBrokerIdentity: 'pepperstone',
  brokerId: 'pepperstone-ctrader',
  status: 'CONNECTED',
  liveTradingEnabled: true,
  deletedAt: null,
};
const scope = {
  connection,
  logicalAccountKey: connection.logicalAccountKey,
  accountCurrency: 'USD',
};
const before = {
  protection: {
    state: 'ACTIVE',
    recordedLossUsd: '5.30',
    remainingWaitSeconds: 1800,
    periodEndIso: '2099-12-31T00:00:00Z',
  },
  riskPeriodDate: '2026-12-23',
  ownerDecisions: { resetAndResumeAvailable: true },
};

function fixture(accountType: 'LIVE' | 'DEMO' = 'LIVE') {
  const account = { ...connection, accountType };
  const target = { ...scope, connection: account };
  const events: string[] = [];
  const lockedConnection = jest.fn().mockResolvedValue(account);
  const query = jest.fn(async (sql: string): Promise<Array<Record<string, unknown>>> => {
    if (sql.includes('pg_try_advisory_xact_lock')) {
      events.push('lock');
      return [{ acquired: true }];
    }
    if (sql.includes('SELECT 1 WHERE')) {
      events.push('exposure');
      return [];
    }
    if (sql.includes('FROM trading.trading_sessions')) {
      events.push('session');
      return [
        {
          id: 'active-fixture',
          status: 'ACTIVE',
          execution_mode: 'FULL_AUTO',
          approved_revision: null,
        },
      ];
    }
    if (sql.includes('INSERT INTO')) {
      events.push('ledger');
      return [];
    }
    throw new Error('Unexpected query in isolated test');
  });
  const manager = {
    query,
    getRepository: (entity: { name: string }) => ({
      findOne:
        entity.name === 'RiskProfile'
          ? jest.fn().mockResolvedValue({ userId: account.userId, approvedLiveRiskPolicy: null })
          : lockedConnection,
    }),
  };
  const transaction = jest.fn(async (work) => work(manager));
  const broker = {
    readLivePolicyNativeExposure: jest
      .fn()
      .mockResolvedValue({ connection: account, positionCount: 0, pendingOrderCount: 0 }),
    isConnectionExecutable: jest.fn().mockReturnValue(true),
  };
  const audit = {
    logInTransaction: jest.fn(async () => {
      events.push('audit');
    }),
  };
  const ctor = DailyLossProtectionService as unknown as new (...args: unknown[]) => {
    resetOwnerWindow: (...args: unknown[]) => Promise<unknown>;
    projectStatus: (...args: unknown[]) => Promise<unknown>;
  };
  const service = new ctor({ transaction }, broker, {}, {}, {}, audit, {}, {});
  jest.spyOn(service, 'projectStatus').mockResolvedValue(before);
  const run = () =>
    service.resetOwnerWindow(account.userId, 'isolated-request', 'OWNER_PASSWORD', target, before);
  return { run, transaction, broker, lockedConnection, query, events, service, audit };
}

describe('Atomic owner daily-loss reset boundary (isolated fixture)', () => {
  it('does not open a write transaction if the provider sees a working order', async () => {
    const f = fixture();
    f.broker.readLivePolicyNativeExposure.mockResolvedValue({
      connection,
      positionCount: 0,
      pendingOrderCount: 1,
    });
    await expect(f.run()).rejects.toBeInstanceOf(ConflictException);
    expect(f.transaction).not.toHaveBeenCalled();
  });

  it('does not apply a reset after the broker credentials were replaced', async () => {
    const f = fixture();
    f.lockedConnection.mockResolvedValue({ ...connection, credentialGeneration: 3 });
    await expect(f.run()).rejects.toBeInstanceOf(ConflictException);
    expect(f.events).toEqual(['lock']);
  });

  it('does not apply a reset while local execution has unresolved exposure', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ id: 'busy' }]);
    await expect(f.run()).rejects.toBeInstanceOf(ConflictException);
    expect(f.query).toHaveBeenCalledTimes(2);
  });

  it('records the ledger and audit in the same transaction as the session check', async () => {
    const f = fixture();
    await expect(f.run()).resolves.toMatchObject({ recorded: true, resetApplied: true });
    expect(f.events).toEqual(['lock', 'exposure', 'session', 'ledger', 'audit']);
    expect(f.transaction).toHaveBeenCalledTimes(1);
  });

  it('does not request broker LIVE evidence for a DEMO owner reset', async () => {
    const f = fixture('DEMO');
    await expect(f.run()).resolves.toMatchObject({ resetApplied: true });
    expect(f.broker.readLivePolicyNativeExposure).not.toHaveBeenCalled();
    expect(f.events).toEqual(['lock', 'exposure', 'session', 'ledger', 'audit']);
  });

  it('refuses if account mode has changed at the write boundary', async () => {
    const f = fixture();
    jest.spyOn(f.service, 'projectStatus').mockResolvedValue({
      ...before,
      ownerDecisions: { resetAndResumeAvailable: false },
    });
    await expect(f.run()).rejects.toThrow(/status or mode changed/);
    expect(f.events).toEqual(['lock']);
    expect(f.audit.logInTransaction).not.toHaveBeenCalled();
  });
});
