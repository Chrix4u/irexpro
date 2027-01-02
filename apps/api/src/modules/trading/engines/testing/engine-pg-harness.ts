/**
 * Real-PostgreSQL engine test harness (architect re-review: "Use actual
 * migrated PostgreSQL and broker simulation to exercise the complete driver,
 * monetary valuation, recovery and close claim paths; do not merely add
 * tests that mock the defect").
 *
 * Schema: the trading.* tables are generated from the REAL TypeORM entity
 * metadata (Trade, TradingSession, every engine entity) — so a query that
 * references a column the real schema does not have (e.g. entry_price)
 * FAILS here exactly as it would in production. The market_data schema and
 * the engine CHECK-constraint migrations run through their REAL migration
 * classes.
 *
 * Broker simulation: a scripted BrokerService (quotes, proven instrument
 * specifications, accepted account state) and FX conversion seam. Close
 * simulation: the coordinator's closeTrade is backed by the REAL trade row —
 * it transitions the durable status and returns the persisted trade.
 */
import { DataSource, QueryRunner } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { Trade } from '../../../execution/entities/trade.entity';
import { TradingSession } from '../../../execution/entities/trading-session.entity';
import { BrokerService } from '../../../broker/broker.service';
import type {
  BrokerInstrument,
  BrokerPrice,
} from '../../../broker/interfaces/broker-adapter.interface';
import { BrokerFxConversionService } from '../../../market-data/services/broker-fx-conversion.service';
import { CreateProviderQuoteCandles1755100000000 } from '../../../../database/migrations/1755100000000-CreateProviderQuoteCandles';
import { MakeProviderQuoteSpreadColumnsNullable1793140900000 } from '../../../../database/migrations/1793140900000-MakeProviderQuoteSpreadColumnsNullable';
import { AddLiveQuoteSpreadEvidence1793712000000 } from '../../../../database/migrations/1793712000000-AddLiveQuoteSpreadEvidence';
import { AddLastPositiveBrokerMinuteQuote1794528000000 } from '../../../../database/migrations/1794528000000-AddLastPositiveBrokerMinuteQuote';
import { AddProviderQuoteHistoricalFinalization1798700000000 } from '../../../../database/migrations/1798700000000-AddProviderQuoteHistoricalFinalization';
import { AddSmartRecoveryAccountScope1799000007000 } from '../../../../database/migrations/1799000007000-AddSmartRecoveryAccountScope';
import { CreateEngineShadowCounterfactuals1799000008000 } from '../../../../database/migrations/1799000008000-CreateEngineShadowCounterfactuals';
import { EngineRuntimeConfigEntity } from '../entities/engine-runtime-config.entity';
import { EngineSlotReservationEntity } from '../entities/engine-slot-reservation.entity';
import { ExitArbitrationDecisionEntity } from '../entities/exit-arbitration-decision.entity';
import { EngineCloseIntentEntity } from '../entities/engine-close-intent.entity';
import { SmartRecoveryStateEntity } from '../recovery/smart-recovery-state.entity';
import { RseDecisionEvidenceEntity } from '../rse/rse-evidence.entity';
import { EseDecisionEvidenceEntity } from '../ese/ese-evidence.entity';
import { EngineShadowCounterfactualEntity } from '../shadow/engine-shadow-counterfactual.entity';
import { ApgMicroShadowEvidenceEntity } from '../../apg/micro/apg-micro-evidence.entity';

export const ENGINE_PG_DATABASES = ['irexpro_risk_concurrency', 'irexpro_engine_driver'] as const;

export function assertDisposableEngineDatabase(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('engine PostgreSQL integration requires NODE_ENV=test');
  }
  if (!(ENGINE_PG_DATABASES as readonly string[]).includes(process.env.DB_NAME ?? '')) {
    throw new Error(
      `engine PostgreSQL integration requires a disposable database (${ENGINE_PG_DATABASES.join(' | ')}), got '${process.env.DB_NAME ?? ''}'`,
    );
  }
}

export interface SimulatedCloseOutcome {
  /**
   * 'CLOSED' — the simulated broker fills the close immediately;
   * 'RECONCILIATION_PENDING' — the close is ambiguous (partial / uncertain);
   * 'NULL' — the execution seam returns nothing;
   * 'THROW' — the execution seam throws.
   */
  mode: 'CLOSED' | 'RECONCILIATION_PENDING' | 'NULL' | 'THROW';
  /** Artificial latency so overlapping claimers genuinely interleave. */
  latencyMs?: number;
}

