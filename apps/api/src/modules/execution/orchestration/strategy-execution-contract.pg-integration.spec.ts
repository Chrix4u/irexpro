/**
 * STRATEGY EXECUTION CONTRACT — real PostgreSQL integration proof (second
 * independent review of PR #917, 2026-12-02).
 *
 * The single authoritative strategy-to-order execution contract is enforced
 * at the ACTUAL final broker dispatch boundary (inside
 * ExecutionOrchestrator.dispatchOrder, immediately before the market-safety
 * gate and the provider-dispatch commitment). This suite proves it end to
 * end against real PostgreSQL with the real ExecutionService, real
 * FinalDispatchBoundary, real TradeIntentService and the real
 * StrategyExecutionContractService — only the broker adapter is synthetic
 * (a DEMO adapter whose placeOrder is observable).
 *
 *   POSITIVE: a truthful authorized DEMO decision record (complete binding,
 *   fresh, CONNECTED, unchanged credential generation) + a claiming durable
 *   intent → executeTrade dispatches → the adapter placeOrder is CALLED and
 *   the trade FILLS.
 *
 *   NEGATIVE (all zero provider calls, typed rejections):
 *     - FORGED: claim without a persisted decision record;
 *     - SHADOW: a shadow decision record never grants authority;
 *     - STALE: the authorization is older than one M1 decision slot
 *       (restart/retry/queued intent);
 *     - REVOKED: the connection was disconnected (or flipped LIVE) after
 *       the authorization;
 *     - MISMATCHED: the persisted binding direction does not match the
 *       intent;
 *     - ROTATED: the credential generation changed between the authorized
 *       decision and the dispatch.
 *
 *   LEGACY: a non-claiming intent on the same stack dispatches exactly as
 *   before (the gate never touches legacy paths).
 */
import { ModuleRef } from '@nestjs/core';
import { DataSource, Repository } from 'typeorm';
import { ExecutionMode } from '../interfaces/execution-authority';
import { ExecutionService } from '../execution.service';
import { ExecutionOrchestrator } from './execution-orchestrator.service';
import { FinalDispatchBoundary } from './final-dispatch-boundary';
import { StrategyExecutionContractService } from './strategy-execution-contract.service';
import { AccountDispatchLeaseService } from './account-dispatch-lease.service';
import { OrderService } from '../orders/order.service';
import { TradeLifecycleCasService } from '../orders/trade-lifecycle-cas.service';
import { TradeIntentService } from '../services/trade-intent.service';
import { Order } from '../orders/order.entity';
import { Trade } from '../entities/trade.entity';
import { TradingSession } from '../entities/trading-session.entity';
import { RiskGrant } from '../entities/risk-grant.entity';
import { ExecutionConfirmation } from '../entities/execution-confirmation.entity';
import { TradeIntent } from '../entities/trade-intent.entity';
import { ExecutionSessionResolutionService } from '../execution-session.resolution';
import { BrokerService } from '../../broker/broker.service';
import { BrokerAdapterRegistry } from '../../broker/adapters/broker-adapter.registry';
import { BrokerProviderRegistryService } from '../../broker/registry/broker-provider-registry.service';
import { CredentialEncryptionService } from '../../broker/services/credential-encryption.service';
import { ExecutionControlService } from '../../execution-control/execution-control.service';
import { AuditService } from '../../audit/audit.service';
import { DomainEventBus } from '../../events/event-bus.service';
import type { EmergencyFlattenProducer } from '../jobs/emergency-flatten.producer';
import { IBrokerAdapter, BrokerMode } from '../../broker/interfaces/broker-adapter.interface';
import type { RiskDecision } from '../../risk/interfaces/risk.interface';

