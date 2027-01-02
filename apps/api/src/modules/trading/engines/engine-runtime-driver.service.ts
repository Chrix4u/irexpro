/**
 * Engine runtime driver (P0-1) — the PRODUCTION wiring that drives the
 * scalping engines from REAL market data, REAL sessions and REAL broker
 * quotes.
 *
 * Three bounded loops (setTimeout-style setInterval, unref'd, disabled in
 * tests — LiveDemoProfitProtectionService precedent). Every loop is
 * CONTAINED at the top level (re-review P0 "runtime DB contract"): a
 * rejected pass promise is caught by the scheduler, counted in
 * `containedErrors`, surfaced in `lastPassFailure` and retried on the next
 * interval — never an unhandled rejection that silently kills the loop.
 *
 *   1. TICK PASS (1s, RSE): for every ACTIVE FULL_AUTO session bound to a
 *      CONNECTED DEMO connection (new engines are DEMO-scoped, I5) and
 *      every configured instrument, obtain a REAL quote (store-first when
 *      fresh — SHARED quote budget with the deployed collectors — broker
 *      fallback otherwise; receipt-clock validated, P0-5) and feed
 *      RseEngineService.onTick with the full authoritative context.
 *
 *   2. CANDLE PASS (5s, ESE): minute-boundary tracking per
 *      (connection, instrument); a bucket is evaluated ONLY once the
 *      broker-native FINALIZED candles for it exist (historical_finalized_at
 *      provenance) and the recent history is CONTIGUOUS; otherwise the pass
 *      waits and retries (never evaluates provisional midpoint bars).
 *
 *   3. MONITOR PASS (5s): every open engine-attributed trade with an
 *      authoritative confirmed fill is valued through the VERIFIED monetary
 *      model (lots × contract size, proven conversion, signed costs) and
 *      flows through its owning engine's monitorPosition and the Smart
 *      Recovery Manager (complete facts, account-scoped capacity). All
 *      closes are coordinated by ExitArbitrationService (P0-5) — this
 *      driver never dispatches. Open SHADOW counterfactuals are marked from
 *      the same real quotes (order-free cohort).
 *
 * Real schema contract (re-review P0 "runtime DB contract"): the census,
 * monitoring and recovery queries read trading.trades.fill_price (the
 * authoritative confirmed fill), lot_size, opened_at, account_currency,
 * commission, swap and the excursion columns. A position without a
 * confirmed fill, a positive size or an open timestamp is UNMONITORABLE —
 * counted and skipped, never valued with a zero substitute.
 *
 * Fail-closed discipline: stale or receipt-invalid quotes never trade;
 * unprovable valuations never decide; per-session failure back-off; every
 * error contained and observable.
 */
import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BrokerService } from '../../broker/broker.service';
import type { BrokerPrice } from '../../broker/interfaces/broker-adapter.interface';
import {
  ProviderQuoteCandleStoreService,
  type ProviderQuoteCandle,
} from '../../market-data/services/provider-quote-candle-store.service';
import { MicroApgShadowObserverService } from '../apg/micro/micro-apg-shadow-observer.service';
import { EngineRegistryService } from './engine-registry.service';
import { EngineConcurrencyService } from './engine-concurrency.service';
import { parseEngineConfig } from './engine-config-parser';
import type { EngineCode, EngineLotSizingConfig } from './engine-contracts';
import { EngineValuationService, type VerifiedEngineValuation } from './engine-valuation.service';
import { RseEngineService } from './rse/rse-engine.service';
import type { RseOpenPosition } from './rse/rse-engine.service';
import type { RseHtfContext } from './rse/rse-entry-policy';
import {
  evaluateRseEntry,
  RSE_ENTRY_POLICY_DEFAULTS,
  RSE_NEUTRAL_HTF,
} from './rse/rse-entry-policy';
import { computeRseFeatures } from './rse/rse-features';
import { resolveRseNetTarget } from './rse/rse-harvest-policy';
import { EseEngineService } from './ese/ese-engine.service';
import { evaluateEseEntry, type EseCandle } from './ese/ese-entry-policy';
import { SmartRecoveryManagerService } from './recovery/smart-recovery-manager.service';
import type { RecoveryManagedPosition } from './recovery/smart-recovery-manager.service';
import type { RecoveryLimits, RecoveryThesisAssessment } from './recovery/smart-recovery-core';
import { SmartRecoveryStateEntity } from './recovery/smart-recovery-state.entity';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import { EngineShadowCounterfactualService } from './shadow/engine-shadow-counterfactual.service';
import type { EngineShadowCounterfactualEntity } from './shadow/engine-shadow-counterfactual.entity';
import { ExactDecimal } from '../../../common/utils/exact-decimal';

export const ENGINE_TICK_POLL_MS = 1_000;
export const ENGINE_CANDLE_POLL_MS = 5_000;
export const ENGINE_MONITOR_POLL_MS = 5_000;
/** Quotes older than this (provider timestamp vs receipt clock) are stale for engine decisions. */
export const ENGINE_QUOTE_FRESH_MS = 2_500;
/** Provider timestamps further in the future than this are invalid (clock skew tolerance). */
export const ENGINE_QUOTE_MAX_FUTURE_SKEW_MS = 5_000;
/** Max sessions driven per pass (bounded blast radius). */
export const ENGINE_MAX_SESSIONS_PER_PASS = 50;
/** Per-session failure back-off (skip a session this long after an error). */
export const ENGINE_SESSION_BACKOFF_MS = 30_000;
/** Minimum contiguous broker-finalized M1 candles the ESE requires before evaluating. */
export const ESE_MIN_FINALIZED_CANDLES = 5;
/** Minimum baseline samples before a spread-expansion ratio is trusted. */
const SPREAD_BASELINE_MIN_SAMPLES = 5;

/** Statuses in which a trade still represents open exposure. */
const OPEN_LIKE_TRADE_STATUSES = ['PENDING', 'OPEN', 'RECONCILIATION_PENDING'] as const;

/**
 * Injectable REAL receipt clock (final-review regression 1). Production
 * binds Date.now(); tests bind a controllable clock so that time advancing
 * while I/O is pending is reproducible.
 */
export const ENGINE_RECEIPT_CLOCK = Symbol('ENGINE_RECEIPT_CLOCK');

/** A quote plus the receipt-clock reading taken immediately after it was received. */
export interface ReceivedQuote {
  price: BrokerPrice;
  receivedAtMs: number;
}

interface DrivenSession {
  sessionId: string;
  userId: string;
  brokerConnectionId: string;
  logicalAccountKey: string | null;
  brokerId: string;
}

