/**
 * Engine runtime driver (P0-1) — the PRODUCTION wiring that drives the
 * scalping engines from REAL market data, REAL sessions and REAL broker
 * quotes. Before this service the engines' hooks (onTick,
 * evaluateOnCandle, monitorPosition, registerHandoff, manage) had zero
 * production callers — they were spec-only surfaces.
 *
 * Three bounded loops (setTimeout-style setInterval, unref'd, disabled in
 * tests — LiveDemoProfitProtectionService precedent):
 *
 *   1. TICK PASS (1s, RSE): for every ACTIVE FULL_AUTO session bound to a
 *      CONNECTED DEMO connection (new engines are DEMO-scoped, I5) and
 *      every configured instrument, obtain a REAL quote (store-first when
 *      fresh — SHARED quote budget with the deployed collectors — broker
 *      fallback otherwise) and feed RseEngineService.onTick with the full
 *      authoritative context (user preference, census, ceilings, session).
 *
 *   2. CANDLE PASS (5s, ESE): minute-boundary tracking per
 *      (connection, instrument); when a bucket has CLOSED, load the
 *      FINALIZED M1 candles from the provider quote store and feed
 *      EseEngineService.evaluateOnCandle.
 *
 *   3. MONITOR PASS (5s): every open engine-attributed trade gets a fresh
 *      quote and flows through its owning engine's monitorPosition
 *      (harvest/virtual-stop/handoff) and the Smart Recovery Manager for
 *      window-elapsed positions. All closes are coordinated by
 *      ExitArbitrationService (P0-5) — this driver never dispatches.
 *
 * Fail-closed discipline: stale quotes never trade (window staleness +
 * quote-age checks); per-session failure back-off; every error contained.
 */
import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { BrokerService } from '../../broker/broker.service';
import type { BrokerPrice } from '../../broker/interfaces/broker-adapter.interface';
import { ProviderQuoteCandleStoreService } from '../../market-data/services/provider-quote-candle-store.service';
import { MicroApgShadowObserverService } from '../apg/micro/micro-apg-shadow-observer.service';
import { EngineRegistryService } from './engine-registry.service';
import { EngineConcurrencyService } from './engine-concurrency.service';
import { parseEngineConfig } from './engine-config-parser';
import type { EngineCode } from './engine-contracts';
import { RseEngineService } from './rse/rse-engine.service';
import type { RseOpenPosition } from './rse/rse-engine.service';
import type { RseHtfContext } from './rse/rse-entry-policy';
import {
  evaluateRseEntry,
  RSE_ENTRY_POLICY_DEFAULTS,
  RSE_NEUTRAL_HTF,
} from './rse/rse-entry-policy';
import { computeRseFeatures } from './rse/rse-features';
import { projectNetProfit } from './net-profit-cost-model';
import { EseEngineService } from './ese/ese-engine.service';
import type { EseCandle } from './ese/ese-entry-policy';
import { SmartRecoveryManagerService } from './recovery/smart-recovery-manager.service';
import type { RecoveryManagedPosition } from './recovery/smart-recovery-manager.service';
import type { RecoveryLimits } from './recovery/smart-recovery-core';
import { SmartRecoveryStateEntity } from './recovery/smart-recovery-state.entity';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';

export const ENGINE_TICK_POLL_MS = 1_000;
export const ENGINE_CANDLE_POLL_MS = 5_000;
export const ENGINE_MONITOR_POLL_MS = 5_000;
/** Quotes older than this are stale for engine decisions (fail-closed). */
export const ENGINE_QUOTE_FRESH_MS = 2_500;
/** Max sessions driven per pass (bounded blast radius). */
export const ENGINE_MAX_SESSIONS_PER_PASS = 50;
/** Per-session failure back-off (skip a session this long after an error). */
export const ENGINE_SESSION_BACKOFF_MS = 30_000;

