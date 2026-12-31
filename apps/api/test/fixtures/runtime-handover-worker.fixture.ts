// Disposable PostgreSQL + synthetic provider process only. No production
// Nest application, transport credentials or broker/network client.
import { Client } from 'pg';
import { AccountRuntimeWorkerDirectory } from '../../src/modules/execution/runtime-handover/account-runtime-worker-directory';
import {
  OrderRuntimeOperationService,
  RuntimeWorkClaim,
} from '../../src/modules/execution/runtime-handover/order-runtime-operation.service';
import {
  createNativeExposureProof,
  NativeExposureIdentity,
  NativeProtectionPosition,
} from '../../src/modules/execution/runtime-handover/native-exposure-proof';
import { ManagedManualCloseRouter } from '../../src/modules/execution/runtime-handover/managed-manual-close-router';
import { ManagedOwnerCommandTransport } from '../../src/modules/execution/runtime-handover/managed-owner-command-transport';
import { ManagedManualCloseTransport } from '../../src/modules/execution/runtime-handover/managed-manual-close-transport';
import { BrokerAdapterRegistry } from '../../src/modules/broker/adapters/broker-adapter.registry';
import type {
  IBrokerAdapter,
  BrokerOrderModification,
} from '../../src/modules/broker/interfaces/broker-adapter.interface';

const schema = process.env.IREX_FIXTURE_SCHEMA ?? '';
if (
  process.env.NODE_ENV !== 'test' ||
  process.env.DB_NAME !== 'irexpro_risk_concurrency' ||
  !/^runtime_handover_[a-f0-9]{32}$/.test(schema)
)
  throw new Error('DISPOSABLE_TEST_DATABASE_REQUIRED');