export class SimulatedBroker {
  readonly quotes = new Map<string, BrokerPrice>();
  readonly specs = new Map<string, BrokerInstrument>();
  readonly conversions = new Map<string, string>();
  accountState: { balance: string; equity: string; freeMargin: string; currency: string } | null = {
    balance: '10000.00',
    equity: '10000.00',
    freeMargin: '9000.00',
    currency: 'USD',
  };
  quoteCalls = 0;
  closeOutcome: SimulatedCloseOutcome = { mode: 'CLOSED' };
  readonly closeCalls: Array<{ tradeId: string; reason: string; trigger: unknown }> = [];

  constructor(private readonly db: DataSource) {}

  setQuote(instrument: string, bid: string, ask: string, timestamp = new Date()): void {
    this.quotes.set(instrument, {
      instrument,
      bid,
      ask,
      spread: String(Number(ask) - Number(bid)),
      timestamp,
    });
  }

  /** Standard FX geometry: 100,000 units per lot, 50-lot maximum. */
  setFxSpec(symbol: string): void {
    this.specs.set(symbol, {
      symbol,
      description: `${symbol} simulated`,
      digits: symbol.endsWith('JPY') ? 3 : 5,
      minLot: '0.01',
      maxLot: '50',
      lotStep: '0.01',
      contractSize: '100000',
    });
  }

  asBrokerService(): BrokerService {
    // arrow functions capture `this`
    return {
      getCurrentPriceForConnection: async (
        _userId: string,
        _connectionId: string,
        instrument: string,
      ) => {
        this.quoteCalls += 1;
        return this.quotes.get(instrument) ?? null;
      },
      getInstrumentSpecForConnection: async (
        _userId: string,
        _connectionId: string,
        instrument: string,
      ) => this.specs.get(instrument) ?? null,
      getBrokerAccountState: async (_connectionId: string) => this.accountState,
    } as unknown as BrokerService;
  }

  asFxConversion(): BrokerFxConversionService {
    // arrow functions capture `this`
    return {
      resolveCachedBid: async (
        _connectionId: string,
        accountCurrency: string,
        quoteCurrency: string,
        evaluatedAt = new Date(),
      ) => {
        if (accountCurrency === quoteCurrency) {
          return {
            rate: '1',
            path: [],
            source: 'BROKER_NATIVE_CACHE_DIRECT',
            observedAt: evaluatedAt,
          };
        }
        const rate = this.conversions.get(`${accountCurrency}/${quoteCurrency}`);
        if (!rate) return null;
        return {
          rate,
          path: [`${accountCurrency}${quoteCurrency}`],
          source: 'BROKER_NATIVE_CACHE_DIRECT',
          observedAt: evaluatedAt,
        };
      },
    } as unknown as BrokerFxConversionService;
  }

  /**
   * Broker-simulated closeTrade over the REAL trade row: transitions the
   * durable status exactly like the execution service's broker-confirmed
   * outcomes and returns the persisted trade.
   */
  asExecutionService() {
    // arrow functions capture `this`
    const repo = this.db.getRepository(Trade);
    return {
      findTradeById: async (tradeId: string) => repo.findOne({ where: { id: tradeId } }),
      closeTrade: async (tradeId: string, userId: string, reason: string, trigger: unknown) => {
        this.closeCalls.push({ tradeId, reason, trigger });
        if (this.closeOutcome.latencyMs) {
          await new Promise((resolve) => setTimeout(resolve, this.closeOutcome.latencyMs));
        }
        const trade = await repo.findOne({ where: { id: tradeId } });
        if (!trade || trade.userId !== userId) throw new Error('Forbidden: trade not found');
        if (trade.status !== 'OPEN') throw new Error('Forbidden: trade is not OPEN');
        switch (this.closeOutcome.mode) {
          case 'NULL':
            return null;
          case 'THROW':
            throw new Error('simulated provider outage');
          case 'RECONCILIATION_PENDING':
            await repo.update(
              { id: tradeId },
              { status: 'RECONCILIATION_PENDING' as never, closeReason: reason as never },
            );
            return repo.findOne({ where: { id: tradeId } });
          case 'CLOSED':
          default: {
            const quote = this.quotes.get(trade.instrument);
            const exit = quote
              ? trade.direction === 'BUY'
                ? quote.bid
                : quote.ask
              : (trade.fillPrice ?? '0');
            await repo.update({ id: tradeId }, {
              status: 'CLOSED' as never,
              closeReason: reason as never,
              exitPrice: exit,
              closedAt: new Date(),
            } as never);
            return repo.findOne({ where: { id: tradeId } });
          }
        }
      },
    };
  }
}

