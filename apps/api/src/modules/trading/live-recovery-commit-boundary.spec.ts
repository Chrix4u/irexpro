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
  protection: { state: 'ACTIVE', recordedLossUsd: '5.30', remainingWaitSeconds: 1800 },
  riskPeriodDate: '2026-12-23',
  ownerDecisions: { liveResetAuthorization: { available: true } },
};

function fixture() {
  const events: string[] = [];
  const lockedConnection = jest.fn().mockResolvedValue(connection);
  const query = jest.fn(async (sql: string): Promise<Array<Record<string, unknown>>> => {
    if (sql.includes('pg_try_advisory_xact_lock')) {
      events.push('lock');
      return [{ acquired: true }];
    }
    if (sql.includes('SELECT 1 WHERE')) {
      events.push('exposure');
      return [];
    }
    if (sql.includes('WITH claimed')) {
      events.push('consume');
      return [{ id: 'isolated-approval', risk_profile_revision: 4 }];
    }
    if (sql.includes('FROM trading.trading_sessions')) {
      events.push('session');
      return [
        {
          id: 'active-fixture',
          status: 'ACTIVE',
          execution_mode: 'FULL_AUTO',
          approved_revision: '4',
        },
      ];
    }
    if (sql.includes('INSERT INTO')) {
      events.push('ledger');
      return [];
    }
    throw new Error('Unexpected query in isolated test');
  });
  const manager = { query, getRepository: () => ({ findOne: lockedConnection }) };
  const transaction = jest.fn(async (work) => work(manager));
  const broker = {
    readLivePolicyNativeExposure: jest
      .fn()
      .mockResolvedValue({ connection, positionCount: 0, pendingOrderCount: 0 }),
    isConnectionExecutable: jest.fn().mockReturnValue(true),
  };
  const audit = {
    logInTransaction: jest.fn(async () => {
      events.push('audit');
    }),
  };
  const ctor = DailyLossProtectionService as unknown as new (...args: unknown[]) => {
    recordLiveRecovery: (...args: unknown[]) => Promise<unknown>;
    projectStatus: (...args: unknown[]) => Promise<unknown>;
  };
  const service = new ctor({ transaction }, broker, {}, {}, {}, audit, {}, {});
  jest.spyOn(service, 'projectStatus').mockResolvedValue(before);
  const run = () =>
    service.recordLiveRecovery(connection.userId, 'isolated-request', scope, before);
  return { run, transaction, broker, lockedConnection, query, events };
}

describe('Atomic LIVE recovery boundary (isolated fixture)', () => {
  let oldFlag: string | undefined;
  beforeEach(() => {
    oldFlag = process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL;
    process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL = 'enabled';
  });
  afterEach(() => {
    if (oldFlag === undefined) delete process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL;
    else process.env.IREXPRO_LIVE_DAILY_LOSS_OWNER_APPROVAL = oldFlag;
  });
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

  it('does not consume an approval after the broker credentials were replaced', async () => {
    const f = fixture();
    f.lockedConnection.mockResolvedValue({ ...connection, credentialGeneration: 3 });
    await expect(f.run()).rejects.toBeInstanceOf(ConflictException);
    expect(f.events).toEqual(['lock']);
  });

  it('does not consume an approval while local execution has unresolved exposure', async () => {
    const f = fixture();
    f.query.mockResolvedValueOnce([{ acquired: true }]).mockResolvedValueOnce([{ id: 'busy' }]);
    await expect(f.run()).rejects.toBeInstanceOf(ConflictException);
    expect(f.query).toHaveBeenCalledTimes(2);
  });

  it('records the ledger and audit in the same transaction as consumption', async () => {
    const f = fixture();
    await expect(f.run()).resolves.toMatchObject({ recorded: true, resetApplied: true });
    expect(f.events).toEqual(['lock', 'exposure', 'consume', 'session', 'ledger', 'audit']);
    expect(f.transaction).toHaveBeenCalledTimes(1);
  });
});