const identity = {
  instanceId: process.env.IREX_FIXTURE_WORKER ?? '',
  sourceSha: process.env.IREX_FIXTURE_SHA ?? '',
};
const pg = new Client({
  host: process.env.DB_HOST ?? '127.0.0.1',
  port: Number(process.env.DB_PORT ?? 5432),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
});
const connected = pg.connect();
const db = {
  query: async (sql: string, params: unknown[] = []) => {
    await connected;
    return (await pg.query(sql.replace(/(?:trading|broker)\./g, schema + '.'), params)).rows;
  },
};
const directory = new AccountRuntimeWorkerDirectory(db, identity);
const ops = new OrderRuntimeOperationService(identity.instanceId, db);
const claims = new Map<string, RuntimeWorkClaim>();
const accountIdentity = async (account: string): Promise<NativeExposureIdentity> => {
  const rows = await db.query(
    'SELECT account_id,account_type FROM broker.broker_connections WHERE id=$1 AND deleted_at IS NULL',
    [account],
  );
  if (rows.length !== 1 || !['LIVE', 'DEMO'].includes(rows[0].account_type))
    throw new Error('FIXTURE_ACCOUNT_NOT_FOUND');
  return {
    connectionId: account,
    providerAccountId: rows[0].account_id,
    accountMode: rows[0].account_type,
  };
};
const fakePosition = async (
  account: string,
  positionId?: string,
): Promise<NativeProtectionPosition | null> => {
  const expected = await accountIdentity(account);
  const rows = await db.query('SELECT * FROM trading.fixture_broker_positions WHERE account=$1', [
    account,
  ]);
  if (!rows.length || (positionId !== undefined && rows[0].position_id !== positionId)) return null;
  const p = rows[0];
  // Give the native observation strictly post-dispatch millisecond evidence.
  await new Promise((r) => setTimeout(r, 5));
  return {
    ...expected,
    positionId: p.position_id,
    nativeSymbolId: '101',
    nativeVolume: '500000',
    instrument: p.instrument,
    direction: p.direction,
    lotSize: p.lot_size,
    openPrice: p.open_price,
    stopLoss: p.stop_value,
    takeProfit: p.target_value,
    trailingStop: false,
    guaranteedStop: false,
    observedAt: new Date(),
  };
};
const proof = async (account: string) => {
  const expected = await accountIdentity(account);
  const p = await fakePosition(account);
  const now = new Date();
  return {
    ...createNativeExposureProof(
      expected,
      {
        ...expected,
        observedAt: now,
        complete: true,
        orders: [],
        positions: p
          ? [
              {
                externalOrderId: p.positionId,
                instrument: p.instrument,
                direction: p.direction,
                lotSize: p.lotSize,
                openPrice: p.openPrice,
                stopLoss: p.stopLoss,
                takeProfit: p.takeProfit,
                openedAt: new Date('2026-01-01T00:00:00Z'),
              },
            ]
          : [],
      },
      now,
    ),
    credentialGeneration: 0,
  };
};
function syntheticAdapter(account: string, lostAck: boolean): IBrokerAdapter {
  return {
    brokerId: 'fixture',
    brokerName: 'DISPOSABLE synthetic broker',
    supportsDemo: true,
    readNativeProtectionPosition: async (expected: NativeExposureIdentity, positionId: string) => {
      const p = await fakePosition(account, positionId);
      if (!p) return null;
      if (
        expected.connectionId !== p.connectionId ||
        expected.providerAccountId !== p.providerAccountId ||
        expected.accountMode !== p.accountMode
      )
        throw new Error('FIXTURE_NATIVE_IDENTITY_MISMATCH');
      return p;
    },
    modifyOrder: async (
      positionId: string,
      changes: BrokerOrderModification,
      before?: NativeProtectionPosition,
    ) => {
      if (!before || before.connectionId !== account || before.positionId !== positionId)
        throw new Error('FIXTURE_NATIVE_COMPARE_MISSING');
      const written = await db.query(
        `
        WITH changed AS (
          UPDATE trading.fixture_broker_positions SET stop_value=$3,target_value=$4
            WHERE account=$1 AND position_id=$2 AND stop_value=$5 AND target_value=$6
            RETURNING account,stop_value,target_value
        )
        INSERT INTO trading.fixture_provider_mutations(account,worker,pid,stop_value,target_value)
          SELECT account,$7,$8,stop_value,target_value FROM changed RETURNING account
        `,
        [
          account,
          positionId,
          changes.newStopLoss,
          changes.newTakeProfit,
          before.stopLoss,
          before.takeProfit,
          identity.instanceId,
          process.pid,
        ],
      );
      if (written.length !== 1) throw new Error('FIXTURE_NATIVE_COMPARE_FAILED');
      if (lostAck) throw new Error('FIXTURE_LOST_RESPONSE');
      return { success: true, status: 'FILLED', externalOrderId: positionId };
    },
  } as unknown as IBrokerAdapter;
}
async function command(m: any): Promise<unknown> {
  switch (m.action) {
    case 'register':
      await directory.registerReadReady();
      return process.pid;
    case 'bootstrap':
      await directory.bootstrapFlatAccount(
        m.account,
        { revision: m.revision, token: m.token },
        () => proof(m.account),
      );
      return true;
    case 'proof':
      return proof(m.account);
    case 'route':
      return directory.route(m.userId, m.account);
    case 'hold': {
      const claim = await ops.beginAccountWork(m.account, m.generation);
      claims.set(claim.workId, claim);
      return claim.workId;
    }
    case 'finish': {
      const claim = claims.get(m.workId);
      if (!claim) throw new Error('FIXTURE_WORK_NOT_FOUND');
      await ops.finishAccountWork(claim);
      claims.delete(m.workId);
      return true;
    }
    case 'repair': {
      // This is the real routed-work and actual registry mutation guard, with
      // fake native provider callbacks backed only by the disposable DB.
      const registry = new BrokerAdapterRegistry(ops.guard);
      registry.register(syntheticAdapter(m.account, !!m.lostAck), () =>
        syntheticAdapter(m.account, !!m.lostAck),
      );
      const adapter = registry.getAdapterForConnection(m.account, 'fixture');
      return ops.withRoutedAccountWork(m.account, m.generation, async () =>
        ops.restoreProtection(
          {
            identity: await accountIdentity(m.account),
            tradeId: m.tradeId,
            positionId: m.positionId,
            desiredStop: m.desiredStop,
            desiredTarget: m.desiredTarget,
          },
          adapter,
        ),
      );
    }
    case 'manual-close-forward': {
      const transport = new ManagedManualCloseTransport<{ id: string; pid: number }>(
        db,
        identity,
        20,
        5000,
      );
      const router = new ManagedManualCloseRouter(
        db,
        directory,
        ops,
        async () => {
          throw Error('FIXTURE_WRONG_LOCAL_OWNER');
        },
        (route, command) => transport.forward(route, command),
      );
      return router.closeOwnedTrade(m.userId, m.tradeId);
    }
    case 'manual-close-poll': {
      const transport = new ManagedManualCloseTransport<{ id: string; pid: number }>(
        db,
        identity,
        20,
        5000,
      );
      const router = new ManagedManualCloseRouter(
        db,
        directory,
        ops,
        async (tradeId, userId) => {
          const row = await db.query(
            "UPDATE trading.trades SET status='CLOSED' WHERE id=$1 AND user_id=$2 AND status='OPEN' RETURNING id",
            [tradeId, userId],
          );
          if (row.length !== 1) throw Error('FIXTURE_CLOSE_REFUSED');
          await db.query('INSERT INTO trading.fixture_manual_close VALUES($1,$2,$3)', [
            tradeId,
            identity.instanceId,
            process.pid,
          ]);
          if (m.lostAck) throw Error('FIXTURE_LOST_CLOSE_ACK');
          return { id: tradeId, pid: process.pid };
        },
        (route, command) => transport.forward(route, command),
      );
      return transport.runOwnedCycle((command) => router.acceptTrusted(command));
    }
    case 'owner-command-forward': {
      const transport = new ManagedOwnerCommandTransport(db, identity, 20, 5000);
      const route = await directory.route(m.userId, m.account);
      if (!route) throw Error('FIXTURE_NO_ROUTE');
      return transport.forward({
        userId: m.userId,
        connectionId: m.account,
        destination: route,
        action: m.commandAction,
        subjectId: m.subjectId,
        mode: m.mode,
      });
    }
    case 'owner-command-poll': {
      const transport = new ManagedOwnerCommandTransport(db, identity, 20, 5000);
      return transport.runOwnedCycle((c) =>
        ops.withRoutedAccountWork(c.connectionId, c.destination.generation, async () => {
          if (c.action === 'CONNECT_BROKER') {
            await db.query(
              "UPDATE broker.broker_connections SET status='CONNECTED' WHERE id=$1 AND user_id=$2",
              [c.connectionId, c.userId],
            );
            return { brokerConnectionId: c.connectionId, status: 'CONNECTED' };
          }
          if (c.action === 'START_SESSION') {
            await db.query('INSERT INTO trading.trading_sessions VALUES($1,$2,$3,$4)', [
              m.sessionId,
              c.userId,
              c.connectionId,
              c.mode,
            ]);
            return {
              id: m.sessionId,
              brokerConnectionId: c.connectionId,
              executionMode: c.mode,
            } as never;
          }
          if (m.lostAck) throw Error('FIXTURE_CONFIRMATION_OUTCOME_UNKNOWN');
          await db.query(
            "UPDATE trading.execution_confirmations SET status='CONSUMED' WHERE id=$1 AND user_id=$2 AND broker_connection_id=$3 AND status='PENDING'",
            [c.subjectId, c.userId, c.connectionId],
          );
          return {
            confirmationId: c.subjectId,
            status: 'CONSUMED',
            tradeId: m.tradeId,
            tradeStatus: 'CLOSED',
          };
        }),
      );
    }
    case 'retire':
      await directory.retire();
      return true;
    default:
      throw new Error('FIXTURE_UNKNOWN_COMMAND');
  }
}
let chain = Promise.resolve();
process.on('message', (m: any) => {
  chain = chain.then(async () => {
    try {
      const value = await command(m);
      process.send?.({ id: m.id, ok: true, value });
    } catch (e) {
      process.send?.({
        id: m.id,
        ok: false,
        error: e instanceof Error ? e.message : 'FIXTURE_ERROR',
      });
    }
  });
});
process.on('disconnect', () => {
  void pg.end().finally(() => process.exit(0));
});