/** Authoritative trade row shape shared by the monitor and recovery paths. */
interface MonitoredTradeRow {
  id: string;
  user_id: string;
  broker_connection_id: string;
  logical_account_key: string | null;
  instrument: string;
  direction: string;
  status: string;
  fill_price: string | null;
  lot_size: string | null;
  stop_loss: string | null;
  take_profit: string | null;
  opened_at: Date | null;
  closed_at: Date | null;
  engine_code: string;
  account_currency: string | null;
  commission: string | null;
  swap: string | null;
  max_adverse_pnl: string | null;
  max_favorable_pnl: string | null;
}

const MONITORED_TRADE_COLUMNS = `t.id, t.user_id, t.broker_connection_id, t.logical_account_key,
       t.instrument, t.direction, t.status, t.fill_price, t.lot_size, t.stop_loss,
       t.take_profit, t.opened_at, t.closed_at, t.engine_code, t.account_currency,
       t.commission, t.swap, t.max_adverse_pnl, t.max_favorable_pnl`;

export interface EngineDriverStatus {
  ticksFed: number;
  candleEvaluations: number;
  monitorPasses: number;
  handoffsRegistered: number;
  recoveryManaged: number;
  containedErrors: number;
  lastTickPassAt: string | null;
  lastCandlePassAt: string | null;
  lastMonitorPassAt: string | null;
  activeSessions: number;
  /** Positions skipped because fill/size/openedAt were not authoritative (never zero-substituted). */
  unmonitorablePositions: number;
  /** Money decisions abstained because the verified valuation was unprovable. */
  valuationRefusals: number;
  /** Candle evaluations deferred until broker-native finalization exists. */
  candleFinalizationWaits: number;
  /** Quotes refused by receipt-clock validation. */
  staleQuoteRefusals: number;
  /** Window-elapsed positions not handed off because recovery is disabled in config. */
  recoveryDisabledSkips: number;
  /** Recovery states reconciled to a terminal state (trade closed by another path / pending decision confirmed). */
  recoveryReconciled: number;
  /** NEW handoffs refused at the account recovery capacity bound (bounded-accumulation protective close). */
  recoveryCapacityRefusals: number;
  /** SHADOW counterfactual lifecycle marks from real quotes. */
  counterfactualMarks: number;
  /** Last contained top-level pass failure (observable, retried next interval). */
  lastPassFailure: { pass: string; at: string; error: string } | null;
}

export type parsedEngineConfig = ReturnType<typeof parseEngineConfig>;

