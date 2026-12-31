import { Injectable, Optional, ServiceUnavailableException, Inject } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { LivePaperMarketDataService } from './live-paper-market-data.service';
import type { BrokerPrice, OHLCV } from '../interfaces/broker-adapter.interface';
import { BrokerService } from '../broker.service';
import type { BrokerConnection } from '../entities/broker-connection.entity';
import {
  AccountRuntimeWorkerDirectory,
  RuntimeAccountRoute,
} from '../../execution/runtime-handover/account-runtime-worker-directory';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../../execution/runtime-handover/order-runtime-operation.service';
import {
  BrokerReadRequest,
  normalizeReadRequest,
  normalizeReadResult,
} from './managed-broker-read-contract';

const unavailable = () =>
  new ServiceUnavailableException('Broker account owner read unavailable; refresh and retry.');
const matches = (a: RuntimeAccountRoute | null, b: RuntimeAccountRoute) =>
  a?.instanceId === b.instanceId && a.sourceSha === b.sourceSha && a.generation === b.generation;
interface ReadRow {
  id: string;
  connection_id: string;
  user_id: string;
  generation: string;
  credential_generation: number;
  request: unknown;
  sender_instance: string;
  sender_source: string;
}

/** Bounded private DB transport for existing authenticated broker reads.
 * It never transports a BrokerConnection entity, tokens or arbitrary methods.
 * Receiver only executes under the exact current owner work claim. */