export interface EnginePgHarness {
  db: DataSource;
  broker: SimulatedBroker;
  userId: string;
  connectionId: string;
  sessionId: string;
  logicalAccountKey: string;
  /** Insert a real trading.trades row with the REAL columns (fill_price, lot_size, ...). */
  insertTrade: (overrides?: Partial<Trade> & { id?: string }) => Promise<Trade>;
  insertCandle: (input: {
    instrument: string;
    bucketTime: Date;
    open: string;
    high: string;
    low: string;
    close: string;
    finalized: boolean;
    spreadClose?: string | null;
    bidClose?: string | null;
    askClose?: string | null;
    lastSampleAt?: Date;
  }) => Promise<void>;
  seedEngineConfig: (
    engine: 'STANDARD_AI' | 'RAPID_SCALPING' | 'EXTENDED_SCALPING',
    enabled: boolean,
    config?: Record<string, unknown>,
  ) => Promise<void>;
  destroy: () => Promise<void>;
}

export async function createEnginePgHarness(): Promise<EnginePgHarness> {
  assertDisposableEngineDatabase();
  const config = {
    type: 'postgres' as const,
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 5432),
    username: process.env.DB_USER ?? 'postgres',
    password: process.env.DB_PASSWORD ?? '',
    database: process.env.DB_NAME ?? 'irexpro_engine_driver',
    entities: [
      Trade,
      TradingSession,
      EngineRuntimeConfigEntity,
      EngineSlotReservationEntity,
      ExitArbitrationDecisionEntity,
      EngineCloseIntentEntity,
      SmartRecoveryStateEntity,
      RseDecisionEvidenceEntity,
      EseDecisionEvidenceEntity,
      EngineShadowCounterfactualEntity,
      ApgMicroShadowEvidenceEntity,
    ],
  };
  // Reset the disposable database, then let the REAL entity metadata build
  // the trading schema (the schema contract under test).
  const admin = new DataSource({ ...config, logging: false });
  await admin.initialize();
  await admin.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
  await admin.query(`DROP SCHEMA IF EXISTS broker CASCADE`);
  await admin.query(`DROP SCHEMA IF EXISTS market_data CASCADE`);
  await admin.query(`CREATE SCHEMA trading`);
  await admin.query(`CREATE SCHEMA broker`);
  // The counterfactual table is created by its REAL migration (CHECK
  // constraints included) BEFORE synchronize, which then only reconciles
  // column metadata against the entity.
  const adminQr = {
    query: (sql: string, params?: unknown[]) => admin.query(sql, params),
  } as unknown as QueryRunner;
  await new CreateEngineShadowCounterfactuals1799000008000().up(adminQr);
  await admin.destroy();

  const db = new DataSource({
    ...config,
    // The REAL entity metadata IS the schema contract under test.
    synchronize: true,
    logging: false,
  });
  await db.initialize();

  // broker schema — the columns the engine runtime reads from durable
  // connection truth (account type, status, logical account key, currency).
  await db.query(`CREATE SCHEMA IF NOT EXISTS broker`);
  await db.query(`CREATE TABLE broker.broker_connections (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO','LIVE')),
    status varchar(24) NOT NULL,
    logical_account_key varchar(255),
    broker_id varchar(40),
    account_currency varchar(3),
    authorization_status varchar(30),
    live_trading_enabled boolean NOT NULL DEFAULT false
  )`);

  // market_data schema via the REAL migrations (finalization provenance).
  const qr = {
    query: (sql: string, params?: unknown[]) => db.query(sql, params),
  } as unknown as QueryRunner;
  await new CreateProviderQuoteCandles1755100000000().up(qr);
  await new MakeProviderQuoteSpreadColumnsNullable1793140900000().up(qr);
  await new AddLiveQuoteSpreadEvidence1793712000000().up(qr);
  await new AddLastPositiveBrokerMinuteQuote1794528000000().up(qr);
  await new AddProviderQuoteHistoricalFinalization1798700000000().up(qr);
  // Engine CHECK-constraint migration over the entity-generated recovery table.
  await new AddSmartRecoveryAccountScope1799000007000().up(qr);

  const userId = randomUUID();
  const connectionId = randomUUID();
  const sessionId = randomUUID();
  const logicalAccountKey = `broker::demo::acct-${randomUUID()}`;
  await db.query(
    `INSERT INTO broker.broker_connections (id, user_id, account_type, status, logical_account_key, broker_id, account_currency, authorization_status, live_trading_enabled)
     VALUES ($1, $2, 'DEMO', 'CONNECTED', $3, 'cTrader', 'USD', 'ACTIVE', false)`,
    [connectionId, userId, logicalAccountKey],
  );
  await db.getRepository(TradingSession).save(
    db.getRepository(TradingSession).create({
      id: sessionId,
      userId,
      brokerConnectionId: connectionId,
      logicalAccountKey,
      executionMode: 'FULL_AUTO',
      status: 'ACTIVE',
      startedAt: new Date(),
    } as never),
  );

  const broker = new SimulatedBroker(db);
  const tradeRepo = db.getRepository(Trade);

  return {
    db,
    broker,
    userId,
    connectionId,
    sessionId,
    logicalAccountKey,
    insertTrade: async (overrides = {}) => {
      const id = overrides.id ?? randomUUID();
      const trade = tradeRepo.create({
        id,
        userId,
        brokerConnectionId: connectionId,
        signalId: null,
        idempotencyKey: `k-${id}`,
        tradingSessionId: sessionId,
        logicalAccountKey,
        accountCurrency: 'USD',
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '0.01',
        requestedEntryPrice: '1.08000',
        fillPrice: '1.08000',
        stopLoss: '1.07500',
        takeProfit: '1.09000',
        status: 'OPEN',
        openedAt: new Date(Date.now() - 10_000),
        engineCode: 'RAPID_SCALPING',
        commission: '-0.04',
        swap: '0',
        ...overrides,
      } as unknown as Trade);
      return tradeRepo.save<Trade>(trade);
    },
    insertCandle: async (input) => {
      await db.query(
        `INSERT INTO market_data.provider_quote_candles (
           connection_id, instrument, timeframe, bucket_time, open, high, low, close,
           bid_close, ask_close, spread_close, sample_count, positive_quote_sample_count,
           source, first_sample_at, last_sample_at, last_quote_sample_at, historical_finalized_at)
         VALUES ($1,$2,'M1',$3,$4,$5,$6,$7,$8,$9,$10,60,60,'ctrader-broker-native',$11,$11,$11,$12)
         ON CONFLICT (connection_id, instrument, timeframe, bucket_time) DO UPDATE
           SET historical_finalized_at = EXCLUDED.historical_finalized_at,
               open = EXCLUDED.open, high = EXCLUDED.high, low = EXCLUDED.low, close = EXCLUDED.close`,
        [
          connectionId,
          input.instrument,
          input.bucketTime,
          input.open,
          input.high,
          input.low,
          input.close,
          input.bidClose ?? input.close,
          input.askClose ?? input.close,
          input.spreadClose ?? '0.00010',
          input.lastSampleAt ?? new Date(input.bucketTime.getTime() + 59_000),
          input.finalized ? new Date(input.bucketTime.getTime() + 61_000) : null,
        ],
      );
    },
    seedEngineConfig: async (engine, enabled, config = {}) => {
      await db.getRepository(EngineRuntimeConfigEntity).save(
        db.getRepository(EngineRuntimeConfigEntity).create({
          id: randomUUID(),
          userId,
          accountType: 'DEMO',
          engine,
          enabled,
          config,
          revision: 0,
          updatedAt: new Date(),
        } as never),
      );
    },
    destroy: async () => {
      await db.query(`DROP SCHEMA IF EXISTS trading CASCADE`);
      await db.query(`DROP SCHEMA IF EXISTS broker CASCADE`);
      await db.query(`DROP SCHEMA IF EXISTS market_data CASCADE`);
      await db.destroy();
    },
  };
}