@Injectable()
export class EngineRuntimeDriverService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EngineRuntimeDriverService.name);
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private candleTimer: ReturnType<typeof setInterval> | null = null;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  private candling = false;
  private monitoring = false;

  /** Shared quote budget: one in-flight quote fetch per (connection, instrument). */
  private readonly quoteInFlight = new Map<string, Promise<ReceivedQuote | null>>();

  /** Injectable REAL receipt clock (Date.now() in production; controllable in tests). */
  private readonly receiptClock: () => number;
  /** Minute-boundary tracking for ESE candle-close detection. */
  private readonly lastCandleBucket = new Map<string, number>();
  /** Finalized-candle HTF context cache per (connection, instrument, minute). */
  private readonly htfCache = new Map<string, RseHtfContext>();
  /** Per-session failure back-off (sessionKey → retry-not-before ms). */
  private readonly sessionBackoff = new Map<string, number>();

  private readonly stats: EngineDriverStatus = {
    ticksFed: 0,
    candleEvaluations: 0,
    monitorPasses: 0,
    handoffsRegistered: 0,
    recoveryManaged: 0,
    containedErrors: 0,
    lastTickPassAt: null,
    lastCandlePassAt: null,
    lastMonitorPassAt: null,
    activeSessions: 0,
    unmonitorablePositions: 0,
    valuationRefusals: 0,
    candleFinalizationWaits: 0,
    staleQuoteRefusals: 0,
    recoveryDisabledSkips: 0,
    recoveryReconciled: 0,
    recoveryCapacityRefusals: 0,
    counterfactualMarks: 0,
    lastPassFailure: null,
  };

  constructor(
    private readonly dataSource: DataSource,
    private readonly broker: BrokerService,
    private readonly store: ProviderQuoteCandleStoreService,
    private readonly registry: EngineRegistryService,
    private readonly concurrency: EngineConcurrencyService,
    private readonly valuation: EngineValuationService,
    private readonly rse: RseEngineService,
    private readonly ese: EseEngineService,
    private readonly recovery: SmartRecoveryManagerService,
    private readonly microApgShadow: MicroApgShadowObserverService,
    private readonly shadowCounterfactual: EngineShadowCounterfactualService,
    @InjectRepository(SmartRecoveryStateEntity)
    private readonly recoveryStates: Repository<SmartRecoveryStateEntity>,
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly engineConfigs: Repository<EngineRuntimeConfigEntity>,
    @Optional()
    @Inject(ENGINE_RECEIPT_CLOCK)
    receiptClock?: () => number,
  ) {
    this.receiptClock = receiptClock ?? (() => Date.now());
  }

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    const rseLive = this.registry.operatingMode('RAPID_SCALPING') !== 'DISABLED';
    const eseLive = this.registry.operatingMode('EXTENDED_SCALPING') !== 'DISABLED';
    if (rseLive) {
      this.tickTimer = this.scheduleContained('tick', () => this.tickPass(), ENGINE_TICK_POLL_MS);
    }
    if (eseLive) {
      this.candleTimer = this.scheduleContained(
        'candle',
        () => this.candlePass(),
        ENGINE_CANDLE_POLL_MS,
      );
    }
    // Position monitoring runs whenever any engine has authority: open
    // engine positions must never be orphaned, even in SHADOW (evidence).
    if (rseLive || eseLive) {
      this.monitorTimer = this.scheduleContained(
        'monitor',
        () => this.monitorPass(),
        ENGINE_MONITOR_POLL_MS,
      );
    }
  }

  onModuleDestroy(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.candleTimer) clearInterval(this.candleTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
  }

  /**
   * Contained scheduler (re-review P0): a rejected pass is caught here,
   * counted, surfaced in `lastPassFailure` and retried on the next tick.
   */
  private scheduleContained(
    name: string,
    pass: () => Promise<void>,
    intervalMs: number,
  ): ReturnType<typeof setInterval> {
    const timer = setInterval(() => {
      pass().catch((error) => {
        this.stats.containedErrors += 1;
        this.stats.lastPassFailure = {
          pass: name,
          at: new Date().toISOString(),
          error: String(error),
        };
        this.logger.error(`engine ${name} pass failed (contained, retrying): ${String(error)}`);
      });
    }, intervalMs);
    timer.unref();
    return timer;
  }

  status(): EngineDriverStatus {
    return { ...this.stats, lastPassFailure: this.stats.lastPassFailure ?? null };
  }

  // ── session discovery (authoritative, account-typed) ─────────────────────

  /**
   * ACTIVE FULL_AUTO sessions on CONNECTED DEMO connections — the only
   * accounts the new engines may act on (I5: no LIVE authority). LIVE
   * sessions are structurally excluded from the driver surface.
   */
  private async activeEngineSessions(): Promise<DrivenSession[]> {
    const rows: Array<{
      session_id: string;
      user_id: string;
      broker_connection_id: string;
      logical_account_key: string | null;
      broker_id: string;
    }> = await this.dataSource.query(
      `SELECT s.id AS session_id, s.user_id, s.broker_connection_id,
              bc.logical_account_key, bc.broker_id
         FROM trading.trading_sessions s
         JOIN broker.broker_connections bc ON bc.id = s.broker_connection_id
        WHERE s.status = 'ACTIVE'
          AND s.execution_mode = 'FULL_AUTO'
          AND bc.status = 'CONNECTED'
          AND bc.account_type = 'DEMO'
        ORDER BY s.started_at DESC
        LIMIT $1`,
      [ENGINE_MAX_SESSIONS_PER_PASS],
    );
    return rows.map((r) => ({
      sessionId: r.session_id,
      userId: r.user_id,
      brokerConnectionId: r.broker_connection_id,
      logicalAccountKey: r.logical_account_key,
      brokerId: r.broker_id,
    }));
  }

  private sessionEligible(session: DrivenSession, nowMs: number): boolean {
    const key = `${session.userId}:${session.brokerConnectionId}`;
    const backoffUntil = this.sessionBackoff.get(key) ?? 0;
    return nowMs >= backoffUntil;
  }

  private backoffSession(session: DrivenSession, nowMs: number): void {
    this.sessionBackoff.set(
      `${session.userId}:${session.brokerConnectionId}`,
      nowMs + ENGINE_SESSION_BACKOFF_MS,
    );
  }

  /**
   * Open positions for the account scope (census for engine contexts). The
   * real schema exposes fill_price / lot_size — never entry_price. Positions
   * without a confirmed fill still count as exposure for admission, but
   * carry no valuation inputs (units stay '0' and are never used for money).
   */
  private async openPositionsFor(
    userId: string,
    logicalAccountKey: string | null,
  ): Promise<RseOpenPosition[]> {
    if (!logicalAccountKey) return [];
    const rows: Array<{
      id: string;
      instrument: string;
      direction: string;
      fill_price: string | null;
      lot_size: string | null;
      stop_loss: string | null;
      take_profit: string | null;
      opened_at: Date | null;
      engine_code: string | null;
      broker_connection_id: string;
    }> = await this.dataSource.query(
      `SELECT t.id, t.instrument, t.direction, t.fill_price, t.lot_size,
              t.stop_loss, t.take_profit, t.opened_at, t.engine_code, t.broker_connection_id
         FROM trading.trades t
        WHERE t.user_id = $1
          AND t.logical_account_key = $2
          AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')`,
      [userId, logicalAccountKey],
    );
    return rows.map((r) => ({
      tradeId: r.id,
      userId,
      instrument: r.instrument,
      direction: r.direction === 'SELL' ? 'SELL' : 'BUY',
      entryPrice: String(r.fill_price ?? ''),
      units: '0',
      stopLoss: String(r.stop_loss ?? ''),
      takeProfit: String(r.take_profit ?? ''),
      openedAt: new Date(r.opened_at ?? 0),
      engineCode: r.engine_code,
      brokerConnectionId: r.broker_connection_id,
    }));
  }

  private async engineConfig(
    userId: string,
    engine: EngineCode,
  ): Promise<{ enabled: boolean; parsed: parsedEngineConfig }> {
    const row = await this.engineConfigs.findOne({
      where: { userId, accountType: 'DEMO', engine },
    });
    return {
      enabled: row ? row.enabled : engine === 'STANDARD_AI',
      parsed: parseEngineConfig(engine, row?.config ?? {}),
    };
  }

  /** Account currency for a session's connection (valuation input). */
  private async sessionAccountCurrency(session: DrivenSession): Promise<string | null> {
    return this.valuation
      .resolveAccountCurrency(session.brokerConnectionId, null)
      .catch(() => null);
  }

  // ── shared-budget quote source (store-first, broker fallback, receipt-validated) ──

  /**
   * Receipt-clock validation (re-review P0 "data integrity" + final-review
   * regression 1): the provider timestamp is compared against the REAL clock
   * read immediately after the quote was received — never a pass-start
   * timestamp captured before awaited I/O. An invalid/future/too-old
   * timestamp refuses the quote; there is no "fall back to now".
   */
  private quoteIsReceiptValid(
    providerTimestamp: Date | string | undefined,
    receivedAtMs: number,
  ): boolean {
    if (providerTimestamp === undefined || providerTimestamp === null) return false;
    const tsMs = new Date(providerTimestamp).getTime();
    if (!Number.isFinite(tsMs)) return false;
    const skew = receivedAtMs - tsMs;
    return skew >= -ENGINE_QUOTE_MAX_FUTURE_SKEW_MS && skew <= ENGINE_QUOTE_FRESH_MS;
  }

  /**
   * Decision/dispatch boundary revalidation (final-review regression 1):
   * a quote accepted at receipt may have aged while later awaits (valuation,
   * ATR, other sessions, a SHARED in-flight fetch) ran. The consumer must
   * re-check freshness against the receipt clock at the moment it decides.
   * Returns the price when still fresh, null (and counted) otherwise.
   */
  quoteStillFreshAtDecision(received: ReceivedQuote | null): BrokerPrice | null {
    if (!received) return null;
    if (!this.quoteIsReceiptValid(received.price.timestamp, this.receiptClock())) {
      this.stats.staleQuoteRefusals += 1;
      return null;
    }
    return received.price;
  }

  /** Freshness predicate handed to engines for the final pre-dispatch check. */
  dispatchFreshnessCheck(received: ReceivedQuote | null): () => boolean {
    return () => {
      if (!received) return false;
      if (this.quoteIsReceiptValid(received.price.timestamp, this.receiptClock())) return true;
      this.stats.staleQuoteRefusals += 1;
      return false;
    };
  }

  private async freshQuote(
    session: DrivenSession,
    instrument: string,
  ): Promise<ReceivedQuote | null> {
    const key = `${session.brokerConnectionId}:${instrument}`;
    const existing = this.quoteInFlight.get(key);
    if (existing) return existing; // shared budget — consumer revalidates at its decision boundary
    const fetch = (async (): Promise<ReceivedQuote | null> => {
      // Store-first: reuse the deployed collectors' latest persisted quote
      // when its sample is fresh against the receipt clock READ NOW (shared
      // budget — no duplicate broker polling).
      const stored = await this.store
        .getLatestQuote(session.brokerConnectionId, instrument)
        .catch(() => null);
      if (stored) {
        const receivedAtMs = this.receiptClock();
        if (this.quoteIsReceiptValid(stored.timestamp, receivedAtMs)) {
          return { price: stored, receivedAtMs };
        }
      }
      // Broker fallback (stateless adapter call; reconnect is the adapter's
      // concern — cTrader heartbeat / MetaApi cloud keep-alive). The receipt
      // clock is read IMMEDIATELY after the awaited provider call returns.
      const live = await this.broker
        .getCurrentPriceForConnection(session.userId, session.brokerConnectionId, instrument)
        .catch(() => null);
      const receivedAtMs = this.receiptClock();
      if (!live || !this.quoteIsReceiptValid(live.timestamp, receivedAtMs)) {
        this.stats.staleQuoteRefusals += 1;
        return null;
      }
      return { price: live, receivedAtMs };
    })();
    this.quoteInFlight.set(key, fetch);
    try {
      return await fetch;
    } finally {
      this.quoteInFlight.delete(key);
    }
  }

  // ── authoritative finalized candles (P0-5) ────────────────────────────────

  /**
   * Contiguous, broker-FINALIZED M1 history ending at the newest finalized
   * bucket. Rows without historical_finalized_at provenance are provisional
   * (quote-midpoint evidence) and are never evaluated. Returns null when
   * fewer than ESE_MIN_FINALIZED_CANDLES contiguous finalized bars exist.
   */
  private async finalizedM1History(
    connectionId: string,
    instrument: string,
    count: number,
    nowMs: number,
  ): Promise<{ rows: ProviderQuoteCandle[]; newestBucketMs: number } | null> {
    let stored: ProviderQuoteCandle[] = [];
    try {
      stored = await this.store.getStoredCandles(
        connectionId,
        instrument,
        'M1',
        Math.max(count * 2, count + 2),
        new Date(nowMs),
      );
    } catch {
      return null;
    }
    const finalized = stored.filter((row) => row.historicalFinalizedAt != null);
    // Walk backwards from the newest finalized row, requiring exact
    // one-minute contiguity; stop at the first gap.
    const contiguous: ProviderQuoteCandle[] = [];
    for (let i = finalized.length - 1; i >= 0; i -= 1) {
      const row = finalized[i]!;
      if (contiguous.length === 0) {
        contiguous.push(row);
        continue;
      }
      const previous = contiguous[contiguous.length - 1]!;
      const gap = new Date(previous.timestamp).getTime() - new Date(row.timestamp).getTime();
      if (gap !== 60_000) break;
      contiguous.push(row);
    }
    if (contiguous.length < Math.min(count, ESE_MIN_FINALIZED_CANDLES)) return null;
    const rows = contiguous.slice(0, count).reverse();
    return { rows, newestBucketMs: new Date(rows[rows.length - 1]!.timestamp).getTime() };
  }

  /** Finalized-candle HTF context (M1/M5 trend veto) — cached per minute. */
  private async htfContext(
    session: DrivenSession,
    instrument: string,
    nowMs: number,
  ): Promise<RseHtfContext> {
    const minute = Math.floor(nowMs / 60_000);
    const key = `${session.brokerConnectionId}:${instrument}:${minute}`;
    const cached = this.htfCache.get(key);
    if (cached) return cached;
    try {
      const [m1Raw, m5Raw] = await Promise.all([
        this.store.getStoredCandles(
          session.brokerConnectionId,
          instrument,
          'M1',
          20,
          new Date(nowMs),
        ),
        this.store.getStoredCandles(
          session.brokerConnectionId,
          instrument,
          'M5',
          12,
          new Date(nowMs),
        ),
      ]);
      const m1 = m1Raw.filter((c) => c.historicalFinalizedAt != null);
      const m5 = m5Raw.filter((c) => c.historicalFinalizedAt != null);
      const ctx: RseHtfContext = {
        m1Trend: trendOf(m1),
        m5Trend: trendOf(m5),
        available: m1.length >= 5 && m5.length >= 3,
      };
      this.htfCache.set(key, ctx);
      // Bounded cache: keep only the current minute's entries.
      if (this.htfCache.size > 256) this.htfCache.clear();
      return ctx;
    } catch {
      return RSE_NEUTRAL_HTF;
    }
  }

  // ── pass 1: ticks (RSE) ───────────────────────────────────────────────────

  async tickPass(now = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const sessions = await this.activeEngineSessions();
      this.stats.activeSessions = sessions.length;
      const nowMs = now.getTime();
      for (const session of sessions) {
        if (!this.sessionEligible(session, nowMs)) continue;
        try {
          const openPositions = await this.openPositionsFor(
            session.userId,
            session.logicalAccountKey,
          );
          const { enabled: userEnabled, parsed } = await this.engineConfig(
            session.userId,
            'RAPID_SCALPING',
          );
          const accountCurrency = await this.sessionAccountCurrency(session);
          for (const instrument of this.rse.instruments()) {
            const received = await this.freshQuote(session, instrument);
            if (!received) continue;
            // Decision boundary: the HTF context may have taken time — the
            // quote must still be fresh NOW (receipt clock), not at pass start.
            const htfContext = await this.htfContext(session, instrument, nowMs);
            const quote = this.quoteStillFreshAtDecision(received);
            if (!quote) continue;
            const bid = Number(quote.bid);
            const ask = Number(quote.ask);
            if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask < bid) continue;
            const tsMs = new Date(quote.timestamp).getTime();
            await this.rse.onTick(instrument, bid, ask, tsMs, {
              userId: session.userId,
              accountType: 'DEMO',
              userEnabled,
              hasActiveFullAutoSession: true,
              logicalAccountKey: session.logicalAccountKey ?? '',
              accountConcurrentCeiling: null, // DEMO default ceiling applies
              positionAccountingMode: 'UNKNOWN', // fail-closed (treated as netting)
              openPositions,
              session: {
                tradingSessionId: session.sessionId,
                brokerConnectionId: session.brokerConnectionId,
              },
              htfContext,
              config: parsed,
              accountCurrency,
              // Final pre-dispatch revalidation inside the engine (reservation +
              // signal intake may await further I/O).
              dispatchFreshnessCheck: this.dispatchFreshnessCheck(received),
            });
            this.stats.ticksFed += 1;
          }
        } catch (error) {
          this.stats.containedErrors += 1;
          this.backoffSession(session, nowMs);
          this.logger.warn(
            `tick pass contained for session ${session.sessionId}: ${String(error)}`,
          );
        }
      }
      this.stats.lastTickPassAt = new Date().toISOString();
    } finally {
      this.ticking = false;
    }
  }

  // ── pass 2: finalized candles (ESE) ───────────────────────────────────────

  async candlePass(now = new Date()): Promise<void> {
    if (this.candling) return;
    this.candling = true;
    try {
      const sessions = await this.activeEngineSessions();
      const nowMs = now.getTime();
      // Cursor semantics (mirrors the collector's minute-aligned pass): the
      // pass evaluates once per minute, shortly after a bucket has CLOSED
      // (+2s settlement). The newest bucket that must be broker-FINALIZED
      // before evaluating is the one that closed at the start of the current
      // minute — never the still-forming bucket.
      const cursorBucketMs = Math.floor((nowMs - 2_000) / 60_000) * 60_000;
      const newestClosedBucketMs = cursorBucketMs - 60_000;
      for (const session of sessions) {
        if (!this.sessionEligible(session, nowMs)) continue;
        try {
          const openPositions = await this.openPositionsFor(
            session.userId,
            session.logicalAccountKey,
          );
          const { enabled: userEnabled, parsed } = await this.engineConfig(
            session.userId,
            'EXTENDED_SCALPING',
          );
          const accountCurrency = await this.sessionAccountCurrency(session);
          for (const instrument of this.ese.instruments()) {
            const key = `${session.brokerConnectionId}:${instrument}`;
            const lastBucket = this.lastCandleBucket.get(key) ?? 0;
            if (cursorBucketMs <= lastBucket) continue;
            // Authoritative finalization + contiguity: wait and retry when
            // the just-closed bucket is not yet broker-finalized.
            const history = await this.finalizedM1History(
              session.brokerConnectionId,
              instrument,
              60,
              nowMs,
            );
            if (!history || history.newestBucketMs < newestClosedBucketMs) {
              this.lastCandleBucket.delete(key);
              this.stats.candleFinalizationWaits += 1;
              continue;
            }
            this.lastCandleBucket.set(key, cursorBucketMs);
            const candles: EseCandle[] = history.rows.map((c) => ({
              openTimeMs: new Date(c.timestamp).getTime(),
              open: Number(c.open),
              high: Number(c.high),
              low: Number(c.low),
              close: Number(c.close),
              finalized: true,
            }));
            await this.ese.evaluateOnCandle(candles, {
              userId: session.userId,
              accountType: 'DEMO',
              instrument,
              userEnabled,
              hasActiveFullAutoSession: true,
              logicalAccountKey: session.logicalAccountKey ?? '',
              accountConcurrentCeiling: null,
              positionAccountingMode: 'UNKNOWN',
              hasOpenEsePositionOnInstrument: openPositions.some(
                (p) => p.instrument === instrument && p.engineCode === 'EXTENDED_SCALPING',
              ),
              session: {
                tradingSessionId: session.sessionId,
                brokerConnectionId: session.brokerConnectionId,
              },
              config: parsed,
              accountCurrency,
            });
            this.stats.candleEvaluations += 1;
          }
        } catch (error) {
          this.stats.containedErrors += 1;
          this.backoffSession(session, nowMs);
          this.logger.warn(
            `candle pass contained for session ${session.sessionId}: ${String(error)}`,
          );
        }
      }
      this.stats.lastCandlePassAt = new Date().toISOString();
    } finally {
      this.candling = false;
    }
  }

  // ── pass 3: position monitoring + recovery (RSE/ESE/SRM) ─────────────────

  async monitorPass(now = new Date()): Promise<void> {
    if (this.monitoring) return;
    this.monitoring = true;
    try {
      const nowMs = now.getTime();
      const rows: MonitoredTradeRow[] = await this.dataSource.query(
        `SELECT ${MONITORED_TRADE_COLUMNS}
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.engine_code IN ('RAPID_SCALPING', 'EXTENDED_SCALPING')
            AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')
            AND bc.account_type = 'DEMO'
          LIMIT 200`,
      );
      const configCache = new Map<string, parsedEngineConfig>();
      for (const row of rows) {
        try {
          const configKey = `${row.user_id}:${row.engine_code}`;
          let parsed = configCache.get(configKey);
          if (!parsed) {
            parsed = (await this.engineConfig(row.user_id, row.engine_code as EngineCode)).parsed;
            configCache.set(configKey, parsed);
          }
          const received = await this.freshQuote(
            {
              sessionId: '',
              userId: row.user_id,
              brokerConnectionId: row.broker_connection_id,
              logicalAccountKey: row.logical_account_key,
              brokerId: '',
            },
            row.instrument,
          );
          if (!received) continue;
          const quote = received.price;

          // P0-1: authoritative confirmed fill / size / open timestamp. A
          // position without them is UNMONITORABLE — skipped and counted,
          // never valued with a zero substitute.
          if (!this.isMonitorable(row, nowMs)) {
            this.stats.unmonitorablePositions += 1;
            continue;
          }

          // P0-2: verified monetary valuation (lots × contract size, proven
          // conversion, signed costs, spread-fraction slippage).
          const valuation = await this.valuation.valuePosition({
            userId: row.user_id,
            brokerConnectionId: row.broker_connection_id,
            instrument: row.instrument,
            direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
            entryPrice: row.fill_price,
            lots: row.lot_size,
            bid: quote.bid,
            ask: quote.ask,
            commission: row.commission,
            swap: row.swap,
            accountCurrency: row.account_currency,
            nowMs,
          });
          if (!valuation.verifiable) {
            this.stats.valuationRefusals += 1;
            this.logger.debug(
              `valuation refused for trade ${row.id}: ${valuation.code} (${valuation.reason})`,
            );
            continue;
          }

          // Decision boundary (final-review regression 1): valuation awaited
          // I/O — the quote must still be fresh NOW or no decision is made.
          const decisionQuote = this.quoteStillFreshAtDecision(received);
          if (!decisionQuote) continue;

          if (row.engine_code === 'RAPID_SCALPING') {
            const action = await this.rse.monitorPosition(
              this.rsePosition(row, valuation),
              { bid: decisionQuote.bid, ask: decisionQuote.ask },
              valuation.costs,
              {
                profitTarget: parsed.profitTarget,
                harvestWindowSeconds: parsed.window.harvestWindowSeconds,
                accountType: 'DEMO',
              },
              nowMs,
            );
            if (action === 'HANDOFF_RECOVERY') {
              await this.handoffToRecovery(
                row,
                valuation,
                decisionQuote,
                parsed,
                nowMs,
                undefined,
                true,
              );
            }
            // P0-6 (§6.2): real tick-driven APG micro-horizon SHADOW evidence
            // with peak-net tracking (pre-registered SPH-002 study — research
            // only, no execution surface; the observer self-gates on
            // IREXPRO_APG_MICRO_MODE=SHADOW and RSE ownership).
            await this.observeMicroApg(row, valuation, decisionQuote, nowMs);
          } else {
            const atr = await this.finalizedAtr(row.broker_connection_id, row.instrument, nowMs);
            // Final-review regression 2: the ESE profit harvest requires the
            // CONFIGURED cost-aware net-profit criterion (verified valuation
            // net ≥ configured net target). Price movement alone never harvests.
            // Protective exits (virtual stop) stay independent of this gate.
            const eseQuote = this.quoteStillFreshAtDecision(received);
            if (!eseQuote) continue;
            const direction = row.direction === 'SELL' ? 'SELL' : 'BUY';
            const targetNet = resolveRseNetTarget(
              parsed.profitTarget,
              {
                tradeId: row.id,
                direction,
                entryPrice: String(row.fill_price),
                units: valuation.units,
                stopLoss: String(row.stop_loss ?? '0'),
                openedAtMs: new Date(row.opened_at!).getTime(),
              },
              valuation.costs,
            );
            const costAwareTargetReached = ExactDecimal.parse(valuation.basis.netPnl).gte(
              ExactDecimal.parse(targetNet),
            );
            // Executable exit side for the virtual stop: bid for BUY exits,
            // ask for SELL exits (the previous bid-for-both was wrong for
            // SELL positions — re-review P0 "monetary valuation").
            const exitPrice = Number(row.direction === 'SELL' ? eseQuote.ask : eseQuote.bid);
            const action = await this.ese.monitorPosition(
              {
                tradeId: row.id,
                userId: row.user_id,
                instrument: row.instrument,
                direction,
                entryPrice: String(row.fill_price),
                units: valuation.units,
                stopLoss: String(row.stop_loss ?? '0'),
                currentPrice: exitPrice,
                atr,
                openedAt: new Date(row.opened_at!),
                engineCode: row.engine_code,
                accountType: 'DEMO',
                windowSeconds: parsed.window.harvestWindowSeconds,
                costAwareTargetReached,
                netProfitBasis: {
                  netPnl: valuation.basis.netPnl,
                  targetNet,
                  totalCosts: valuation.basis.totalCosts,
                  grossPnl: valuation.basis.grossPnl,
                },
              },
              nowMs,
            );
            if (action === 'HANDOFF_RECOVERY') {
              await this.handoffToRecovery(
                row,
                valuation,
                eseQuote,
                parsed,
                nowMs,
                undefined,
                true,
              );
            }
          }
        } catch (error) {
          this.stats.containedErrors += 1;
          this.logger.warn(`monitor pass contained for trade ${row.id}: ${String(error)}`);
        }
      }

      // Recovery: continue managing registered RECOVERY_MONITORING positions
      // and reconcile states whose trade closed through another path.
      await this.recoverySweep(nowMs);
      // Order-free SHADOW cohort: mark counterfactual lifecycles from the
      // same real quotes (a SHADOW-only deployment has no real cohort).
      await this.markShadowCounterfactuals(nowMs);
      this.stats.monitorPasses += 1;
      this.stats.lastMonitorPassAt = new Date().toISOString();
    } finally {
      this.monitoring = false;
    }
  }

  private isMonitorable(row: MonitoredTradeRow, nowMs: number): boolean {
    const fill = ExactDecimal.tryParse(row.fill_price ?? '');
    const lots = ExactDecimal.tryParse(row.lot_size ?? '');
    const openedAtMs = row.opened_at ? new Date(row.opened_at).getTime() : Number.NaN;
    return Boolean(
      fill &&
      fill.isPositive() &&
      lots &&
      lots.isPositive() &&
      Number.isFinite(openedAtMs) &&
      this.isOpenedAtTrusted(openedAtMs, nowMs),
    );
  }

  /**
   * Open-timestamp sanity against the receipt clock: an opened_at in the
   * future (beyond skew tolerance) cannot be trusted for window arithmetic.
   */
  private isOpenedAtTrusted(openedAtMs: number, nowMs: number): boolean {
    if (!Number.isFinite(openedAtMs)) return false;
    return nowMs - openedAtMs >= -ENGINE_QUOTE_MAX_FUTURE_SKEW_MS;
  }

  private rsePosition(row: MonitoredTradeRow, valuation: VerifiedEngineValuation): RseOpenPosition {
    return {
      tradeId: row.id,
      userId: row.user_id,
      instrument: row.instrument,
      direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
      entryPrice: String(row.fill_price),
      units: valuation.units,
      stopLoss: String(row.stop_loss ?? '0'),
      takeProfit: String(row.take_profit ?? '0'),
      openedAt: new Date(row.opened_at!),
      engineCode: row.engine_code,
      brokerConnectionId: row.broker_connection_id,
    };
  }

  /** ATR(14) over broker-finalized M1 candles (ESE virtual-stop scaling). */
  private async finalizedAtr(
    connectionId: string,
    instrument: string,
    nowMs: number,
  ): Promise<number> {
    const history = await this.finalizedM1History(connectionId, instrument, 15, nowMs);
    return atrFromCandles(history?.rows ?? []);
  }

  /** Micro-APG SHADOW observation for a real RSE position (verified units). */
  private async observeMicroApg(
    row: MonitoredTradeRow,
    valuation: VerifiedEngineValuation,
    quote: BrokerPrice,
    nowMs: number,
  ): Promise<void> {
    if (!this.microApgShadow.enabled()) return;
    const net = valuation.basis.netPnl;
    const seededPeak = String(row.max_favorable_pnl ?? '0');
    const peak = ExactDecimal.parse(net).gt(ExactDecimal.parse(seededPeak)) ? net : seededPeak;
    await this.microApgShadow
      .observe(
        {
          tradeId: row.id,
          userId: row.user_id,
          instrument: row.instrument,
          engineCode: row.engine_code,
          direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
          entryPrice: String(row.fill_price),
          units: valuation.units,
          stopLoss: String(row.stop_loss ?? '0'),
          commission: valuation.costs.commissionOpen,
          swap: valuation.costs.financingEstimate,
          peakNetPnl: peak,
          openedAt: new Date(row.opened_at!),
          cohort: 'LIVE_POSITION',
        },
        {
          accountType: 'DEMO',
          quote: { bid: quote.bid, ask: quote.ask },
          ticks: this.rse.recentTicks(row.user_id, 'DEMO', row.instrument),
          nowMs,
        },
      )
      .catch(() => undefined);
  }

  /** Continue passes for positions already handed off to recovery. */
  private async recoverySweep(nowMs: number): Promise<void> {
    const states = await this.recoveryStates.find({
      where: { state: 'RECOVERY_MONITORING' as never },
      take: 100,
    });
    for (const state of states) {
      try {
        const rows: MonitoredTradeRow[] = await this.dataSource.query(
          `SELECT ${MONITORED_TRADE_COLUMNS}
             FROM trading.trades t
            WHERE t.id = $1`,
          [state.tradeId],
        );
        const row = rows[0];
        // Reconcile: the trade closed (or never opened). A manager-decided
        // close the broker confirmed applies ITS terminal state; anything
        // else closed outside the recovery manager → CLOSED_EXTERNAL.
        if (!row || !(OPEN_LIKE_TRADE_STATUSES as readonly string[]).includes(row.status)) {
          if (await this.recovery.applyPendingTerminalIfTradeClosed(state)) {
            this.stats.recoveryReconciled += 1;
            continue;
          }
          state.state = 'CLOSED_EXTERNAL';
          state.lastRationale = row
            ? `trade reached ${row.status} outside the recovery manager`
            : 'trade row absent — recovery state reconciled';
          state.updatedAt = new Date();
          await this.recoveryStates.save(state);
          this.stats.recoveryReconciled += 1;
          continue;
        }
        if (!this.isMonitorable(row, nowMs)) continue; // nothing to value yet
        const received = await this.freshQuote(
          {
            sessionId: '',
            userId: row.user_id,
            brokerConnectionId: row.broker_connection_id,
            logicalAccountKey: row.logical_account_key,
            brokerId: '',
          },
          row.instrument,
        );
        if (!received) continue;
        const quote = received.price;
        const valuation = await this.valuation.valuePosition({
          userId: row.user_id,
          brokerConnectionId: row.broker_connection_id,
          instrument: row.instrument,
          direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
          entryPrice: row.fill_price,
          lots: row.lot_size,
          bid: quote.bid,
          ask: quote.ask,
          commission: row.commission,
          swap: row.swap,
          accountCurrency: row.account_currency,
          nowMs,
        });
        if (!valuation.verifiable) {
          this.stats.valuationRefusals += 1;
          continue;
        }
        // Decision boundary: valuation awaited I/O — revalidate freshness.
        const sweepQuote = this.quoteStillFreshAtDecision(received);
        if (!sweepQuote) continue;
        const parsed = (await this.engineConfig(row.user_id, state.engine as EngineCode)).parsed;
        await this.handoffToRecovery(
          row,
          valuation,
          sweepQuote,
          parsed,
          nowMs,
          new Date(state.windowElapsedAt),
          false,
        );
        this.stats.recoveryManaged += 1;
      } catch (error) {
        this.stats.containedErrors += 1;
        this.logger.warn(`recovery sweep contained for trade ${state.tradeId}: ${String(error)}`);
      }
    }
  }

  /**
   * Hand a window-elapsed position to the Smart Recovery Manager with
   * COMPLETE facts (re-review P0 "recovery facts"): the verified net, the
   * engine's net target, real spread expansion, real margin headroom and the
   * account-scoped recovery count. Honors `recovery.enabled` (no handoff
   * when the user disabled recovery) and the DEMO-only authority (I5).
   */
  private async handoffToRecovery(
    row: MonitoredTradeRow,
    valuation: VerifiedEngineValuation,
    quote: BrokerPrice,
    parsed: parsedEngineConfig,
    nowMs: number,
    windowElapsedAt?: Date,
    countAsHandoff = true,
  ): Promise<void> {
    if (!parsed.recovery.enabled) {
      this.stats.recoveryDisabledSkips += 1;
      return; // recovery disabled: the engine keeps managing (broker SL/TP protect)
    }
    const openedAtMs = new Date(row.opened_at!).getTime();
    const elapsed =
      windowElapsedAt ?? new Date(openedAtMs + parsed.window.harvestWindowSeconds * 1000);
    const direction = row.direction === 'SELL' ? 'SELL' : 'BUY';
    const targetNet = resolveRseNetTarget(
      parsed.profitTarget,
      {
        tradeId: row.id,
        direction,
        entryPrice: String(row.fill_price),
        units: valuation.units,
        stopLoss: String(row.stop_loss ?? '0'),
        openedAtMs,
      },
      valuation.costs,
    );
    const thesis = await this.assessThesis(row, direction, nowMs);
    const spreadRatio = await this.spreadRatio(row, quote, nowMs);
    const headroom = await this.valuation.assessRiskHeadroom(row.broker_connection_id);

    // Complete RecoveryPositionFacts — no partial object cast: every
    // required field is computed (riskHeadroomOk and spreadRatio were
    // previously missing / fabricated as 1).
    const position: RecoveryManagedPosition = {
      tradeId: row.id,
      userId: row.user_id,
      accountType: 'DEMO',
      logicalAccountKey: row.logical_account_key,
      engine: row.engine_code === 'EXTENDED_SCALPING' ? 'EXTENDED_SCALPING' : 'RAPID_SCALPING',
      instrument: row.instrument,
      openedAtMs,
      windowElapsedAtMs: elapsed.getTime(),
      thesis,
      netPnl: valuation.basis.netPnl,
      targetNet,
      maxAdverseExcursion: String(row.max_adverse_pnl ?? '0'),
      maxFavorableExcursion: String(row.max_favorable_pnl ?? '0'),
      spreadRatio,
      riskHeadroomOk: headroom.ok,
    };
    // Final-review regression 3: admission + capacity are enforced ATOMICALLY
    // inside the manager (account-scope advisory lock, idempotent per trade).
    // The driver no longer pre-counts states (a pre-count could let a new
    // handoff at the cap slip through); it only reports the outcome.
    const limits: RecoveryLimits = {
      maxRecoverySeconds: parsed.recovery.maxRecoverySeconds,
      maxConcurrentRecovery: parsed.recovery.maxConcurrentRecovery,
      currentRecoveryCount: await this.recovery.accountRecoveryCount(position),
    };
    const outcome = await this.recovery.manage(position, limits, nowMs);
    if (outcome === 'CAPACITY_CLOSE_CONFIRMED' || outcome === 'CAPACITY_CLOSE_PENDING') {
      this.stats.recoveryCapacityRefusals += 1;
      return;
    }
    if (countAsHandoff) this.stats.handoffsRegistered += 1;
  }

  /**
   * Causal owning-engine thesis (re-review P0 "recovery facts"): the owning
   * engine's OWN entry policy re-evaluated on current evidence — RSE on the
   * live tick window, ESE on broker-finalized candles. A qualifying signal in
   * the position's direction = STILL_VALID; in the opposite direction =
   * INVALIDATED; none = WEAKENED. Monetary MAE escalation happens inside the
   * recovery core in consistent account-currency units.
   */
  private async assessThesis(
    row: MonitoredTradeRow,
    direction: 'BUY' | 'SELL',
    nowMs: number,
  ): Promise<RecoveryThesisAssessment> {
    try {
      if (row.engine_code === 'RAPID_SCALPING') {
        const ticks = this.rse.recentTicks(row.user_id, 'DEMO', row.instrument);
        const features = computeRseFeatures(ticks, 20_000);
        if (!features) return 'WEAKENED';
        const decision = evaluateRseEntry(features, RSE_ENTRY_POLICY_DEFAULTS, RSE_NEUTRAL_HTF);
        if (decision.outcome === 'NO_TRADE') return 'WEAKENED';
        return decision.direction === direction ? 'STILL_VALID' : 'INVALIDATED';
      }
      const history = await this.finalizedM1History(
        row.broker_connection_id,
        row.instrument,
        15,
        nowMs,
      );
      if (!history) return 'WEAKENED';
      const decision = evaluateEseEntry(
        history.rows.map((c) => ({
          openTimeMs: new Date(c.timestamp).getTime(),
          open: Number(c.open),
          high: Number(c.high),
          low: Number(c.low),
          close: Number(c.close),
          finalized: true,
        })),
      );
      if (decision.outcome === 'NO_TRADE') return 'WEAKENED';
      return decision.direction === direction ? 'STILL_VALID' : 'INVALIDATED';
    } catch {
      return 'WEAKENED';
    }
  }

  /**
   * Spread expansion ratio: current spread vs the median of the recent
   * baseline (RSE: live tick window; ESE: broker-finalized M1 spread_close).
   * Unverifiable baselines report 1 (not blown out) — never a fabricated
   * constant when evidence exists.
   */
  private async spreadRatio(
    row: MonitoredTradeRow,
    quote: BrokerPrice,
    nowMs: number,
  ): Promise<number> {
    const current = Number(quote.ask) - Number(quote.bid);
    if (!Number.isFinite(current) || current <= 0) return 1;
    let baseline: number[] = [];
    if (row.engine_code === 'RAPID_SCALPING') {
      baseline = this.rse
        .recentTicks(row.user_id, 'DEMO', row.instrument)
        .map((t) => t.ask - t.bid)
        .filter((s) => Number.isFinite(s) && s > 0);
    } else {
      const history = await this.finalizedM1History(
        row.broker_connection_id,
        row.instrument,
        15,
        nowMs,
      );
      baseline = (history?.rows ?? [])
        .map((c) => Number(c.spreadClose ?? 'NaN'))
        .filter((s) => Number.isFinite(s) && s > 0);
    }
    if (baseline.length < SPREAD_BASELINE_MIN_SAMPLES) return 1;
    const sorted = [...baseline].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    if (!(median > 0)) return 1;
    return current / median;
  }

  /** Mark open SHADOW counterfactuals from real quotes (order-free cohort). */
  private async markShadowCounterfactuals(nowMs: number): Promise<void> {
    if (
      this.registry.operatingMode('RAPID_SCALPING') !== 'SHADOW' &&
      this.registry.operatingMode('EXTENDED_SCALPING') !== 'SHADOW'
    ) {
      return;
    }
    const sessions = await this.activeEngineSessions();
    for (const session of sessions) {
      try {
        const open = await this.shadowCounterfactual.openRowsForConnection(
          session.brokerConnectionId,
        );
        const byInstrument = new Map<string, EngineShadowCounterfactualEntity[]>();
        for (const row of open) {
          const list = byInstrument.get(row.instrument) ?? [];
          list.push(row);
          byInstrument.set(row.instrument, list);
        }
        for (const [instrument, rows] of byInstrument) {
          const received = await this.freshQuote(session, instrument);
          if (!received) continue;
          // Decision boundary for every counterfactual mark on this quote.
          const quote = this.quoteStillFreshAtDecision(received);
          if (!quote) continue;
          for (const row of rows) {
            const result = await this.shadowCounterfactual.mark(row, quote, nowMs);
            this.stats.counterfactualMarks += 1;
            // The micro-APG observer also sees the counterfactual cohort.
            if (row.engineCode === 'RAPID_SCALPING' && this.microApgShadow.enabled()) {
              await this.microApgShadow
                .observe(
                  {
                    tradeId: row.id,
                    userId: row.userId,
                    instrument: row.instrument,
                    engineCode: 'RAPID_SCALPING',
                    direction: row.direction,
                    entryPrice: row.entryPrice,
                    units: row.units ?? '0',
                    stopLoss: row.stopLoss,
                    commission: '0',
                    swap: '0',
                    peakNetPnl: row.peakNetPnl ?? '0',
                    openedAt: new Date(row.openedAt),
                    cohort: 'COUNTERFACTUAL',
                  },
                  {
                    accountType: 'DEMO',
                    quote: { bid: quote.bid, ask: quote.ask },
                    ticks: this.rse.recentTicks(row.userId, 'DEMO', row.instrument),
                    nowMs,
                  },
                )
                .catch(() => undefined);
            }
            void result;
          }
        }
      } catch (error) {
        this.stats.containedErrors += 1;
        this.logger.warn(
          `shadow counterfactual mark contained for connection ${session.brokerConnectionId}: ${String(error)}`,
        );
      }
    }
  }

  // exposed for specs: RSE entry-policy re-verification helper
  rseThesisFromWindow(
    window: Parameters<typeof computeRseFeatures>[0],
    direction: 'BUY' | 'SELL',
  ): 'STILL_VALID' | 'WEAKENED' | 'INVALIDATED' {
    const features = computeRseFeatures(window, 20_000);
    if (!features) return 'WEAKENED';
    const decision = evaluateRseEntry(features, RSE_ENTRY_POLICY_DEFAULTS, RSE_NEUTRAL_HTF);
    if (decision.outcome === 'NO_TRADE') return 'WEAKENED';
    return decision.direction === direction ? 'STILL_VALID' : 'INVALIDATED';
  }

  /**
   * Requested lot upper bound propagated THROUGH the existing risk sizing
   * (re-review: "both engines request fixed suggestedVolume 0.01"):
   * FIXED_LOTS → the user's fixed lots; RISK_BASED → the broker's proven
   * maximum lot (the Risk Engine's risk budget decides the actual size),
   * or a conservative fallback when the specification is unprovable.
   */
  async requestedLotUpperBound(
    userId: string,
    brokerConnectionId: string,
    instrument: string,
    lotSizing: EngineLotSizingConfig,
  ): Promise<{ lots: number; basis: string }> {
    return this.valuation.requestedLotUpperBound(userId, brokerConnectionId, instrument, lotSizing);
  }
}

/** Simple causal trend over finalized candles (UP/DOWN/NEUTRAL). */
function trendOf(candles: Array<{ open: string; close: string }>): 'UP' | 'DOWN' | 'NEUTRAL' {
  if (candles.length === 0) return 'NEUTRAL';
  const first = Number(candles[0].open);
  const last = Number(candles[candles.length - 1].close);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return 'NEUTRAL';
  const drift = last - first;
  const scale = Math.max(Math.abs(first), 1e-9);
  if (Math.abs(drift) / scale < 0.0002) return 'NEUTRAL';
  return drift > 0 ? 'UP' : 'DOWN';
}

/** ATR(14) over finalized M1 candles (ESE virtual-stop scaling). */
function atrFromCandles(candles: Array<{ high: string; low: string }>): number {
  if (candles.length === 0) return 0;
  const trs = candles.slice(-14).map((c) => Math.abs(Number(c.high) - Number(c.low)));
  const valid = trs.filter((v) => Number.isFinite(v));
  if (valid.length === 0) return 0;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}
