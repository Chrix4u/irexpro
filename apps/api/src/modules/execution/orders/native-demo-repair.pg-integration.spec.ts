import { createHash, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { DataSource } from 'typeorm';
import { Order } from './order.entity';
import { OrderService } from './order.service';
import { CreateNormalizedOrderDomain1753600000000 } from '../../../database/migrations/1753600000000-CreateNormalizedOrderDomain';
import { AddOrderProviderNativeIdentifiers1795220000000 } from '../../../database/migrations/1795220000000-AddOrderProviderNativeIdentifiers';
import { CreateOrderFillEvidenceLedger1795564800000 } from '../../../database/migrations/1795564800000-CreateOrderFillEvidenceLedger';
import { HardenOrderFillEvidenceLedger1795628400000 } from '../../../database/migrations/1795628400000-HardenOrderFillEvidenceLedger';
import { AddMaintenanceAdmissionBarrier1796241600000 } from '../../../database/migrations/1796241600000-AddMaintenanceAdmissionBarrier';

// This fixture has a dedicated empty CI database. No real broker connections,
// historical receipts, account identifiers, credentials or production records.
const fixtureName = 'irexpro_native_repair_fixture';
const enabled = process.env.DB_NAME === fixtureName && process.env.NODE_ENV === 'test';
const suite = enabled ? describe : describe.skip;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const load = createRequire(resolve(process.cwd(), 'package.json'));
const { executeRepair } = load(
  resolve(process.cwd(), '../../scripts/deployment/native-demo-repair-transaction.cjs'),
) as {
  executeRepair(
    ds: DataSource,
    entity: typeof Order,
    service: typeof OrderService,
    plan: unknown,
    approval: unknown,
  ): Promise<{ booked: number; exceptions: number }>;
};

suite('Native DEMO repair transaction — disposable synthetic PostgreSQL', () => {
  let ds: DataSource;
  const owner = randomUUID(),
    connection = randomUUID(),
    token = randomUUID();
  const account = {
    id: connection,
    user_id: owner,
    broker_id: 'ctrader',
    account_id: '1234',
    account_currency: 'USD',
    account_type: 'DEMO',
    provider_broker_identity: null,
    credential_generation: 3,
    credential_status: 'VERIFIED',
    authorization_status: 'ACTIVE',
    status: 'CONNECTED',
    deleted_at: null,
    encrypted_credentials: 'fixture-only',
    credential_iv: 'fixture-only',
    credential_tag: 'fixture-only',
    encryption_key_id: 'fixture-only',
  };
  const rows: Array<{
    orderId: string;
    tradeId: string;
    connectionId: string;
    reason: string;
    proof?: {
      matched: boolean;
      quantity: string;
      price: string;
      dealId: string;
      orderId: string;
      positionRef: string;
      nativeMarketClose: {
        accountId: string;
        orderId: string;
        dealId: string;
        positionRef: string;
        orderType: number;
        orderStatus: number;
        closingOrder: boolean;
        dealStatus: number;
        volume: number;
        executedVolume: number;
        closedVolume: number;
        price: string;
        executedAt: number;
      };
    };
    scope?: {
      ownerId: string;
      accountId: string;
      currency: string;
      credentialGeneration: number;
      accountIdentitySha256: string;
      orderVersion: string;
      tradeVersion: string;
    };
  }> = [];
  beforeAll(async () => {
    if (!enabled || !['localhost', '127.0.0.1'].includes(process.env.DB_HOST ?? ''))
      throw Error('disposable local fixture required');
    ds = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER,
      password: process.env.DB_PASSWORD,
      database: fixtureName,
      entities: [Order],
      synchronize: false,
      logging: false,
    });
    await ds.initialize();
    const [db] = await ds.query('SELECT current_database() AS name');
    expect(db.name).toBe(fixtureName);
    await ds.query('CREATE SCHEMA trading');
    await ds.query('CREATE SCHEMA broker');
    await ds.query(`CREATE TABLE broker.broker_connections (
      id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_id text,account_id text,account_currency text,
      account_type text,provider_broker_identity text,credential_generation integer,credential_status text,
      authorization_status text,status text,deleted_at timestamptz,encrypted_credentials text,credential_iv text,
      credential_tag text,encryption_key_id text)`);
    await ds.query(
      'INSERT INTO broker.broker_connections (' +
        Object.keys(account).join(',') +
        ') VALUES (' +
        Object.keys(account)
          .map((_, i) => '$' + (i + 1))
          .join(',') +
        ')',
      Object.values(account),
    );
    await ds.query(`CREATE TABLE trading.trades (
      id uuid PRIMARY KEY,user_id uuid NOT NULL,broker_connection_id uuid NOT NULL,status text,
      account_currency text,instrument text,direction text,lot_size numeric(10,4),exit_price numeric(18,8),realised_pnl numeric(18,8))`);
    await ds.query('CREATE TABLE trading.trading_sessions (status text)');
    await ds.query('CREATE TABLE trading.risk_grants (status text, expires_at timestamptz)');
    await ds.query(
      'CREATE TABLE trading.execution_confirmations (status text, expires_at timestamptz)',
    );
    const qr = ds.createQueryRunner();
    try {
      await qr.connect();
      for (const migration of [
        new CreateNormalizedOrderDomain1753600000000(),
        new AddOrderProviderNativeIdentifiers1795220000000(),
        new CreateOrderFillEvidenceLedger1795564800000(),
        new HardenOrderFillEvidenceLedger1795628400000(),
        new AddMaintenanceAdmissionBarrier1796241600000(),
      ])
        await migration.up(qr);
    } finally {
      await qr.release();
    }
    await ds.query("SELECT trading.acquire_maintenance_admission(1,$1,'synthetic fixture')", [
      token,
    ]);
    for (let n = 0; n < 258; n++) {
      const orderId = randomUUID(),
        tradeId = randomUUID(),
        position = String(400000 + n);
      const [t] = await ds.query(
        `INSERT INTO trading.trades
        (id,user_id,broker_connection_id,status,account_currency,instrument,direction,lot_size,exit_price,realised_pnl,commission,swap,external_position_id)
        VALUES($1,$2,$3,'CLOSED','USD','EURUSD','BUY',0.1,1.1,1,0,0,$4) RETURNING xmin::text AS version`,
        [tradeId, owner, connection, position],
      );
      const [o] = await ds.query(
        `INSERT INTO trading.orders
        (id,user_id,broker_connection_id,trade_id,client_order_id,idempotency_key,order_kind,time_in_force,instrument,direction,requested_quantity,status,submitted_at)
        VALUES($1,$2,$3,$4,$5,$5,'MARKET','IOC','EURUSD','SELL',0.1,'RECONCILIATION_PENDING',NOW())
        RETURNING xmin::text AS version`,
        [orderId, owner, connection, tradeId, orderId],
      );
      const row = { orderId, tradeId, connectionId: connection };
      rows.push(
        n >= 248
          ? { ...row, reason: 'UNPROVEN' }
          : {
              ...row,
              reason: 'EXACT_PROOF_CANDIDATE',
              proof: {
                matched: true,
                quantity: '0.1',
                price: '1.1',
                dealId: String(200000 + n),
                orderId: String(300000 + n),
                positionRef: position,
                nativeMarketClose: {
                  accountId: '1234',
                  orderId: String(300000 + n),
                  dealId: String(200000 + n),
                  positionRef: position,
                  orderType: 1,
                  orderStatus: 2,
                  closingOrder: true,
                  dealStatus: 2,
                  volume: 1000000,
                  executedVolume: 1000000,
                  closedVolume: 1000000,
                  price: '1.1',
                  executedAt: Date.now() - 1000,
                },
              },
              scope: {
                ownerId: owner,
                accountId: '1234',
                currency: 'USD',
                credentialGeneration: 3,
                accountIdentitySha256: hash(Object.values(account)),
                orderVersion: o.version,
                tradeVersion: t.version,
              },
            },
      );
    }
  }, 120000);
  afterAll(async () => {
    if (ds?.isInitialized) await ds.destroy();
  });
  const evidence = () => {
    const at = new Date().toISOString();
    const candidates = rows
      .filter((r) => r.proof)
      .sort((a, b) => a.orderId.localeCompare(b.orderId));
    const plan = {
      schema: 5,
      readOnly: true,
      cohort: rows.length,
      rows,
      accounts: [
        {
          connectionId: connection,
          accountIdentitySha256: hash(Object.values(account)),
          cohort: rows.length,
          verified: true,
          openPositions: 0,
          workingOrders: 0,
          completeWindows: 1,
          incompleteWindows: 0,
          finalSnapshotAt: at,
        },
      ],
      completedAt: at,
      currentIdentityAndVersionsVerifiedAt: at,
      currentIdentityAndVersionsVerifiedCount: candidates.length,
      planSha256: hash(candidates),
    };
    return {
      plan,
      approval: {
        hash: plan.planSha256,
        receiptHash: hash(plan),
        ownerId: owner,
        count: candidates.length,
        revision: '2',
        token,
      },
    };
  };
  const counts = async () => {
    const [c] = await ds.query(`SELECT
      (SELECT count(*)::int FROM trading.orders WHERE status='RECONCILIATION_PENDING') AS pending,
      (SELECT count(*)::int FROM trading.orders WHERE status='FILLED') AS filled,
      (SELECT count(*)::int FROM trading.order_fill_evidence) AS ledger`);
    return c;
  };
  it('refuses wrong maintenance ownership without changing orders', async () => {
    const { plan, approval } = evidence();
    await expect(
      executeRepair(ds, Order, OrderService, plan, { ...approval, token: randomUUID() }),
    ).rejects.toThrow('MAINTENANCE_OWNERSHIP_UNPROVEN');
    expect(await counts()).toEqual({ pending: 258, filled: 0, ledger: 0 });
  });
  it('rolls back earlier actual service writes if a later booking fails', async () => {
    class FailAfterFirst extends OrderService {
      private calls = 0;
      override async applyFill(...args: Parameters<OrderService['applyFill']>) {
        if (++this.calls === 2) throw Error('synthetic injected failure');
        return super.applyFill(...args);
      }
    }
    const { plan, approval } = evidence();
    await expect(executeRepair(ds, Order, FailAfterFirst, plan, approval)).rejects.toThrow(
      'synthetic injected failure',
    );
    expect(await counts()).toEqual({ pending: 258, filled: 0, ledger: 0 });
  }, 120000);
  it('books the exact 248 synthetic fills atomically and leaves ten exceptions unchanged', async () => {
    const { plan, approval } = evidence();
    const pre = await ds.query(
      'SELECT id,realised_pnl,commission,swap,exit_price,status FROM trading.trades ORDER BY id',
    );
    expect(await executeRepair(ds, Order, OrderService, plan, approval)).toEqual({
      booked: 248,
      exceptions: 10,
    });
    expect(await counts()).toEqual({ pending: 10, filled: 248, ledger: 248 });
    expect(
      await ds.query(
        'SELECT id,realised_pnl,commission,swap,exit_price,status FROM trading.trades ORDER BY id',
      ),
    ).toEqual(pre);
    const left = await ds.query(
      "SELECT id FROM trading.orders WHERE status='RECONCILIATION_PENDING' ORDER BY id",
    );
    expect(left.map((r: { id: string }) => r.id)).toEqual(
      rows
        .filter((r) => !r.proof)
        .map((r) => r.orderId)
        .sort(),
    );
    await expect(executeRepair(ds, Order, OrderService, plan, approval)).rejects.toThrow(
      'UNRESOLVED_COHORT_CHANGED',
    );
    expect(await counts()).toEqual({ pending: 10, filled: 248, ledger: 248 });
  }, 120000);
});