import { RiskGrantService } from '../../risk/risk-grant.service';
import { CROSS_STRATEGY_AUTHORITY_PATH } from '../../ai/cross-strategy/cross-strategy-authority';
import { CreateOrderFillEvidenceLedger1795564800000 } from '../../../database/migrations/1795564800000-CreateOrderFillEvidenceLedger';
import { HardenOrderFillEvidenceLedger1795628400000 } from '../../../database/migrations/1795628400000-HardenOrderFillEvidenceLedger';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('Strategy execution contract — real PostgreSQL final-dispatch proof', () => {
  let dataSource: DataSource;
  let service: ExecutionService;
  let placeOrder: jest.Mock;
  let riskGrantRepo: Repository<RiskGrant>;
  let sessionRepo: Repository<TradingSession>;
  let confirmationRepo: Repository<ExecutionConfirmation>;
  let tradeRepo: Repository<Trade>;
  let tradeIntentService: TradeIntentService;
  let contractService: StrategyExecutionContractService;

  const userId = '11111111-1111-1111-1111-111111111111';
  const connectionId = '22222222-2222-2222-2222-222222222222';
  const sessionId = '33333333-3333-4333-8333-333333333333';
  const intentId = '44444444-4444-4444-8444-444444444444';

  const decisionGovernanceBase = () => ({
    crossStrategy: {
      mode: 'authorized',
      executionAuthorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
      originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
      strategyRoute: 'TREND_CONTINUATION',
      admissionFamily: 'TREND_CONTINUATION',
      legacyConcessions: {
        alternateTrialEligible: false,
        professionalM1Fallback: false,
        m5EarlyTransitionHandoff: false,
        extensionExhaustionScout: false,
        reversalTimingBridge: false,
      },
      authorityBinding: {
        artifact: 'cross-strategy-authority-v2',
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        decisionId: 'csa-1234abcd',
        decision: 'BUY',
        selectedFamily: 'TREND_CONTINUATION',
        admissionFamily: 'TREND_CONTINUATION',
        instrument: 'EURUSD',
        snapshotFingerprint: 'css-abc123',
        decisionTime: new Date().toISOString(),
        authorizedAt: new Date().toISOString(),
        brokerConnectionId: connectionId,
        userId,
        credentialGeneration: 3,
        sessionAuthorityGeneration: 1,
        originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
        scope: {
          accountType: 'DEMO',
          ownerVerified: true,
          marketDataAuthority: 'BROKER_NATIVE',
          connectionStatus: 'CONNECTED',
        },
        bypassesBrokerRisk: false,
        bypassesRiskAuthorization: false,
        modifiesOpenPositions: false,
        legacyConcessionsActive: false,
      },
      authorityBindingRefusalReason: null,
      arbitration: { selectedFamily: 'TREND_CONTINUATION', decision: 'BUY' },
    },
    reversalQuarantine: { blocked: false, reason: 'NOT_APPLICABLE_CONTINUATION' },
  });

  async function seedDecision(input: {
    signalId: string;
    governance: Record<string, unknown>;
    evaluatedAt?: Date;
  }): Promise<void> {
    await dataSource.query(
      `INSERT INTO trading.m1_tactical_decisions (
         user_id, broker_connection_id, instrument, direction, route, bar_time,
         policy_version, execution_authority, candidate, governance, blockers,
         evaluated_at, signal_id, trade_intent_id)
       VALUES ($1, $2, 'EURUSD', 'BUY', 'M1_TREND_CONTINUATION', NOW(),
               'm1-tactical-v2', 'BROKER_NATIVE', '{}'::jsonb, $3::jsonb, '[]'::jsonb, $4, $5, $6)`,
      [
        userId,
        connectionId,
        JSON.stringify(input.governance),
        (input.evaluatedAt ?? new Date(Date.now() - 5_000)).toISOString(),
        input.signalId,
        intentId,
      ],
    );
  }

  async function seedClaimingIntent(
    signalId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await dataSource.query(
      `INSERT INTO trading.trade_intents (
         id, user_id, intent_key, signal_id, signal_generated_at, broker_connection_id,
         trading_session_id, strategy_code, model_version, timeframe, instrument, direction,
         entry_type, requested_lot_size, stop_loss, take_profit, expires_at, metadata,
         authority_generation, status)
       VALUES ($1, $2, $3, $4, NOW(), $5, $6,
               'external-irexpro-m1-tactical', 'test-v1', 'M1', 'EURUSD', 'BUY',
               'MARKET', 0.05, 1.075, 1.095, NOW() + INTERVAL '5 minutes', $7::jsonb, 1, 'CREATED')
       ON CONFLICT (user_id, intent_key) DO NOTHING`,
      [
        intentId,
        userId,
        `${userId}:${signalId}`,
        signalId,
        connectionId,
        sessionId,
        JSON.stringify(metadata),
      ],
    );
  }

  async function seedGrant(signalId: string): Promise<string> {
    const grant = riskGrantRepo.create({
      userId,
      signalId,
      signalPayloadDigest: `sig-${signalId}`.padEnd(64, '0').slice(0, 64),
      sessionId,
      sessionGeneration: 1,
      executionMode: ExecutionMode.FULL_AUTO,
      brokerConnectionId: connectionId,
      // The grant observed the SAME credential generation as the connection
      // (3) — the rotation-fencing test mutates the DB row only.
      credentialGeneration: 3,
      providerBrokerIdentity: null,
      providerVerificationFingerprint: null,
      riskProfileId: null,
      riskProfileVersion: null,
      riskProfileHash: null,
      accountSnapshotId: null,
      accountSnapshotGeneration: null,
      accountSnapshotObservedAt: null,
      authorityGeneration: 1,
      killSwitchGeneration: null,
      executionControlRevision: null,
      orderPayloadDigest: `order-${signalId}`.padEnd(64, '0').slice(0, 64),
      orderPayload: {
        instrument: 'EURUSD',
        direction: 'BUY',
        quantity: '0.05',
        orderType: 'MARKET',
      },
      quoteRef: null,
      issuedAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      invalidatedAt: null,
      invalidationReason: null,
      status: 'ACTIVE',
    } as RiskGrant);
    const saved = await riskGrantRepo.save(grant);
    return saved.id;
  }

  function approvedDecision(signalId: string): RiskDecision & { decision: 'APPROVED' } {
    return {
      decision: 'APPROVED',
      signalId,
      validatedOrder: {
        instrument: 'EURUSD',
        direction: 'BUY',
        lotSize: '0.05',
        entryPrice: '1.08500',
        stopLoss: '1.07500',
        takeProfit: '1.09500',
        idempotencyKey: `caller-${signalId}`,
      },
      appliedRules: ['TEST:STRATEGY_CONTRACT'],
      riskScore: 10,
      evaluatedAt: new Date(),
      grantId: '',
      sessionId,
      sessionGeneration: 1,
      executionMode: ExecutionMode.FULL_AUTO,
      brokerConnectionId: connectionId,
    } as RiskDecision & { decision: 'APPROVED' };
  }

  async function grantedClaimingTrade(
    signalId: string,
    metadata: Record<string, unknown>,
  ): Promise<void> {
    await seedClaimingIntent(signalId, metadata);
    await seedDecision({ signalId, governance: decisionGovernanceBase() });
  }

  async function driveTrade(signalId: string): Promise<Trade> {
    const grantId = await seedGrant(signalId);
    return service.executeTrade(userId, { ...approvedDecision(signalId), grantId });
  }

  function contractClaimMetadata(overrides: Record<string, unknown> = {}) {
    return {
      cross_strategy_execution_contract: {
        artifact: 'cross-strategy-execution-contract-v1',
        authorityPath: CROSS_STRATEGY_AUTHORITY_PATH,
        decisionId: 'csa-1234abcd',
        instrument: 'EURUSD',
        direction: 'BUY',
        family: 'TREND_CONTINUATION',
        admissionFamily: 'TREND_CONTINUATION',
        snapshotFingerprint: 'css-abc123',
        decisionTime: new Date().toISOString(),
        authorizedAt: new Date().toISOString(),
        brokerConnectionId: connectionId,
        userId,
        credentialGeneration: 3,
        sessionAuthorityGeneration: 1,
        originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
        legacyConcessionsActive: false,
        bypassesBrokerRisk: false,
        bypassesRiskAuthorization: false,
        modifiesOpenPositions: false,
        ...overrides,
      },
    };
  }

  beforeAll(async () => {
    dataSource = new DataSource({
      type: 'postgres',
      host: process.env.DB_HOST ?? '127.0.0.1',
      port: Number(process.env.DB_PORT ?? 5432),
      username: process.env.DB_USER ?? 'irexpro',
      password: process.env.DB_PASSWORD ?? 'test_password',
      database: process.env.DB_NAME ?? 'irexpro_test',
      entities: [Order, Trade, TradingSession, RiskGrant, ExecutionConfirmation, TradeIntent],
      synchronize: false,
      logging: false,
    });
    await dataSource.initialize();
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS trading');
    await dataSource.query('CREATE SCHEMA IF NOT EXISTS broker');
    await dataSource.query('DROP TABLE IF EXISTS trading.m1_tactical_decisions');
    await dataSource.query('DROP TABLE IF EXISTS trading.order_fill_evidence');
    await dataSource.query('DROP TABLE IF EXISTS trading.trades');
    await dataSource.query('DROP TABLE IF EXISTS trading.orders');
    await dataSource.query('DROP TABLE IF EXISTS trading.execution_confirmations');
    await dataSource.query('DROP TABLE IF EXISTS trading.risk_grants');
    await dataSource.query('DROP TABLE IF EXISTS trading.trading_sessions');
    await dataSource.query('DROP TABLE IF EXISTS trading.trade_intents');
    await dataSource.query('DROP TABLE IF EXISTS broker.broker_connections');
    await dataSource.query(`CREATE TABLE broker.broker_connections (
      id uuid PRIMARY KEY,
      user_id uuid NOT NULL,
      broker_id varchar(50) NOT NULL DEFAULT 'synthetic-demo-broker',
      broker_name varchar(100) NOT NULL DEFAULT 'Synthetic DEMO Broker',
      account_type varchar(10) NOT NULL DEFAULT 'DEMO',
      status varchar(30) NOT NULL DEFAULT 'CONNECTED',
      credential_generation integer NOT NULL DEFAULT 3,
      deleted_at timestamptz NULL)`);
    await dataSource.query(`CREATE TABLE trading.trading_sessions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      broker_connection_id UUID NOT NULL,
      execution_mode VARCHAR(20) NOT NULL DEFAULT 'PAPER_ONLY',
      authority_generation INTEGER NOT NULL DEFAULT 1,
      status VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
      opening_balance NUMERIC(15,2),
      account_currency VARCHAR(3),
      opening_snapshot_id UUID,
      opening_snapshot_generation INTEGER,
      peak_equity NUMERIC(15,2),
      risk_profile_snapshot JSONB,
      started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      ended_at TIMESTAMPTZ,
      close_ai_positions_on_stop BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await dataSource.query(`CREATE TABLE trading.trade_intents (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      intent_key VARCHAR(255) NOT NULL,
      signal_id VARCHAR(100) NOT NULL,
      signal_generated_at TIMESTAMPTZ NOT NULL,
      broker_connection_id UUID NOT NULL,
      logical_account_key VARCHAR(255),
      trading_session_id UUID,
      strategy_code VARCHAR(100),
      model_version VARCHAR(100),
      timeframe VARCHAR(20),
      instrument VARCHAR(30) NOT NULL,
      direction VARCHAR(4) NOT NULL,
      entry_type VARCHAR(20) NOT NULL DEFAULT 'MARKET',
      requested_lot_size NUMERIC(10,4) NOT NULL,
      requested_entry_price NUMERIC(18,8),
      stop_loss NUMERIC(18,8),
      take_profit NUMERIC(18,8),
      trailing_stop_pips NUMERIC(10,2),
      expires_at TIMESTAMPTZ NOT NULL,
      market_data_ref JSONB,
      rationale TEXT,
      metadata JSONB,
      authority_generation INTEGER NOT NULL,
      trading_policy_revision INTEGER,
      provider_verification_revision INTEGER,
      execution_control_revision INTEGER,
      status VARCHAR(20) NOT NULL DEFAULT 'CREATED',
      trade_id UUID,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT uq_trade_intents_user_intent_key UNIQUE (user_id, intent_key))`);
    await dataSource.query(`CREATE TABLE trading.m1_tactical_decisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      broker_connection_id uuid NOT NULL,
      instrument varchar(30) NOT NULL,
      direction varchar(10) NOT NULL,
      route varchar(40) NOT NULL,
      bar_time timestamptz NOT NULL,
      evaluated_at timestamptz NOT NULL DEFAULT now(),
      policy_version varchar(100) NOT NULL,
      execution_authority varchar(30) NOT NULL DEFAULT 'NONE',
      candidate jsonb NOT NULL DEFAULT '{}'::jsonb,
      governance jsonb NOT NULL DEFAULT '{}'::jsonb,
      blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
      signal_id varchar(100) NULL,
      trade_intent_id uuid NULL,
      outcome_state varchar(40) NULL,
      outcome_reason text NULL,
      outcome_observed_at timestamptz NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now())`);
    await dataSource.query(`CREATE TABLE trading.risk_grants (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      signal_id VARCHAR(100) NOT NULL,
      signal_payload_digest VARCHAR(64) NOT NULL,
      session_id UUID NOT NULL,
      session_generation INTEGER NOT NULL,
      execution_mode VARCHAR(20) NOT NULL,
      broker_connection_id UUID NOT NULL,
      credential_generation INTEGER,
      provider_broker_identity VARCHAR(100),
      provider_verification_fingerprint VARCHAR(128),
      risk_profile_id UUID,
      risk_profile_version INTEGER,
      risk_profile_hash VARCHAR(64),
      account_snapshot_id UUID,
      account_snapshot_generation INTEGER,
      account_snapshot_observed_at TIMESTAMPTZ,
      authority_generation INTEGER NOT NULL,
      kill_switch_generation INTEGER,
      execution_control_revision INTEGER,
      authority_binding_digest VARCHAR(64),
      trading_policy_revision INTEGER,
      provider_verification_revision INTEGER,
      order_payload_digest VARCHAR(64) NOT NULL,
      order_payload JSONB NOT NULL,
      quote_ref JSONB,
      issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      invalidated_at TIMESTAMPTZ,
      invalidation_reason VARCHAR(200),
      status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await dataSource.query(
      `CREATE UNIQUE INDEX uq_risk_grants_one_active_per_signal ON trading.risk_grants (signal_id) WHERE status = 'ACTIVE'`,
    );
    await dataSource.query(`CREATE TABLE trading.execution_confirmations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      session_id UUID NOT NULL,
      session_generation INTEGER NOT NULL,
      signal_id VARCHAR(100) NOT NULL,
      broker_connection_id UUID NOT NULL,
      risk_grant_id UUID,
      order_payload_digest VARCHAR(64) NOT NULL,
      instrument VARCHAR(50) NOT NULL,
      direction VARCHAR(10) NOT NULL,
      quantity NUMERIC(18,8) NOT NULL,
      stop_loss NUMERIC(18,8),
      take_profit NUMERIC(18,8),
      expires_at TIMESTAMPTZ NOT NULL,
      consumed_at TIMESTAMPTZ,
      revoked_at TIMESTAMPTZ,
      status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await dataSource.query(`CREATE TABLE trading.trades (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(), user_id UUID NOT NULL,
      broker_connection_id UUID NOT NULL, signal_id UUID, idempotency_key VARCHAR(255) UNIQUE NOT NULL,
      instrument VARCHAR(50) NOT NULL, direction VARCHAR(10) NOT NULL,
      lot_size NUMERIC(10,4) NOT NULL, requested_entry_price NUMERIC(18,8) NOT NULL,
      fill_price NUMERIC(18,8), stop_loss NUMERIC(18,8) NOT NULL, take_profit NUMERIC(18,8) NOT NULL,
      trailing_stop_pips NUMERIC(8,2), external_order_id VARCHAR(255), external_position_id VARCHAR(255),
      commission NUMERIC(18,8), swap NUMERIC(18,8), status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
      exit_price NUMERIC(18,8), realised_pnl NUMERIC(18,8),
      max_favorable_pnl NUMERIC(18,8), max_adverse_pnl NUMERIC(18,8), profit_giveback NUMERIC(18,8),
      path_observation_count INTEGER, path_peak_observed_at TIMESTAMPTZ, path_last_observed_at TIMESTAMPTZ,
      same_bar_protection_ambiguity_count INTEGER, last_same_bar_protection_ambiguity_at TIMESTAMPTZ,
      close_reason VARCHAR(64), broker_rejection_reason TEXT,
      dispatch_certainty VARCHAR(30), trading_session_id UUID, logical_account_key VARCHAR(255), account_currency VARCHAR(3),
      risk_period_id UUID, trade_intent_id UUID, risk_grant_id UUID, order_id UUID,
      opened_at TIMESTAMPTZ, closed_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await dataSource.query(`CREATE TABLE trading.orders (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      broker_connection_id UUID NOT NULL,
      trade_id UUID NULL,
      signal_id UUID NULL,
      client_order_id VARCHAR(100) NOT NULL,
      provider_order_id VARCHAR(255) NULL,
      provider_position_id VARCHAR(255) NULL,
      provider_deal_id VARCHAR(255) NULL,
      idempotency_key VARCHAR(255) NOT NULL,
      order_kind VARCHAR(20) NOT NULL,
      time_in_force VARCHAR(10) NOT NULL,
      instrument VARCHAR(50) NOT NULL,
      direction VARCHAR(10) NOT NULL,
      requested_quantity NUMERIC(10,4) NOT NULL,
      requested_price NUMERIC(18,8) NULL,
      stop_price NUMERIC(18,8) NULL,
      filled_quantity NUMERIC(10,4) NOT NULL DEFAULT 0,
      avg_fill_price NUMERIC(18,8) NULL,
      status VARCHAR(30) NOT NULL DEFAULT 'CREATED',
      reject_reason VARCHAR(500) NULL,
      submitted_at TIMESTAMPTZ NULL,
      finalized_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT chk_orders_kind CHECK (order_kind IN ('MARKET','LIMIT','STOP','STOP_LIMIT')),
      CONSTRAINT chk_orders_tif CHECK (time_in_force IN ('GTC','DAY','IOC','FOK')),
      CONSTRAINT chk_orders_direction CHECK (direction IN ('BUY','SELL')),
      CONSTRAINT chk_orders_status CHECK (status IN (
        'CREATED','SUBMITTED','DISPATCH_COMMITTED','ACKNOWLEDGED','PARTIALLY_FILLED','FILLED',
        'REJECTED','CANCELLED','EXPIRED','RECONCILIATION_PENDING')),
      CONSTRAINT chk_orders_quantity_positive CHECK (requested_quantity > 0),
      CONSTRAINT chk_orders_filled_range CHECK (filled_quantity >= 0 AND filled_quantity <= requested_quantity),
      CONSTRAINT chk_orders_fill_price_consistency CHECK (
        (filled_quantity = 0 AND avg_fill_price IS NULL)
        OR (filled_quantity > 0 AND avg_fill_price IS NOT NULL)),
      CONSTRAINT chk_orders_price_kind CHECK (
        (order_kind = 'MARKET' AND requested_price IS NULL AND stop_price IS NULL)
        OR (order_kind = 'LIMIT' AND requested_price IS NOT NULL AND stop_price IS NULL)
        OR (order_kind = 'STOP' AND requested_price IS NULL AND stop_price IS NOT NULL)
        OR (order_kind = 'STOP_LIMIT' AND requested_price IS NOT NULL AND stop_price IS NOT NULL)),
      CONSTRAINT chk_orders_filled_implies_submitted CHECK (filled_quantity = 0 OR submitted_at IS NOT NULL)
    )`);
    await dataSource.query(
      `CREATE UNIQUE INDEX uq_orders_idempotency_key ON trading.orders (idempotency_key)`,
    );
    // The DEMO broker connection the authorization binds to (CONNECTED,
    // DEMO, credential generation 3).
    await dataSource.query(
      `INSERT INTO broker.broker_connections (id, user_id, account_type, status, credential_generation)
       VALUES ($1, $2, 'DEMO', 'CONNECTED', 3)`,
      [connectionId, userId],
    );
    // The real per-fill accounting ledger migrations (applyFill books one
    // row per fill — applied as real migrations so the fixture cannot drift).
    await new CreateOrderFillEvidenceLedger1795564800000().up({
      query: (sql: string) => dataSource.query(sql),
    } as never);
    await new HardenOrderFillEvidenceLedger1795628400000().up({
      query: (sql: string) => dataSource.query(sql),
    } as never);
    contractService = new StrategyExecutionContractService(dataSource);
  });

  afterAll(async () => {
    if (dataSource?.isInitialized) {
      await dataSource.query('DROP TABLE IF EXISTS trading.order_fill_evidence');
      await dataSource.query('DROP TABLE IF EXISTS trading.m1_tactical_decisions');
      await dataSource.query('DROP TABLE IF EXISTS trading.orders');
      await dataSource.query('DROP TABLE IF EXISTS trading.trades');
      await dataSource.query('DROP TABLE IF EXISTS trading.execution_confirmations');
      await dataSource.query('DROP TABLE IF EXISTS trading.risk_grants');
      await dataSource.query('DROP TABLE IF EXISTS trading.trading_sessions');
      await dataSource.query('DROP TABLE IF EXISTS trading.trade_intents');
      await dataSource.query('DROP TABLE IF EXISTS broker.broker_connections');
      await dataSource.destroy();
    }
  });

  beforeEach(async () => {
    // The ledger FK-references orders (ON DELETE RESTRICT) and refuses
    // TRUNCATE by default (statement trigger): the documented disposable-
    // fixture escape is the SET LOCAL session GUC.
    await dataSource.transaction(async (manager) => {
      await manager.query("SELECT set_config('irexpro.allow_ledger_truncate', '1', true)");
      await manager.query('TRUNCATE TABLE trading.order_fill_evidence, trading.orders');
    });
    await dataSource.query('TRUNCATE TABLE trading.trades');
    await dataSource.query('TRUNCATE TABLE trading.execution_confirmations');
    await dataSource.query('TRUNCATE TABLE trading.risk_grants');
    await dataSource.query('TRUNCATE TABLE trading.trading_sessions');
    await dataSource.query('TRUNCATE TABLE trading.trade_intents');
    await dataSource.query('TRUNCATE TABLE trading.m1_tactical_decisions');
    // Restore the connected DEMO scope before every case (negative cases
    // mutate it).
    await dataSource.query(
      `INSERT INTO broker.broker_connections (id, user_id, account_type, status, credential_generation)
       VALUES ($1, $2, 'DEMO', 'CONNECTED', 3)
       ON CONFLICT (id) DO UPDATE SET account_type = 'DEMO', status = 'CONNECTED',
         credential_generation = 3, deleted_at = NULL`,
      [connectionId, userId],
    );

    tradeRepo = dataSource.getRepository(Trade);
    sessionRepo = dataSource.getRepository(TradingSession);
    riskGrantRepo = dataSource.getRepository(RiskGrant);
    confirmationRepo = dataSource.getRepository(ExecutionConfirmation);

    await sessionRepo.save(
      sessionRepo.create({
        id: sessionId,
        userId,
        brokerConnectionId: connectionId,
        executionMode: ExecutionMode.FULL_AUTO,
        authorityGeneration: 1,
        status: 'ACTIVE',
        startedAt: new Date(),
      } as TradingSession),
    );

    placeOrder = jest.fn().mockResolvedValue({
      success: true,
      externalOrderId: 'demo-position-1',
      filledPrice: '1.08500',
      filledQuantity: '0.05',
      status: 'FILLED',
    });
    const adapter = {
      brokerId: 'synthetic-demo-broker',
      brokerName: 'Synthetic DEMO Broker',
      supportsDemo: true,
      getOrderCapabilities: jest.fn().mockReturnValue({
        brokerId: 'synthetic-demo-broker',
        supportedOrderKinds: ['MARKET', 'LIMIT', 'STOP', 'STOP_LIMIT'],
        requirements: {
          MARKET: { limitPriceRequired: false, stopPriceRequired: false },
          LIMIT: { limitPriceRequired: true, stopPriceRequired: false },
          STOP: { limitPriceRequired: false, stopPriceRequired: true },
          STOP_LIMIT: { limitPriceRequired: true, stopPriceRequired: true },
        },
        marketSlTpAttachedAtPlacement: true,
      }),
      setMode: jest.fn(),
      connect: jest.fn().mockResolvedValue({ success: true, accountType: BrokerMode.DEMO }),
      disconnect: jest.fn(),
      testConnection: jest.fn(),
      isConnected: jest.fn().mockReturnValue(true),
      getAccountInfo: jest.fn(),
      getAccountBalance: jest.fn(),
      getOpenPositions: jest.fn(),
      getPositionById: jest.fn(),
      getRequiredMargin: jest.fn(),
      getInstrumentList: jest.fn(),
      getCurrentPrice: jest.fn(),
      getOHLCV: jest.fn(),
      placeOrder,
      modifyOrder: jest.fn(),
      closeOrder: jest.fn(),
      closeAllOrders: jest.fn(),
      getClosedTrades: jest.fn(),
      listOrders: jest.fn(),
      getOrderById: jest.fn(),
    } as unknown as IBrokerAdapter;

    const connection = {
      id: connectionId,
      userId,
      brokerId: 'synthetic-demo-broker',
      accountType: BrokerMode.DEMO,
      status: 'CONNECTED',
      authorizationStatus: 'ACTIVE',
      credentialStatus: 'VERIFIED',
      credentialGeneration: 3,
      encryptedCredentials: 'ciphertext',
      credentialIv: 'iv',
      credentialTag: 'tag',
      encryptionKeyId: 'test-key',
    };
    const brokerService = {
      findActiveConnectionForUser: jest.fn(),
      findConnectionById: jest.fn().mockResolvedValue(connection),
      findConnectionsByIds: jest.fn().mockResolvedValue([connection]),
      isConnectionExecutable: jest.fn().mockReturnValue(true),
    } as unknown as BrokerService;
    const adapterRegistry = {
      getAdapter: jest.fn().mockReturnValue(adapter),
      getAdapterForConnection: jest.fn().mockReturnValue(adapter),
    } as unknown as BrokerAdapterRegistry;
    const encryptionService = {
      decrypt: jest.fn().mockReturnValue({ apiKey: 'k', apiSecret: 's', accountId: 'a' }),
    } as unknown as CredentialEncryptionService;
    const executionControlService = {
      checkExecutionPermission: jest.fn().mockResolvedValue({ allowed: true, blockedBy: null }),
    } as unknown as ExecutionControlService;
    const providerRegistry = {
      getEntry: jest.fn().mockReturnValue(null),
      isProductionLiveEligible: jest.fn().mockReturnValue(false),
    } as unknown as BrokerProviderRegistryService;
    const auditService = { log: jest.fn().mockResolvedValue(undefined) } as unknown as AuditService;
    const eventBus = { publish: jest.fn() } as unknown as DomainEventBus;
    const sessionResolution = {
      resolveActiveSessionAuthority: jest.fn().mockResolvedValue({
        sessionId,
        sessionGeneration: 1,
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: connectionId,
      }),
    } as unknown as ExecutionSessionResolutionService;

    const orderService = new OrderService(
      dataSource.getRepository(Order) as Repository<Order>,
      dataSource,
    );
    const orchestrator = new ExecutionOrchestrator(
      orderService,
      brokerService,
      executionControlService,
      adapterRegistry,
      encryptionService,
      auditService,
      eventBus,
      {} as never,
      { assertMarketSafeForDispatch: jest.fn().mockResolvedValue(undefined) } as never,
      // Real per-account dispatch lease.
      new AccountDispatchLeaseService(),
      { get: jest.fn() } as unknown as ModuleRef,
      // The REAL strategy execution contract service — the gate under test.
      contractService,
    );
    const riskGrantService = new RiskGrantService(riskGrantRepo, confirmationRepo, auditService, {
      get: jest.fn(),
    } as unknown as ModuleRef);
    const boundary = new FinalDispatchBoundary(
      riskGrantRepo,
      sessionRepo,
      confirmationRepo,
      brokerService,
      executionControlService,
      providerRegistry,
      auditService,
      riskGrantService,
      dataSource.getRepository(Order),
      {} as never,
      dataSource,
      { getCurrentGeneration: jest.fn().mockResolvedValue(1) } as never,
      {
        getCurrentTradingPolicyRevision: jest.fn(),
        getCurrentProviderVerificationRevision: jest.fn(),
        getCurrentExecutionControlRevision: jest.fn(),
      } as never,
    );
    (
      orchestrator as unknown as { finalDispatchBoundary: FinalDispatchBoundary }
    ).finalDispatchBoundary = boundary;
    const tradeCas = new TradeLifecycleCasService(tradeRepo, auditService);
    tradeIntentService = new TradeIntentService(dataSource.getRepository(TradeIntent));
    service = new ExecutionService(
      tradeRepo as unknown as Repository<Trade>,
      sessionRepo,
      brokerService,
      orchestrator,
      auditService,
      dataSource,
      {} as EmergencyFlattenProducer,
      eventBus,
      riskGrantRepo,
      confirmationRepo,
      sessionResolution,
      boundary,
      tradeCas,
      tradeIntentService,
    );
  });

  it('POSITIVE end-to-end: a truthful authorized DEMO contract dispatches and FILLS on the synthetic DEMO adapter', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000001';
    await grantedClaimingTrade(signalId, contractClaimMetadata());
    const trade = await driveTrade(signalId);

    // The provider adapter WAS called, the order FILLED and the entry
    // became an OPEN position — the single authoritative strategy-to-order
    // execution contract held end to end.
    expect(placeOrder).toHaveBeenCalledTimes(1);
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.status).toBe('OPEN');
    expect(persisted?.fillPrice).toBe('1.08500000');
    const order = await dataSource.query(
      `SELECT status FROM trading.orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    expect(order[0]?.status).toBe('FILLED');
  });

  it('LEGACY: a non-claiming intent on the same stack dispatches exactly as before (the gate never touches legacy paths)', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000002';
    await seedClaimingIntent(signalId, { confidenceScore: 0.7 });
    await seedDecision({ signalId, governance: decisionGovernanceBase() });
    const trade = await driveTrade(signalId);
    expect(placeOrder).toHaveBeenCalledTimes(1);
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.status).toBe('OPEN');
  });

  it('FORGED: a claim without a persisted decision record makes ZERO provider calls and a typed rejection', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000003';
    await seedClaimingIntent(signalId, contractClaimMetadata());
    // NO decision record seeded — the intent metadata was forged at intake.
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain(
      'DISPATCH_BOUNDARY_STRATEGY_EXECUTION_CONTRACT_INVALID',
    );
    const order = await dataSource.query(
      `SELECT status, reject_reason FROM trading.orders WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    );
    expect(order[0]?.status).toBe('REJECTED');
    expect(String(order[0]?.reject_reason)).toContain(
      'STRATEGY_EXECUTION_CONTRACT_CLAIM_FORGED_NO_PERSISTED_DECISION',
    );
  });

  it('SHADOW: a shadow decision record never grants authority (the raw verdict is not execution authority)', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000004';
    await seedClaimingIntent(signalId, contractClaimMetadata());
    const governance = decisionGovernanceBase() as any;
    governance.crossStrategy.mode = 'shadow';
    governance.crossStrategy.authorityBinding = null;
    governance.crossStrategy.authorityBindingRefusalReason = 'ARBITRATION_DISABLED_SHADOW_ONLY';
    await seedDecision({ signalId, governance });
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain(
      '[CLAIM_FORGED_DECISION_NOT_AUTHORIZED]',
    );
  });

  it('STALE: a queued/retried/restarted intent beyond one M1 slot never dispatches', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000005';
    await seedClaimingIntent(signalId, contractClaimMetadata());
    await seedDecision({
      signalId,
      governance: decisionGovernanceBase(),
      evaluatedAt: new Date(Date.now() - 120_000),
    });
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain('[AUTHORIZATION_EXPIRED]');
  });

  it('REVOKED: a disconnected connection at dispatch time makes ZERO provider calls', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000006';
    await grantedClaimingTrade(signalId, contractClaimMetadata());
    await dataSource.query(
      `UPDATE broker.broker_connections SET status = 'DISCONNECTED' WHERE id = $1`,
      [connectionId],
    );
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain(
      '[SCOPE_REVOKED_CONNECTION_NOT_CONNECTED]',
    );
  });

  it('MISMATCHED: a persisted binding for another direction never dispatches', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000007';
    await seedClaimingIntent(signalId, contractClaimMetadata());
    const governance = decisionGovernanceBase() as any;
    governance.crossStrategy.authorityBinding.decision = 'SELL';
    await seedDecision({ signalId, governance });
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain('[CLAIM_FORGED_BINDING_MISMATCH]');
  });

  it('ROTATED: a credential rotation between the authorized decision and the dispatch fences the rebind', async () => {
    const signalId = 'aaaaaa01-0000-4000-8000-000000000008';
    await grantedClaimingTrade(signalId, contractClaimMetadata());
    await dataSource.query(
      `UPDATE broker.broker_connections SET credential_generation = 4 WHERE id = $1`,
      [connectionId],
    );
    const trade = await driveTrade(signalId);
    expect(placeOrder).not.toHaveBeenCalled();
    expect(trade.status).toBe('REJECTED');
    const persisted = await tradeRepo.findOne({ where: { id: trade.id } });
    expect(persisted?.brokerRejectionReason ?? '').toContain('[CREDENTIAL_GENERATION_CHANGED]');
  });
});