@Injectable()
export class ManagedBrokerReadRelay {
  private nextPurgeAt = 0;
  constructor(
    private readonly db: DataSource,
    private readonly module: ModuleRef,
    @Optional() private readonly directory?: AccountRuntimeWorkerDirectory,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly operations?: OrderRuntimeOperationService,
  ) {}
  get enabled() {
    return Boolean(this.directory && this.operations);
  }
  async scannerView(
    connection: BrokerConnection,
    instrument: string,
    timeframe: string,
    limit: number,
  ): Promise<{ quote: BrokerPrice; candles: OHLCV[] }> {
    const route = await this.directory?.route(connection.userId, connection.id);
    if (!route || !this.operations || !this.directory) throw unavailable();
    const q: BrokerReadRequest = { kind: 'SCANNER_MARKET_VIEW', instrument, timeframe, limit };
    if (!normalizeReadRequest(q)) throw unavailable();
    if (route.instanceId !== this.directory.identity.instanceId)
      return (await this.request(connection, route, q)) as { quote: BrokerPrice; candles: OHLCV[] };
    return this.operations.withRoutedAccountWork(connection.id, route.generation, async () => {
      const output = this.readScannerMarketView(connection, q);
      await this.sameCredential(connection);
      return output;
    });
  }
  private readScannerMarketView(
    c: BrokerConnection,
    q: Extract<BrokerReadRequest, { kind: 'SCANNER_MARKET_VIEW' }>,
  ) {
    const market = this.module.get(LivePaperMarketDataService, { strict: false });
    if (c.brokerId !== 'paper-broker' || c.accountType !== 'DEMO' || !market.isLiveConnection(c.id))
      throw unavailable();
    const mark = market.getPositionMarkQuote(q.instrument, 60000, 20 * 60000, c.id);
    const decimals = Math.max(
      mark.bid.split('.')[1]?.length ?? 0,
      mark.ask.split('.')[1]?.length ?? 0,
    );
    return {
      quote: {
        instrument: q.instrument,
        bid: mark.bid,
        ask: mark.ask,
        spread: (Number(mark.ask) - Number(mark.bid)).toFixed(decimals),
        timestamp: mark.timestamp,
      },
      candles: market.getReadOnlyOHLCV(q.instrument, q.timeframe, q.limit, c.id),
    };
  }
  private async sameCredential(connection: BrokerConnection): Promise<void> {
    const latest = await this.module
      .get(BrokerService, { strict: false })
      .findConnectionById(connection.id, connection.userId);
    if (
      latest.credentialGeneration !== connection.credentialGeneration ||
      latest.status !== connection.status ||
      latest.accountId !== connection.accountId ||
      latest.providerBrokerIdentity !== connection.providerBrokerIdentity ||
      latest.accountType !== connection.accountType ||
      latest.accountCurrency !== connection.accountCurrency ||
      latest.logicalAccountKey !== connection.logicalAccountKey ||
      latest.brokerId !== connection.brokerId
    )
      throw unavailable();
  }
  async request(
    connection: BrokerConnection,
    route: RuntimeAccountRoute,
    query: BrokerReadRequest,
  ): Promise<unknown> {
    const local = this.directory?.identity;
    const request = normalizeReadRequest(query);
    if (
      !local ||
      !this.operations ||
      !request ||
      route.instanceId === local.instanceId ||
      !Number.isSafeInteger(connection.credentialGeneration) ||
      !matches(await this.directory!.route(connection.userId, connection.id), route)
    )
      throw unavailable();
    const id = randomUUID();
    try {
      const admitted = await this.db.query(
        `WITH ins AS (
        INSERT INTO trading.account_runtime_broker_reads(id,connection_id,user_id,generation,credential_generation,sender_instance,sender_source,owner_instance,owner_source,request)
        SELECT $1,b.id,b.user_id,$4,$5,$6,$7,$8,$9,$10::jsonb
        FROM broker.broker_connections b JOIN trading.route_account_runtime_owner($3,$2) r ON r.owner_instance=$8 AND r.owner_source_sha=$9 AND r.generation=$4
        JOIN trading.account_runtime_workers s ON s.instance_id=$6 AND s.source_sha=$7 AND s.state='READ_READY'
        WHERE b.id=$2 AND b.user_id=$3 AND b.deleted_at IS NULL AND b.credential_generation=$5
        AND s.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()
        AND (SELECT count(*) FROM trading.account_runtime_broker_reads WHERE sender_instance=$6 AND expires_at>clock_timestamp())<128
        RETURNING id) SELECT id FROM ins`,
        [
          id,
          connection.id,
          connection.userId,
          route.generation,
          connection.credentialGeneration,
          local.instanceId,
          local.sourceSha,
          route.instanceId,
          route.sourceSha,
          JSON.stringify(request),
        ],
      );
      if (admitted?.length !== 1 || admitted[0].id !== id) throw unavailable();
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const rows = await this.db.query(
          `SELECT state,result FROM trading.account_runtime_broker_reads WHERE id=$1 AND sender_instance=$2 AND sender_source=$3 AND connection_id=$4 AND user_id=$5 AND generation=$6 AND credential_generation=$7 AND owner_instance=$8 AND owner_source=$9 AND expires_at>clock_timestamp()`,
          [
            id,
            local.instanceId,
            local.sourceSha,
            connection.id,
            connection.userId,
            route.generation,
            connection.credentialGeneration,
            route.instanceId,
            route.sourceSha,
          ],
        );
        if (rows?.length !== 1 || rows[0].state === 'FAILED') throw unavailable();
        if (rows[0].state === 'DONE') {
          if (!matches(await this.directory!.route(connection.userId, connection.id), route))
            throw unavailable();
          await this.sameCredential(connection);
          return normalizeReadResult(request.kind, rows[0].result);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      throw unavailable();
    } catch {
      throw unavailable();
    } finally {
      // Transient read results are not retained as a duplicate trading ledger.
      await this.db
        .query(
          'DELETE FROM trading.account_runtime_broker_reads WHERE id=$1 AND sender_instance=$2 AND sender_source=$3',
          [id, local.instanceId, local.sourceSha],
        )
        .catch(() => undefined);
    }
  }
  getManagedCycle() {
    return { intervalMs: 200, run: () => this.run() };
  }
  async run(): Promise<void> {
    const local = this.directory?.identity;
    if (!local || !this.operations) return;
    if (Date.now() >= this.nextPurgeAt) {
      this.nextPurgeAt = Date.now() + 60000;
      await this.db.query(
        `DELETE FROM trading.account_runtime_broker_reads WHERE id IN (SELECT id FROM trading.account_runtime_broker_reads WHERE expires_at<clock_timestamp() ORDER BY expires_at LIMIT 512)`,
        [],
      );
    }
    const rows: ReadRow[] = await this.db.query(
      `WITH claim AS (
      UPDATE trading.account_runtime_broker_reads SET state='CLAIMED' WHERE id IN (
        SELECT q.id FROM trading.account_runtime_broker_reads q
        JOIN LATERAL trading.route_account_runtime_owner(q.user_id,q.connection_id) r ON r.owner_instance=q.owner_instance AND r.owner_source_sha=q.owner_source AND r.generation=q.generation
        JOIN trading.account_runtime_workers s ON s.instance_id=q.sender_instance AND s.source_sha=q.sender_source AND s.state='READ_READY'
        WHERE q.owner_instance=$1 AND q.owner_source=$2 AND q.state='PENDING' AND q.expires_at>clock_timestamp()
          AND s.heartbeat_at BETWEEN clock_timestamp()-interval '30 seconds' AND clock_timestamp()
        ORDER BY q.created_at LIMIT 4 FOR UPDATE OF q SKIP LOCKED
      ) RETURNING *) SELECT id,connection_id,user_id,generation::text,credential_generation,request,sender_instance,sender_source FROM claim`,
      [local.instanceId, local.sourceSha],
    );
    await Promise.all(rows.map((row) => this.accept(row, local)));
  }
  private async accept(
    row: ReadRow,
    local: { instanceId: string; sourceSha: string },
  ): Promise<void> {
    let state = 'FAILED',
      result: unknown = null;
    try {
      const query = normalizeReadRequest(row.request);
      const generation = Number(row.generation);
      const route = { ...local, generation };
      if (
        !query ||
        !Number.isSafeInteger(generation) ||
        generation < 1 ||
        !matches(await this.directory!.route(row.user_id, row.connection_id), route)
      )
        throw unavailable();
      const broker = this.module.get(BrokerService, { strict: false });
      result = await this.operations!.withRoutedAccountWork(
        row.connection_id,
        generation,
        async () => {
          const c = await broker.findConnectionById(row.connection_id, row.user_id);
          if (c.credentialGeneration !== row.credential_generation) throw unavailable();
          const output = await this.execute(broker, c, query);
          await this.sameCredential(c);
          return normalizeReadResult(query.kind, output);
        },
      );
      if (!matches(await this.directory!.route(row.user_id, row.connection_id), route))
        throw unavailable();
      if (Buffer.byteLength(JSON.stringify(result)) > 524288) throw unavailable();
      state = 'DONE';
    } catch {
      result = null;
    }
    await this.db.query(
      `UPDATE trading.account_runtime_broker_reads SET state=$4,result=$5::jsonb WHERE id=$1 AND owner_instance=$2 AND owner_source=$3 AND state='CLAIMED' AND expires_at>clock_timestamp()`,
      [row.id, local.instanceId, local.sourceSha, state, JSON.stringify(result)],
    );
  }
  private async execute(
    b: BrokerService,
    c: BrokerConnection,
    q: BrokerReadRequest,
  ): Promise<unknown> {
    const u = c.userId,
      id = c.id;
    switch (q.kind) {
      case 'SCANNER_MARKET_VIEW':
        return this.readScannerMarketView(c, q);
      case 'POSITIONS':
        return (await b.getOpenPositionsForConnection(id, u)).positions;
      case 'DISPLAY':
        return (await b.getDisplayPositionsForConnection(id, u)).positions;
      case 'CLOSED':
        return (await b.getClosedTradesForConnection(id, u, new Date(q.from), new Date(q.to)))
          .trades;
      case 'INSTRUMENTS':
        return b.getSupportedInstrumentsForConnection(u, id);
      case 'SPEC':
        return b.getInstrumentSpecForConnection(u, id, q.instrument);
      case 'PRICE':
        return b.getCurrentPriceForConnection(u, id, q.instrument, q.options);
      case 'OHLCV':
        return b.getOhlcvForConnection(
          u,
          id,
          q.instrument,
          q.timeframe,
          q.limit,
          q.before ? new Date(q.before) : undefined,
        );
      case 'MARGIN':
        return b.getRequiredMargin(id, q);
      case 'LIVE_POLICY_SNAPSHOT': {
        const { positionCount, pendingOrderCount } = await b.readLivePolicyNativeExposure(
          id,
          u,
          true,
        );
        return { positionCount, pendingOrderCount };
      }
    }
  }
}
