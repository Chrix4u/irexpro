import { Module, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { BullModule } from '@nestjs/bullmq';
import { BrokerService } from './broker.service';
import { ExecutionAwareBrokerService } from './execution-aware-broker.service';
import { BrokerController } from './broker.controller';
import { BrokerOAuthController } from './broker-oauth.controller';
import { BrokerOAuthCallbackController } from './broker-oauth-callback.controller';
import { PortfolioController } from './portfolio.controller';
import {
  DirectMt5ConnectorController,
  DirectMt5PairingController,
} from './direct-mt5/direct-mt5-connector.controller';
import { BrokerRegistryController } from './broker-registry.controller';
import { BrokerConnection } from './entities/broker-connection.entity';
import { BrokerAccount } from './entities/broker-account.entity';
import { BrokerAccountSnapshot } from './entities/broker-account-snapshot.entity';
import { PaperBrokerState } from './entities/paper-broker-state.entity';
import { BrokerOAuthFlow } from './entities/broker-oauth-flow.entity';
import { BrokerLinkOutbox } from './entities/broker-link-outbox.entity';
import { BrokerAdapterRegistry } from './adapters/broker-adapter.registry';
import { MetaTraderAdapter } from './adapters/metatrader.adapter';
import { PaperBrokerAdapter } from './adapters/paper-broker.adapter';
import { OandaAdapter } from './adapters/oanda/oanda.adapter';
import { CTraderAdapter } from './adapters/ctrader/ctrader.adapter';
import { DirectMt5Adapter } from './adapters/direct-mt5/direct-mt5.adapter';
import { CTraderClientService } from './adapters/ctrader/ctrader-client.service';
import { CredentialEncryptionService } from './services/credential-encryption.service';
import { MetaApiClientService } from './services/metaapi-client.service';
import { ManagedBrokerReadRelay } from './services/managed-broker-read-relay';
import { PortfolioReadService } from './services/portfolio-read.service';
import { BrokerDemoValidationService } from './services/broker-demo-validation.service';
import { BrokerOAuthTokenLifecycleService } from './services/broker-oauth-token-lifecycle.service';
import { BrokerOAuthService } from './services/broker-oauth.service';
import { BrokerLinkOutboxService } from './services/broker-link-outbox.service';
import { BrokerProviderRegistryService } from './registry/broker-provider-registry.service';
import {
  BrokerHealthCheckJob,
  BrokerHealthCheckCycle,
  BROKER_HEALTH_QUEUE,
} from './jobs/broker-health-check.job';
import { BrokerHealthCheckProducer } from './jobs/broker-health-check.producer';
import { AuditModule } from '../audit/audit.module';
import { ExecutionAuthorityModule } from '../execution-authority/execution-authority.module';
import { BrokerAccountSnapshotService } from './services/broker-account-snapshot.service';
import { PaperBrokerStateService } from './services/paper-broker-state.service';
import { LivePaperMarketDataService } from './services/live-paper-market-data.service';
import { TwelveDataFastMarkStreamService } from './services/twelve-data-fast-mark-stream.service';
import { DerivPublicFxStreamService } from './services/deriv-public-fx-stream.service';
import { DirectMt5PairingService } from './direct-mt5/direct-mt5-pairing.service';
import { DirectMt5CommandService } from './direct-mt5/direct-mt5-command.service';
import { HostedMt5Service } from './direct-mt5/hosted-mt5.service';
import { HostedMt5WorkerPresenceService } from './direct-mt5/hosted-mt5-worker-presence.service';
import { HostedMt5Controller, HostedMt5WorkerController } from './direct-mt5/hosted-mt5.controller';

/**
 * BrokerModule — Pluggable broker integration layer with health monitoring.
 *
 * Architecture summary:
 * - BrokerAdapterRegistry: pluggable adapter pattern (add new broker = new adapter)
 * - MetaApiClientService: MetaAPI SDK lifecycle and RPC connection pool
 * - CredentialEncryptionService: AES-256-GCM credential encryption
 * - PortfolioReadService: frontend-safe, currency-aware persisted account snapshots
 * - BrokerHealthCheckJob: BullMQ job processor (runs every 60s)
 * - BrokerHealthCheckProducer: schedules the repeatable health check on startup
 *
 * Adding a new broker adapter:
 *   1. Implement IBrokerAdapter
 *   2. Add the metadata/root adapter to the providers list
 *   3. Register it in onModuleInit WITH a connection-isolation factory
 *      (registry.register(adapter, factory)) — the root instance stays
 *      metadata-only; persisted BrokerConnections receive fresh mutable
 *      adapter contexts per connection id (#291 / correction round 3)
 *
 * See: docs/architecture/09-broker-integration-architecture.md
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      BrokerConnection,
      BrokerAccount,
      BrokerAccountSnapshot,
      PaperBrokerState,
      BrokerOAuthFlow,
      BrokerLinkOutbox,
    ]),
    BullModule.registerQueue({ name: BROKER_HEALTH_QUEUE }),
    AuditModule,
    // Round 6: PLAIN leaf import — broker authority transitions (revocation,
    // suspension, disconnect, credential INVALID/rotation, provider identity
    // change) bump the TradingAuthorityGeneration and invalidate the user's
    // NEW-exposure authority through the tenant-scoped seams.
    ExecutionAuthorityModule,
  ],
  controllers: [
    BrokerOAuthController,
    // Sprint 56 correction round 2 (architect finding 4) — the UNAUTHENTICATED
    // server-side provider callback for mobile flows (public route; carries
    // no user data, grants nothing without the single-use provider code).
    BrokerOAuthCallbackController,
    BrokerController,
    BrokerRegistryController,
    PortfolioController,
    DirectMt5PairingController,
    DirectMt5ConnectorController,
    HostedMt5Controller,
    HostedMt5WorkerController,
  ],
  providers: [
    { provide: BrokerService, useClass: ExecutionAwareBrokerService },
    // Round 6 (#297/#312): the durable monotonic account-snapshot authority
    // (accept generation-fenced writes, freshness gate for NEW exposure,
    // legacy current-view projection guarded by generation).
    BrokerAccountSnapshotService,
    PaperBrokerStateService,
    LivePaperMarketDataService,
    TwelveDataFastMarkStreamService,
    DerivPublicFxStreamService,
    DirectMt5PairingService,
    DirectMt5CommandService,
    HostedMt5WorkerPresenceService,
    HostedMt5Service,
    PortfolioReadService,
    ManagedBrokerReadRelay,
    // Sprint 56 / Task 48-D — evidence-based write path for
    // BrokerConnection.demoValidated
    // (POST /broker/connections/:connectionId/validate-demo).
    BrokerDemoValidationService,
    // Sprint 56 correction round 1 (audit point 1) — OAuth token freshness
    // for the cTrader family (refresh + ATOMIC pair persistence, fail-closed
    // INVALID on rejection). Consumed by BrokerService connect/health paths.
    BrokerOAuthTokenLifecycleService,
    // Sprint 56 correction round 1 (audit point 6) — the user-facing OAuth
    // connection flow (authorize → external consent → complete → link) with
    // server-side single-use flow correlation. Sprint 56 correction round 2
    // (architect finding 2): the flow store moved from a process-local Map to
    // the shared broker.broker_oauth_flows table (PostgreSQL) — replica-safe
    // and restart-safe, with encrypted token columns and CAS state
    // transitions.
    BrokerOAuthService,
    // Sprint 56 correction round 5 (architect issue #332): durable outbox
    // for post-commit broker-link audit/event side effects — enqueued
    // ATOMICALLY with the connection INSERT by BrokerService.createConnection
    // and delivered with retry/backoff by the broker health-check job's
    // sweep, so an audit/event failure can never make a committed connection
    // look uncommitted (durable idempotent OAuth connection linking).
    BrokerLinkOutboxService,
    CredentialEncryptionService,
    MetaApiClientService,
    // Sprint 56 / Task 48-B — the platform-level cTrader Open API connection
    // manager (JSON-WebSocket, OAuth2, heartbeat, rate limits, reconnect).
    // Owns ALL cTrader provider connections; the adapter stays a mapping layer.
    CTraderClientService,
    BrokerAdapterRegistry,
    BrokerProviderRegistryService,
    MetaTraderAdapter,
    PaperBrokerAdapter,
    OandaAdapter,
    CTraderAdapter,
    DirectMt5Adapter,
    BrokerHealthCheckCycle,
    BrokerHealthCheckJob,
    BrokerHealthCheckProducer,
  ],
  exports: [
    BrokerService,
    ManagedBrokerReadRelay,
    BrokerHealthCheckCycle,
    BrokerLinkOutboxService,
    // Round 6: exported so RiskModule (and the trading session start path)
    // can resolve fresh exact-connection snapshots for NEW-exposure authority.
    BrokerAccountSnapshotService,
    PaperBrokerStateService,
    LivePaperMarketDataService,
    TwelveDataFastMarkStreamService,
    DerivPublicFxStreamService,
    PortfolioReadService,
    BrokerAdapterRegistry,
    BrokerProviderRegistryService,
    PaperBrokerAdapter,
    // CredentialEncryptionService is exported so that ExecutionModule (which
    // imports BrokerModule) can inject it into ExecutionService, where it is
    // used to decrypt broker credentials immediately before placing an order.
    // Without this export, NestJS cannot resolve CredentialEncryptionService in
    // the ExecutionModule context at runtime (staging bootstrap DI failure,
    // Sprint 20). The service remains a single provider owned by BrokerModule —
    // it is NOT re-declared anywhere else.
    CredentialEncryptionService,
    // Exported for account-scoped, read-only MetaTrader market data. Consumers
    // must never expose the provider account reference outside the server.
    MetaApiClientService,
  ],
})
export class BrokerModule implements OnModuleInit {
  constructor(
    private registry: BrokerAdapterRegistry,
    private metaTraderAdapter: MetaTraderAdapter,
    private paperBrokerAdapter: PaperBrokerAdapter,
    private oandaAdapter: OandaAdapter,
    private cTraderAdapter: CTraderAdapter,
    private directMt5Adapter: DirectMt5Adapter,
    private directMt5Commands: DirectMt5CommandService,
    private metaApiClient: MetaApiClientService,
    private configService: ConfigService,
    private cTraderClient: CTraderClientService,
    private livePaperMarketData: LivePaperMarketDataService,
    @Optional() private paperBrokerStateService?: PaperBrokerStateService,
  ) {}

  onModuleInit() {
    // Root adapters are metadata-only (#291 / Sprint 56 correction round 3,
    // architect findings 1 + 2 + 7). Every persisted BrokerConnection gets a
    // fresh mutable adapter context from these factories. Lower-level
    // provider infrastructure (the MetaAPI connection pool, the cTrader
    // environment-connection pool) remains shared underneath by design.
    this.registry.register(this.metaTraderAdapter, () => new MetaTraderAdapter(this.metaApiClient));
    this.registry.register(
      this.directMt5Adapter,
      (_requestedBrokerId, connectionId) =>
        new DirectMt5Adapter(this.directMt5Commands, connectionId),
    );
    this.registry.register(
      this.paperBrokerAdapter,
      (_requestedBrokerId, connectionId) =>
        new PaperBrokerAdapter(
          undefined,
          undefined,
          this.paperBrokerStateService,
          connectionId,
          this.livePaperMarketData,
        ),
    );
    // Sprint 51 PR-7 — OANDA v20 REST native adapter (BETA: implemented +
    // contract-tested; live verification pending — see
    // docs/brokers/oanda-v20-adapter.md).
    this.registry.register(this.oandaAdapter, () => new OandaAdapter(this.configService));
    // Sprint 56 / Task 48-B + correction round 3 — the universal cTrader Open
    // API engine (BETA: implemented + contract-tested; connections fail
    // closed until the operator supplies CTRADER_CLIENT_ID/CTRADER_CLIENT_SECRET
    // — Spotware partner approval — and production-LIVE stays UNVERIFIED).
    // The Pepperstone / IC Markets catalog entries are ALIASES: they share
    // the canonical factory + client infrastructure, NEVER the mutable
    // adapter object. The requested alias broker id is preserved on the
    // isolated adapter so broker-specific identity verification (discovered
    // brokerTitleShort) can fail closed on brand mismatch.
    this.registry.register(
      this.cTraderAdapter,
      (requestedBrokerId: string, connectionId?: string, isolation?: 'HANDOVER_READ_ONLY') =>
        new CTraderAdapter(
          // Credential validation must authenticate on a fresh transport. A
          // cached 2102 authorization from an existing account lease does not
          // prove the newly supplied OAuth token can authorize that account.
          // Persisted connection adapters retain the shared transport pool.
          connectionId && isolation !== 'HANDOVER_READ_ONLY'
            ? this.cTraderClient
            : new CTraderClientService(this.configService),
          requestedBrokerId,
          connectionId,
        ),
    );
    this.registry.registerBrokerAlias('pepperstone-ctrader', this.cTraderAdapter);
    this.registry.registerBrokerAlias('icmarkets-ctrader', this.cTraderAdapter);
  }
}