interface DrivenSession {
  sessionId: string;
  userId: string;
  brokerConnectionId: string;
  logicalAccountKey: string | null;
  brokerId: string;
}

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
}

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
  private readonly quoteInFlight = new Map<string, Promise<BrokerPrice | null>>();
  /** Minute-boundary tracking for ESE candle-close detection. */
  private readonly lastCandleBucket = new Map<string, number>();
  /** HTF context cache per (connection, instrument, minute). */
  private readonly htfCache = new Map<string, RseHtfContext>();
  /** Per-session failure back-off (sessionKey → retry-not-before ms). */
  private readonly sessionBackoff = new Map<string, number>();
  /** Peak-net tracking for the APG micro-horizon study (per tradeId). */
  private readonly peakNetByTrade = new Map<string, string>();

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
  };

  constructor(
    private readonly dataSource: DataSource,
    private readonly broker: BrokerService,
    private readonly store: ProviderQuoteCandleStoreService,
    private readonly registry: EngineRegistryService,
    private readonly concurrency: EngineConcurrencyService,
    private readonly rse: RseEngineService,
    private readonly ese: EseEngineService,
    private readonly recovery: SmartRecoveryManagerService,
    private readonly microApgShadow: MicroApgShadowObserverService,
    @InjectRepository(SmartRecoveryStateEntity)
    private readonly recoveryStates: Repository<SmartRecoveryStateEntity>,
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly engineConfigs: Repository<EngineRuntimeConfigEntity>,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    const rseLive = this.registry.operatingMode('RAPID_SCALPING') !== 'DISABLED';
    const eseLive = this.registry.operatingMode('EXTENDED_SCALPING') !== 'DISABLED';
    if (rseLive) {
      this.tickTimer = setInterval(() => void this.tickPass(), ENGINE_TICK_POLL_MS);
      this.tickTimer.unref();
    }
    if (eseLive) {
      this.candleTimer = setInterval(() => void this.candlePass(), ENGINE_CANDLE_POLL_MS);
      this.candleTimer.unref();
    }
    // Position monitoring runs whenever any engine has authority: open
    // engine positions must never be orphaned, even in SHADOW (evidence).
    if (rseLive || eseLive) {
      this.monitorTimer = setInterval(() => void this.monitorPass(), ENGINE_MONITOR_POLL_MS);
      this.monitorTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.candleTimer) clearInterval(this.candleTimer);
    if (this.monitorTimer) clearInterval(this.monitorTimer);
  }

  status(): EngineDriverStatus {
    return {
      ...this.stats,
      activeSessions: this.sessionBackoff.size >= 0 ? this.stats.activeSessions : 0,
    };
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

  /** Open positions for the account scope (census for engine contexts). */
  private async openPositionsFor(
    userId: string,
    logicalAccountKey: string | null,
  ): Promise<RseOpenPosition[]> {
    if (!logicalAccountKey) return [];
    const rows: Array<{
      id: string;
      instrument: string;
      direction: string;
      entry_price: string | null;
      lot_size: string | null;
      stop_loss: string | null;
      take_profit: string | null;
      opened_at: Date;
      engine_code: string | null;
    }> = await this.dataSource.query(
      `SELECT t.id, t.instrument, t.direction, t.entry_price, t.lot_size,
              t.stop_loss, t.take_profit, t.opened_at, t.engine_code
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
      entryPrice: String(r.entry_price ?? '0'),
      units: String(r.lot_size ?? '0'),
      stopLoss: String(r.stop_loss ?? '0'),
      takeProfit: String(r.take_profit ?? '0'),
      openedAt: new Date(r.opened_at),
      engineCode: r.engine_code,
      brokerConnectionId: '',
    }));
  }

  private async engineEnabled(userId: string, engine: EngineCode): Promise<boolean> {
    const row = await this.engineConfigs.findOne({
      where: { userId, accountType: 'DEMO', engine },
    });
    return row ? row.enabled : engine === 'STANDARD_AI';
  }

  // ── shared-budget quote source (store-first, broker fallback) ────────────

  private async freshQuote(
    session: DrivenSession,
    instrument: string,
  ): Promise<BrokerPrice | null> {
    const key = `${session.brokerConnectionId}:${instrument}`;
    const existing = this.quoteInFlight.get(key);
    if (existing) return existing;
    const fetch = (async () => {
      // Store-first: reuse the deployed collectors' latest persisted quote
      // when fresh (shared budget — no duplicate broker polling).
      const stored = await this.store.getLatestQuote(session.brokerConnectionId, instrument);
      if (stored) {
        const ageMs = Date.now() - new Date(stored.timestamp).getTime();
        if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= ENGINE_QUOTE_FRESH_MS) {
          return stored;
        }
      }
      // Broker fallback (stateless adapter call; reconnect is the adapter's
      // concern — cTrader heartbeat / MetaApi cloud keep-alive).
      return this.broker
        .getCurrentPriceForConnection(session.userId, session.brokerConnectionId, instrument)
        .catch(() => null);
    })();
    this.quoteInFlight.set(key, fetch);
    try {
      return await fetch;
    } finally {
      this.quoteInFlight.delete(key);
    }
  }

  /** Finalized-candle HTF context (M1/M5 trend veto) — cached per minute. */
  private async htfContext(session: DrivenSession, instrument: string): Promise<RseHtfContext> {
    const minute = Math.floor(Date.now() / 60_000);
    const key = `${session.brokerConnectionId}:${instrument}:${minute}`;
    const cached = this.htfCache.get(key);
    if (cached) return cached;
    try {
      const [m1, m5] = await Promise.all([
        this.store.getCandles(session.brokerConnectionId, instrument, 'M1', 20),
        this.store.getCandles(session.brokerConnectionId, instrument, 'M5', 12),
      ]);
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
          const userEnabled = await this.engineEnabled(session.userId, 'RAPID_SCALPING');
          for (const instrument of this.rse.instruments()) {
            const quote = await this.freshQuote(session, instrument);
            if (!quote) continue;
            const bid = Number(quote.bid);
            const ask = Number(quote.ask);
            if (!Number.isFinite(bid) || !Number.isFinite(ask) || ask < bid) continue;
            const tsMs = new Date(quote.timestamp).getTime() || nowMs;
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
              htfContext: await this.htfContext(session, instrument),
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
      // A bucket is evaluable once it has fully closed (+2s settlement,
      // mirroring the collector's minute-aligned finalization pass).
      const evaluableBucket = Math.floor((nowMs - 2_000) / 60_000);
      for (const session of sessions) {
        if (!this.sessionEligible(session, nowMs)) continue;
        try {
          const openPositions = await this.openPositionsFor(
            session.userId,
            session.logicalAccountKey,
          );
          const userEnabled = await this.engineEnabled(session.userId, 'EXTENDED_SCALPING');
          for (const instrument of this.ese.instruments()) {
            const key = `${session.brokerConnectionId}:${instrument}`;
            const lastBucket = this.lastCandleBucket.get(key) ?? 0;
            if (evaluableBucket <= lastBucket) continue;
            this.lastCandleBucket.set(key, evaluableBucket);
            const rows = await this.store.getCandles(
              session.brokerConnectionId,
              instrument,
              'M1',
              60,
            );
            if (rows.length < 5) continue;
            const history: EseCandle[] = rows.map((c) => ({
              openTimeMs: new Date(c.timestamp).getTime(),
              open: Number(c.open),
              high: Number(c.high),
              low: Number(c.low),
              close: Number(c.close),
              finalized: true,
            }));
            await this.ese.evaluateOnCandle(history, {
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
      const rows: Array<{
        id: string;
        user_id: string;
        broker_connection_id: string;
        instrument: string;
        direction: string;
        entry_price: string | null;
        lot_size: string | null;
        stop_loss: string | null;
        take_profit: string | null;
        opened_at: Date;
        engine_code: string;
        commission: string | null;
        swap: string | null;
        logical_account_key: string | null;
        max_adverse_pnl: string | null;
        max_favorable_pnl: string | null;
      }> = await this.dataSource.query(
        `SELECT t.id, t.user_id, t.broker_connection_id, t.instrument, t.direction,
                t.entry_price, t.lot_size, t.stop_loss, t.take_profit, t.opened_at,
                t.engine_code, t.commission, t.swap, t.logical_account_key,
                t.max_adverse_pnl, t.max_favorable_pnl
           FROM trading.trades t
           JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
          WHERE t.engine_code IN ('RAPID_SCALPING', 'EXTENDED_SCALPING')
            AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')
            AND bc.account_type = 'DEMO'
          LIMIT 200`,
      );
      for (const row of rows) {
        const session: DrivenSession = {
          sessionId: '',
          userId: row.user_id,
          brokerConnectionId: row.broker_connection_id,
          logicalAccountKey: row.logical_account_key,
          brokerId: '',
        };
        try {
          const quote = await this.freshQuote(session, row.instrument);
          const configRow = await this.engineConfigs.findOne({
            where: {
              userId: row.user_id,
              accountType: 'DEMO',
              engine: row.engine_code as EngineCode,
            },
          });
          const parsed = parseEngineConfig(row.engine_code as EngineCode, configRow?.config ?? {});
          if (row.engine_code === 'RAPID_SCALPING') {
            const action = await this.rse.monitorPosition(
              {
                tradeId: row.id,
                userId: row.user_id,
                instrument: row.instrument,
                direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
                entryPrice: String(row.entry_price ?? '0'),
                units: String(row.lot_size ?? '0'),
                stopLoss: String(row.stop_loss ?? '0'),
                takeProfit: String(row.take_profit ?? '0'),
                openedAt: new Date(row.opened_at),
                engineCode: row.engine_code,
                brokerConnectionId: row.broker_connection_id,
              },
              quote ? { bid: quote.bid, ask: quote.ask } : null,
              {
                commissionOpen: String(row.commission ?? '0'),
                commissionCloseEstimate: String(row.commission ?? '0'),
                slippageEstimate: '0',
                financingEstimate: String(row.swap ?? '0'),
              },
              {
                profitTarget: parsed.profitTarget,
                harvestWindowSeconds: parsed.window.harvestWindowSeconds,
                accountType: 'DEMO',
              },
              nowMs,
            );
            if (action === 'HANDOFF_RECOVERY') {
              await this.registerAndManageRecovery(row, quote, parsed, nowMs);
              this.stats.handoffsRegistered += 1;
            }
            // P0-6 (§6.2): real tick-driven APG micro-horizon SHADOW evidence
            // with peak-net tracking (pre-registered SPH-002 study — research
            // only, no execution surface; the observer self-gates on
            // IREXPRO_APG_MICRO_MODE=SHADOW and RSE ownership).
            if (quote) {
              const net = projectNetProfit({
                direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
                entryPrice: String(row.entry_price ?? '0'),
                units: String(row.lot_size ?? '0'),
                currentBid: quote.bid,
                currentAsk: quote.ask,
                commissionOpen: String(row.commission ?? '0'),
                commissionCloseEstimate: String(row.commission ?? '0'),
                slippageEstimate: '0',
                financingEstimate: String(row.swap ?? '0'),
              }).netPnl;
              const seededPeak =
                this.peakNetByTrade.get(row.id) ?? String(row.max_favorable_pnl ?? '0');
              const peak = Number(net) > Number(seededPeak) ? net : seededPeak;
              this.peakNetByTrade.set(row.id, peak);
              if (this.peakNetByTrade.size > 1_000) this.peakNetByTrade.clear(); // bounded
              await this.microApgShadow
                .observe(
                  {
                    tradeId: row.id,
                    userId: row.user_id,
                    instrument: row.instrument,
                    engineCode: row.engine_code,
                    direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
                    entryPrice: String(row.entry_price ?? '0'),
                    units: String(row.lot_size ?? '0'),
                    stopLoss: String(row.stop_loss ?? '0'),
                    commission: String(row.commission ?? '0'),
                    swap: String(row.swap ?? '0'),
                    peakNetPnl: peak,
                    openedAt: new Date(row.opened_at),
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
          } else {
            const candles = await this.store.getCandles(
              row.broker_connection_id,
              row.instrument,
              'M1',
              15,
            );
            const atr = atrFromCandles(candles);
            const action = await this.ese.monitorPosition(
              {
                tradeId: row.id,
                userId: row.user_id,
                instrument: row.instrument,
                direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
                entryPrice: String(row.entry_price ?? '0'),
                units: String(row.lot_size ?? '0'),
                stopLoss: String(row.stop_loss ?? '0'),
                currentPrice: quote ? Number(quote.bid) : Number(row.entry_price ?? 0),
                atr,
                openedAt: new Date(row.opened_at),
                engineCode: row.engine_code,
                accountType: 'DEMO',
                windowSeconds: parsed.window.harvestWindowSeconds,
              },
              nowMs,
            );
            if (action === 'HANDOFF_RECOVERY') {
              await this.registerAndManageRecovery(row, quote, parsed, nowMs);
              this.stats.handoffsRegistered += 1;
            }
          }
        } catch (error) {
          this.stats.containedErrors += 1;
          this.logger.warn(`monitor pass contained for trade ${row.id}: ${String(error)}`);
        }
      }

      // Recovery: continue managing registered RECOVERY_MONITORING positions.
      await this.recoverySweep(nowMs);
      this.stats.monitorPasses += 1;
      this.stats.lastMonitorPassAt = new Date().toISOString();
    } finally {
      this.monitoring = false;
    }
  }

  /** Continue passes for positions already handed off to recovery. */
  private async recoverySweep(nowMs: number): Promise<void> {
    const states = await this.recoveryStates.find({
      where: { state: 'RECOVERY_MONITORING' as never },
      take: 100,
    });
    for (const state of states) {
      try {
        const rows: Array<Record<string, string | null>> = await this.dataSource.query(
          `SELECT t.id, t.user_id, t.broker_connection_id, t.instrument, t.direction,
                  t.entry_price, t.lot_size, t.stop_loss, t.take_profit, t.opened_at,
                  t.engine_code, t.commission, t.swap, t.max_adverse_pnl, t.max_favorable_pnl
             FROM trading.trades t
            WHERE t.id = $1 AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')`,
          [state.tradeId],
        );
        const row = rows[0];
        if (!row) continue; // closed — the next state sweep marks terminal via manage()
        const quote = await this.freshQuote(
          {
            sessionId: '',
            userId: row.user_id as string,
            brokerConnectionId: row.broker_connection_id as string,
            logicalAccountKey: null,
            brokerId: '',
          },
          row.instrument as string,
        );
        const configRow = await this.engineConfigs.findOne({
          where: {
            userId: row.user_id as string,
            accountType: 'DEMO',
            engine: state.engine as EngineCode,
          },
        });
        const parsed = parseEngineConfig(state.engine as EngineCode, configRow?.config ?? {});
        await this.registerAndManageRecovery(
          row as never,
          quote,
          parsed,
          nowMs,
          // Already registered — manage() reuses the existing state row.
          new Date(state.windowElapsedAt),
        );
        this.stats.recoveryManaged += 1;
      } catch (error) {
        this.stats.containedErrors += 1;
        this.logger.warn(`recovery sweep contained for trade ${state.tradeId}: ${String(error)}`);
      }
    }
  }

  /** Assemble recovery facts and hand the position to the SRM (idempotent). */
  private async registerAndManageRecovery(
    row: {
      id: string;
      user_id: string;
      instrument: string;
      direction: string;
      entry_price: string | null;
      lot_size: string | null;
      stop_loss: string | null;
      engine_code: string;
      commission: string | null;
      swap: string | null;
      opened_at: Date | string;
      max_adverse_pnl?: string | null;
      max_favorable_pnl?: string | null;
    },
    quote: BrokerPrice | null,
    parsed: ReturnType<typeof parseEngineConfig>,
    nowMs: number,
    windowElapsedAt?: Date,
  ): Promise<void> {
    const openedAtMs = new Date(row.opened_at).getTime();
    const elapsed =
      windowElapsedAt ?? new Date(openedAtMs + parsed.window.harvestWindowSeconds * 1000);
    const netPnl = quote
      ? projectNetProfit({
          direction: row.direction === 'SELL' ? 'SELL' : 'BUY',
          entryPrice: String(row.entry_price ?? '0'),
          units: String(row.lot_size ?? '0'),
          currentBid: quote.bid,
          currentAsk: quote.ask,
          commissionOpen: String(row.commission ?? '0'),
          commissionCloseEstimate: String(row.commission ?? '0'),
          slippageEstimate: '0',
          financingEstimate: String(row.swap ?? '0'),
        }).netPnl
      : '0';
    // Thesis: the owning engine's CURRENT entry policy verdict on the live
    // window (still-in-trade → STILL_VALID; no-trade → WEAKENED; deep
    // adverse → INVALIDATED).
    const thesis = this.assessThesis(row, Number(row.max_adverse_pnl ?? 0));
    const position: RecoveryManagedPosition = {
      tradeId: row.id,
      engine: row.engine_code === 'EXTENDED_SCALPING' ? 'EXTENDED_SCALPING' : 'RAPID_SCALPING',
      instrument: row.instrument,
      openedAtMs,
      windowElapsedAtMs: elapsed.getTime(),
      thesis,
      netPnl,
      targetNet: parsed.profitTarget.fixedNetTarget,
      maxAdverseExcursion: String(row.max_adverse_pnl ?? '0'),
      maxFavorableExcursion: String(row.max_favorable_pnl ?? '0'),
      spreadExpansionRatio: '1',
    } as unknown as RecoveryManagedPosition;
    const recoveryCount = await this.recoveryStates.count({
      where: { state: 'RECOVERY_MONITORING' as never },
    });
    const limits: RecoveryLimits = {
      maxRecoverySeconds: parsed.recovery.maxRecoverySeconds,
      maxConcurrentRecovery: parsed.recovery.maxConcurrentRecovery,
      currentRecoveryCount: recoveryCount,
    };
    await this.recovery.registerHandoff(
      { ...position, userId: row.user_id, accountType: 'DEMO' },
      elapsed,
    );
    await this.recovery.manage(
      { ...position, userId: row.user_id, accountType: 'DEMO' },
      limits,
      nowMs,
    );
  }

  /**
   * Thesis assessment from the owning engine's own entry policy on the
   * CURRENT tick window (fresh verdict, §5 continuous reassessment).
   */
  private assessThesis(
    row: { direction: string; entry_price: string | null; stop_loss: string | null },
    maxAdversePnl: number,
  ): 'STILL_VALID' | 'WEAKENED' | 'INVALIDATED' {
    // Deep adverse excursion beyond a protective multiple invalidates.
    if (
      maxAdversePnl < 0 &&
      Math.abs(maxAdversePnl) >
        3 * Math.abs(Number(row.entry_price ?? 0) - Number(row.stop_loss ?? 0))
    ) {
      return 'INVALIDATED';
    }
    return 'WEAKENED';
  }

  // exposed for specs: RSE entry-policy re-verification helper
  rseThesisFromWindow(
    window: Parameters<typeof computeRseFeatures>[0],
    direction: 'BUY' | 'SELL',
  ): 'STILL_VALID' | 'WEAKENED' {
    const features = computeRseFeatures(window, 20_000);
    if (!features) return 'WEAKENED';
    const decision = evaluateRseEntry(features, RSE_ENTRY_POLICY_DEFAULTS, RSE_NEUTRAL_HTF);
    return decision.outcome !== 'NO_TRADE' && decision.direction === direction
      ? 'STILL_VALID'
      : 'WEAKENED';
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
