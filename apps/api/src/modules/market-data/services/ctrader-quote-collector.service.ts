import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
  Inject,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import type { OHLCV } from '../../broker/interfaces/broker-adapter.interface';
import { BrokerMode } from '../../broker/interfaces/broker-adapter.interface';
import { BrokerAuthorizationStatus } from '../../broker/authorization/broker-authorization-status';
import type { BrokerConnection } from '../../broker/entities/broker-connection.entity';
import { BrokerService } from '../../broker/broker.service';
import { BrokerConnectionStatus } from '../../broker/interfaces/broker-adapter.interface';
import { CTRADER_FAMILY_BROKER_IDS } from '../../broker/registry/broker-catalog';
import { DEMO_SIX_PAIR_ENTRY_INSTRUMENTS_V2 } from '../../ai/demo-focused-instruments';
import { isFxWeeklySessionOpen } from '../utils/fx-weekly-session';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../../execution/runtime-handover/order-runtime-operation.service';
import { ProviderQuoteCandleStoreService } from './provider-quote-candle-store.service';

const DEFAULT_INTERVAL_MS = 15_000;
const BROKER_SOURCE_RESOLVE_INTERVAL_MS = 15_000;
const MIN_INTERVAL_MS = 10_000;
const MAX_INTERVAL_MS = 300_000;
const DEFAULT_LIVE_QUOTE_INTERVAL_MS = 1_000;
const MIN_LIVE_QUOTE_INTERVAL_MS = 500;
const MAX_LIVE_QUOTE_INTERVAL_MS = 10_000;
const EXECUTION_SPREAD_MAX_AGE_MS = 5 * 60_000;
const MAX_PROVIDER_CLOCK_AHEAD_MS = 5_000;
const DEFAULT_INSTRUMENTS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF'];
const M1_WARM_TARGET = 600;
const M1_REFRESH_COUNT = 60;
const CONTEXT_REFRESH_COUNT = 40;
// The research context requires 150 closed native M5 bars. Request a small
// extra margin for a provider's forming bar; never increase request frequency.
const M5_CONTEXT_RECOVERY_COUNT = 160;
const M5_CONTEXT_REQUIRED_BARS = 150;
const M5_CONTEXT_RECOVERY_COOLDOWN_MS = 15 * 60_000;
const M1_REQUESTS_PER_CYCLE = 3;
/** IREX telemetry recovery (2026-12-30): minute-aligned post-close M1
 * refresh for instruments with OPEN positions.
 *
 * The 15-second rotation serves only 3 of 6 instruments per cycle, so a
 * just-closed M1 bar lands in the store 20-64s after its close — beyond the
 * frozen F6B/C15 20-second decision-mark window, which is exactly why the
 * 2026-12-29 incident observations were recorded UNPRICED (null
 * execution-price proxies) and why ATI had too few closed post-entry bars
 * to decide. This pass refreshes M1 shortly after each minute boundary for
 * instruments with OPEN positions, bound to each position's OWN broker
 * connection (simultaneous DEMO and LIVE positions each receive candles
 * under their own connection id; DEMO candles are never borrowed for LIVE).
 * The 20s freshness rule itself stays untouched: marks are still refused
 * (and terminals recorded unpriced) whenever a contemporaneous broker mark
 * is unavailable. Bounded: <= 2 connections and <= 8 instruments per
 * connection per minute, deduplicated against the durable store, only
 * while positions are open, and never outside the FX weekly session.
 *
 * SCOPE LIMITATION (architect review finding 5, disclosed deliberately):
 * the pass selects positions OPENED within the last 6 hours
 * (MINUTE_ALIGNED_POSITION_WINDOW). An ATI/APG-observed position CAN
 * outlive that window; after 6 hours it is no longer served by this pass
 * and its connections fall back to the legacy 15-second rotation coverage
 * (which serves only the resolved collection connection). The bound exists
 * to keep the shared per-connection request budget finite; it is not a
 * promise of minute-aligned refresh for every open position. */
const MINUTE_ALIGNED_M1_LAG_MS = 2_000;
const MINUTE_ALIGNED_MAX_INSTRUMENTS = 8;
const MINUTE_ALIGNED_MAX_CONNECTIONS = 2;
const MINUTE_ALIGNED_POSITION_WINDOW = '6 hours';
// Keep the exact 3 M1 + 1 provider-native context history requests per
// 15-second cycle. Maintain M5 and M15's existing 6/16 share each, but
// prioritize H1's newly completed hourly context: three H1 slots and one H4
// slot in 16 cycles (previously two H1 and two H4). With six pairs this
// refreshes every pair's H1 at most every 32 slots (~8m by default) instead
// of 48 (~12m), while H4 still refreshes every 96 slots (~24m), well inside
// its four-hour completed-bar horizon. Never synthesize missing broker bars.
// The one-context-request limit still protects cTrader Open API rate limits.
const CONTEXT_REFRESH_ROTATION = [
  'M5',
  'M15',
  'M5',
  'M15',
  'M5',
  'M15',
  'H1',
  'H1',
  'M5',
  'M15',
  'M5',
  'M15',
  'M5',
  'M15',
  'H1',
  'H4',
] as const;

/**
 * Exact-binding cTrader market-data collector for the M1 tactical PAPER sleeve.
 *
 * Execution remains bound to the configured PAPER connection. This service is
 * read-only against the separately configured cTrader connection and writes
 * broker-native evidence under that source connection id. M1 is retained at
 * broker-native minute granularity while M5/M15/H1/H4 are also warmed directly;
 * this preserves cTrader no-tick semantics without fabricating aggregate bars.
 *
 * Historical trendbars intentionally contain NO invented bid/ask spread. Live
 * cTrader quotes must independently build the positive-spread evidence required
 * by M1 governance before PAPER execution can be admitted.
 */
@Injectable()
export class CTraderQuoteCollectorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CTraderQuoteCollectorService.name);
  private timer: NodeJS.Timeout | null = null;
  private liveQuoteTimer: NodeJS.Timeout | null = null;
  private minuteTimer: NodeJS.Timeout | null = null;
  private running = false;
  private liveQuoteRunning = false;
  private minuteRunning = false;
  private stopping = false;
  private m1RotationOffset = 0;
  private historyCycleCount = 0;
  private contextRotationOffset = 0;
  private readonly contextInstrumentOffsets = {
    M5: 0,
    M15: 0,
    H1: 0,
    H4: 0,
  };
  // Dedicated per-timeframe fair-share cursors: prioritize the three DEMO
  // entry pairs but never starve the other three broker-native research pairs.
  // Only active for the exact 3+3 instrument cohort, not arbitrary broker
  // configurations or another user's custom instrument set.
  private readonly contextGroupCount = { M5: 0, M15: 0, H1: 0, H4: 0 };
  private readonly focusedContextOffsets = { M5: 0, M15: 0, H1: 0, H4: 0 };
  private readonly researchContextOffsets = { M5: 0, M15: 0, H1: 0, H4: 0 };
  private readonly warnedAt = new Map<string, number>();
  private readonly contextRecoveryAttemptAt = new Map<string, number>();
  /** Last completed broker-native history persistence, not just request initiation. */
  private readonly lastSuccessfulCollectAt = new Map<string, string>();
  private readonly historicalRefreshFailures = new Map<string, number>();
  /** Read-only provenance: a successful request can still return old candles. */
  private readonly latestBrokerClosedBarAt = new Map<string, string>();
  private readonly staleHistoricalResponses = new Map<string, number>();
  private readonly managedMinuteByAccount = new Map<string, number>();
  private sourceResolution: { connectionId: string; resolvedAtMs: number } | null = null;
  private contextWarmupQueue: Array<{
    instrument: string;
    timeframe: (typeof CONTEXT_REFRESH_ROTATION)[number];
  }> = [];

  getHistoricalCollectionStatus(): {
    lastSuccessfulCollectAt: Record<string, string>;
    historicalRefreshFailures: Record<string, number>;
    latestBrokerClosedBarAt: Record<string, string>;
    staleHistoricalResponses: Record<string, number>;
  } {
    return {
      lastSuccessfulCollectAt: Object.fromEntries(this.lastSuccessfulCollectAt),
      historicalRefreshFailures: Object.fromEntries(this.historicalRefreshFailures),
      latestBrokerClosedBarAt: Object.fromEntries(this.latestBrokerClosedBarAt),
      staleHistoricalResponses: Object.fromEntries(this.staleHistoricalResponses),
    };
  }

  private recordContextFreshness(
    connectionId: string,
    instrument: string,
    timeframe: 'M1' | (typeof CONTEXT_REFRESH_ROTATION)[number],
    rows: OHLCV[],
    now: Date,
    timeframeMinutes: number,
  ): void {
    const key = `${instrument}:${timeframe}`;
    const newestMs = Math.max(...rows.map((row) => new Date(row.timestamp).getTime()));
    if (!Number.isFinite(newestMs)) return;
    this.latestBrokerClosedBarAt.set(key, new Date(newestMs).toISOString());
    // No synthetic candles or bypass: old provider history remains old even
    // when the HTTP/OpenAPI request itself successfully completed.
    const stale = now.getTime() - newestMs > 2 * timeframeMinutes * 60_000;
    if (!stale) {
      this.staleHistoricalResponses.delete(key);
      return;
    }
    this.staleHistoricalResponses.set(key, (this.staleHistoricalResponses.get(key) ?? 0) + 1);
    this.warnThrottled(
      `${connectionId}:${key}:stale-provider-history`,
      `cTrader broker-native ${timeframe} returned stale closed history ` +
        `connection=${connectionId} instrument=${instrument} ` +
        `latestClosedBar=${new Date(newestMs).toISOString()} ` +
        `ageMinutes=${Math.floor((now.getTime() - newestMs) / 60_000)}; ` +
        'M1/M5/M15 readiness remains fail-closed.',
    );
  }

  private collectHistorySucceeded(instrument: string, timeframe: string, now: Date): void {
    const key = `${instrument}:${timeframe}`;
    this.lastSuccessfulCollectAt.set(key, now.toISOString());
    this.historicalRefreshFailures.delete(key);
  }

  private collectHistoryFailed(instrument: string, timeframe: string): void {
    const key = `${instrument}:${timeframe}`;
    this.historicalRefreshFailures.set(key, (this.historicalRefreshFailures.get(key) ?? 0) + 1);
  }

  constructor(
    private readonly config: ConfigService,
    private readonly brokerService: BrokerService,
    private readonly store: ProviderQuoteCandleStoreService,
    @Optional() @InjectDataSource() private readonly dataSource?: DataSource,
    @Optional()
    @Inject(ORDER_RUNTIME_OPERATIONS)
    private readonly operations?: OrderRuntimeOperationService,
  ) {}

  onModuleInit(): void {
    if (this.operations || process.env.NODE_ENV === 'test' || !this.enabled()) return;
    const intervalMs = this.intervalMs();
    const liveQuoteIntervalMs = this.liveQuoteIntervalMs();
    this.stopping = false;
    this.logger.log(
      `cTrader broker-native M1 collection enabled historyInterval=${intervalMs}ms ` +
        `liveQuoteInterval=${liveQuoteIntervalMs}ms source=${this.sourceConnectionId()} ` +
        `instruments=${this.instruments().join(',')}`,
    );
    this.schedule(intervalMs, 3_000);
    this.scheduleLiveQuotes(liveQuoteIntervalMs, 250);
    this.scheduleMinuteAlignedM1();
  }

  onModuleDestroy(): void {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.liveQuoteTimer) clearTimeout(this.liveQuoteTimer);
    if (this.minuteTimer) clearTimeout(this.minuteTimer);
    this.timer = null;
    this.liveQuoteTimer = null;
    this.minuteTimer = null;
  }

  getManagedCycles() {
    if (!this.operations) throw Error('Managed cTrader collection unavailable');
    return {
      history: {
        intervalMs: this.intervalMs(),
        minimumDelayMs: 1000,
        run: () => this.collectOnce(),
      },
      quotes: {
        intervalMs: this.liveQuoteIntervalMs(),
        minimumDelayMs: 100,
        run: () => this.collectLiveQuotesOnce(),
      },
      minute: { intervalMs: 1000, run: () => this.collectMinuteBoundaryOnce(new Date()) },
    };
  }
  private async runOwnedCollection(connectionId: string, run: () => Promise<void>): Promise<void> {
    if (!this.operations) {
      await run();
      return;
    }
    if (!(await this.operations.canRunAccount(connectionId))) return;
    await this.operations.withAccountWork(connectionId, run);
  }
  async collectOnce(now = new Date()): Promise<void> {
    if (this.running || !this.enabled() || !isFxWeeklySessionOpen(now)) return;
    const userId = this.userId();
    if (!userId) return;

    this.running = true;
    const connectionId = await this.resolveCollectionConnectionId(userId);
    if (!connectionId) {
      this.running = false;
      return;
    }
    try {
      await this.runOwnedCollection(connectionId, async () => {
        const connection = await this.brokerService.findConnectionById(connectionId, userId);
        if (!CTRADER_FAMILY_BROKER_IDS.includes(connection.brokerId)) {
          this.warnThrottled(
            `${connectionId}:wrong-provider`,
            `Configured M1 source ${connectionId} is ${connection.brokerId}, not a cTrader-family broker; collection is fail-closed.`,
          );
          return;
        }
        if (connection.status !== BrokerConnectionStatus.CONNECTED) {
          this.warnThrottled(
            `${connectionId}:not-connected`,
            `Configured cTrader M1 source ${connectionId} is ${connection.status}; collection is paused.`,
          );
          return;
        }

        if (!this.liveSourceIsAllowed(connection)) return;

        // Execution-grade bid/ask evidence has priority over historical backfill.
        // A slow/rate-limited OHLCV request must never starve fresh quote samples
        // used by M1 readiness, cross-currency sizing and final risk validation.
        // Quote and history lanes must not block each other's progress. The
        // dedicated live-quote loop remains independently active as well.
        await Promise.all([
          this.sampleLiveSpreads(userId, connectionId),
          this.refreshHistoricalSlice(userId, connectionId, now),
        ]);
      });
    } catch (error) {
      this.warnThrottled(
        `${connectionId}:binding`,
        `cTrader M1 source binding is unavailable: ${(error as Error).message}`,
      );
    } finally {
      this.running = false;
    }
  }

  async collectLiveQuotesOnce(now = new Date()): Promise<void> {
    if (this.liveQuoteRunning || !this.enabled() || !isFxWeeklySessionOpen(now)) return;
    const userId = this.userId();
    if (!userId) return;

    this.liveQuoteRunning = true;
    const connectionId = await this.resolveCollectionConnectionId(userId);
    if (!connectionId) {
      this.liveQuoteRunning = false;
      return;
    }
    try {
      await this.runOwnedCollection(connectionId, async () => {
        const connection = await this.brokerService.findConnectionById(connectionId, userId);
        if (!CTRADER_FAMILY_BROKER_IDS.includes(connection.brokerId)) return;
        if (connection.status !== BrokerConnectionStatus.CONNECTED) return;
        if (!this.liveSourceIsAllowed(connection)) return;
        await this.sampleLiveSpreads(userId, connectionId);
      });
    } catch (error) {
      this.warnThrottled(
        `${connectionId}:live-quote`,
        `cTrader live quote sampling deferred connection=${connectionId}: ${(error as Error).message}`,
      );
    } finally {
      this.liveQuoteRunning = false;
    }
  }

  /** Self-rescheduling minute-aligned M1 pass (see MINUTE_ALIGNED comment). */
  private scheduleMinuteAlignedM1(): void {
    if (this.stopping || !this.enabled()) return;
    const nowMs = Date.now();
    const nextBoundary = Math.ceil(nowMs / 60_000) * 60_000 + MINUTE_ALIGNED_M1_LAG_MS;
    const delay = Math.max(250, nextBoundary - nowMs);
    this.minuteTimer = setTimeout(() => {
      void this.collectMinuteBoundaryOnce(new Date());
      this.scheduleMinuteAlignedM1();
    }, delay);
    this.minuteTimer.unref?.();
  }

  /**
   * One bounded minute-aligned M1 pass. Candles are fetched per OPEN
   * position's OWN broker connection, so simultaneous DEMO and LIVE
   * positions each get candles under their own connection id (the observers
   * — APG/C15, ATI, F6B — read by the position's connection id). The
   * resolved collection connection is served first; at most
   * MINUTE_ALIGNED_MAX_CONNECTIONS connections and
   * MINUTE_ALIGNED_MAX_INSTRUMENTS instruments per connection are refreshed
   * per minute, sequential per connection to stay within the per-connection
   * cTrader historical rate budget shared with the 15-second rotation.
   */
  async collectMinuteBoundaryOnce(now: Date): Promise<void> {
    if (this.minuteRunning || !this.enabled() || !isFxWeeklySessionOpen(now)) return;
    const bucket = Math.floor(now.getTime() / 60000);
    if (this.operations && now.getTime() % 60000 < MINUTE_ALIGNED_M1_LAG_MS) return;
    const userId = this.userId();
    if (!userId) return;
    this.minuteRunning = true;
    try {
      const preferredConnectionId = await this.resolveCollectionConnectionId(userId);
      const connections = await this.observedPositionConnections(userId, preferredConnectionId);
      if (connections.length === 0) return;
      const justClosedBucket = new Date(Math.floor(now.getTime() / 60_000) * 60_000 - 60_000);
      for (const connectionId of connections) {
        try {
          if (this.operations && this.managedMinuteByAccount.get(connectionId) === bucket) continue;
          await this.runOwnedCollection(connectionId, async () => {
            if (this.operations) {
              for (const [key, value] of this.managedMinuteByAccount)
                if (value < bucket - 1) this.managedMinuteByAccount.delete(key);
              this.managedMinuteByAccount.set(connectionId, bucket);
            }
            const connection = await this.brokerService.findConnectionById(connectionId, userId);
            if (!CTRADER_FAMILY_BROKER_IDS.includes(connection.brokerId)) return;
            if (connection.status !== BrokerConnectionStatus.CONNECTED) return;
            if (!this.liveSourceIsAllowed(connection)) return;
            const instruments = await this.observedPositionInstruments(userId, connectionId);
            for (const instrument of instruments) {
              // The durable store — not an in-memory cursor — decides whether a
              // prior fetch already FINALIZED the just-closed bucket (restart
              // correct, and concurrent with the 15s rotation without double
              // fetches). Provenance is the explicit historical_finalized_at
              // column set only by upsertHistoricalCandles: a provisional
              // quote-sampled row written during the minute shares the SAME
              // 'ctrader-broker-native' source string but is NOT a finalized
              // broker trendbar, so it must never suppress the native refresh
              // (architect review of PR #1105, P0 finding 2).
              const stored = await this.store.getStoredCandles(
                connectionId,
                instrument,
                'M1',
                1,
                now,
              );
              const newest = stored[stored.length - 1];
              if (
                newest &&
                new Date(newest.timestamp).getTime() >= justClosedBucket.getTime() &&
                newest.historicalFinalizedAt != null
              ) {
                continue;
              }
              // Sequential on purpose: pace the extra requests within the
              // per-connection cTrader OpenAPI historical budget shared with
              // the legacy 15-second rotation. Failures are contained per
              // instrument and never abort the remaining connections.
              await this.refreshM1(userId, connectionId, instrument, now);
            }
          });
        } catch (error) {
          this.warnThrottled(
            `minute-aligned-m1:${connectionId}`,
            `cTrader minute-aligned M1 pass deferred connection=${connectionId}: ${(error as Error).message}`,
          );
        }
      }
    } catch (error) {
      this.warnThrottled(
        'minute-aligned-m1',
        `cTrader minute-aligned M1 pass deferred: ${(error as Error).message}`,
      );
    } finally {
      this.minuteRunning = false;
    }
  }

  /**
   * Connections of the configured user holding OPEN positions in the recent
   * window, capped at MINUTE_ALIGNED_MAX_CONNECTIONS. The resolved
   * collection connection comes first; the rest follow by most recent
   * position activity. Fail closed on any query error: no open-position
   * signal means no extra provider requests.
   */
  private async observedPositionConnections(
    userId: string,
    preferredConnectionId: string | null,
  ): Promise<string[]> {
    if (!this.dataSource) return preferredConnectionId ? [preferredConnectionId] : [];
    try {
      const rows = (await this.dataSource.query(
        `SELECT DISTINCT t.broker_connection_id AS connection_id,
                MAX(t.opened_at) AS last_opened_at
         FROM trading.trades t
         WHERE t.user_id = $1
           AND t.status = 'OPEN'
           AND t.broker_connection_id IS NOT NULL
           AND t.opened_at >= NOW() - INTERVAL '${MINUTE_ALIGNED_POSITION_WINDOW}'
         GROUP BY t.broker_connection_id
         ORDER BY MAX(t.opened_at) DESC`,
        [userId],
      )) as Array<{ connection_id: string }>;
      const ordered = preferredConnectionId
        ? [
            ...rows.filter((r) => r.connection_id === preferredConnectionId),
            ...rows.filter((r) => r.connection_id !== preferredConnectionId),
          ]
        : rows;
      const unique = [...new Set(ordered.map((r) => String(r.connection_id)).filter(Boolean))];
      return unique.slice(0, MINUTE_ALIGNED_MAX_CONNECTIONS);
    } catch {
      // Fail closed: no open-position signal means no extra requests.
      return [];
    }
  }

  /** Instruments with OPEN positions on one broker connection. */
  private async observedPositionInstruments(
    userId: string,
    connectionId: string,
  ): Promise<string[]> {
    if (!this.dataSource) return [];
    const instruments = this.instruments().map((i) => i.toUpperCase());
    if (instruments.length === 0) return [];
    try {
      const rows = (await this.dataSource.query(
        `SELECT DISTINCT upper(t.instrument) AS instrument
         FROM trading.trades t
         WHERE t.user_id = $1
           AND t.broker_connection_id = $2
           AND t.status = 'OPEN'
           AND t.instrument IS NOT NULL
           AND upper(t.instrument) = ANY($3::text[])
           AND t.opened_at >= NOW() - INTERVAL '${MINUTE_ALIGNED_POSITION_WINDOW}'
         LIMIT ${MINUTE_ALIGNED_MAX_INSTRUMENTS}`,
        [userId, connectionId, instruments],
      )) as Array<{ instrument: string }>;
      // Code-level bound (defense in depth): deduplicate and cap regardless
      // of what the query returned.
      return [...new Set(rows.map((r) => r.instrument).filter((i): i is string => !!i))].slice(
        0,
        MINUTE_ALIGNED_MAX_INSTRUMENTS,
      );
    } catch {
      // Fail closed: no open-position signal means no extra requests.
      return [];
    }
  }

  /**
   * A session lookup is not an execution authorization. Recheck its LIVE
   * account binding at the moment of each quote/history read, so revoked
   * authorization or an unknown broker identity cannot be sampled as a
   * qualified LIVE source during the 15-second cache lifetime.
   */
  private liveSourceIsAllowed(connection: BrokerConnection): boolean {
    if (connection.accountType !== BrokerMode.LIVE) return true;
    const allowed =
      connection.brokerId === 'pepperstone-ctrader' &&
      connection.providerBrokerIdentity === 'pepperstone' &&
      connection.authorizationStatus === BrokerAuthorizationStatus.ACTIVE &&
      connection.liveTradingEnabled === true;
    if (!allowed) {
      this.warnThrottled(
        connection.id + ':unauthorized-live-market-source',
        'The selected cTrader LIVE source is no longer authorized for exact-account sampling.',
      );
    }
    return allowed;
  }

  /**
   * Resolve the exact cTrader connection used by the owner-selected FULL_AUTO
   * session. An ACTIVE, authorized Pepperstone LIVE session takes precedence
   * over recently ended DEMO sessions; when its owner stops AI trading the
   * recently ENDED LIVE session can still supply read-only chart data.
   * Otherwise preserve the established DEMO-history fallback. Never borrow
   * DEMO candles/spreads for LIVE.
   *
   * LIVE is read-only in this collector: broker requests are quote/OHLCV only.
   * An ENDED session remains ENDED and cannot dispatch an order; no LIVE
   * execution permission is granted by market-data source selection.
   */
  private async resolveCollectionConnectionId(userId: string): Promise<string> {
    const configuredSource = this.sourceConnectionId();
    if (!this.dataSource) return configuredSource;
    const now = Date.now();
    if (
      this.sourceResolution &&
      now - this.sourceResolution.resolvedAtMs >= 0 &&
      now - this.sourceResolution.resolvedAtMs < BROKER_SOURCE_RESOLVE_INTERVAL_MS
    ) {
      return this.sourceResolution.connectionId;
    }

    try {
      const rows: Array<{ connectionId: string }> = await this.dataSource.query(
        `SELECT s.broker_connection_id AS "connectionId"
         FROM trading.trading_sessions s
         JOIN broker.broker_connections b
           ON b.id = s.broker_connection_id AND b.user_id = s.user_id
         WHERE s.user_id = $1
           AND s.execution_mode = 'FULL_AUTO'
           AND s.started_at >= NOW() - INTERVAL '7 days'
           AND b.status = 'CONNECTED'
           AND b.broker_id = ANY($2::text[])
           AND (
             b.account_type = 'DEMO'
             OR (
               b.account_type = 'LIVE'
               AND b.broker_id = 'pepperstone-ctrader'
               AND b.provider_broker_identity = 'pepperstone'
               AND b.authorization_status = 'ACTIVE'
               AND b.live_trading_enabled = TRUE
               AND s.status IN ('ACTIVE', 'ENDED')
             )
           )
         ORDER BY (s.status = 'ACTIVE') DESC, s.started_at DESC
         LIMIT 1`,
        [userId, [...CTRADER_FAMILY_BROKER_IDS]],
      );
      const selected = String(rows[0]?.connectionId ?? '').trim();
      const connectionId = selected || configuredSource;
      if (this.sourceResolution?.connectionId !== connectionId) {
        // Per-pair status keys are intentionally compatibility-preserving.
        // Clear old-account observations so status cannot imply that the
        // newly selected account already has fresh broker-native bars.
        this.lastSuccessfulCollectAt.clear();
        this.historicalRefreshFailures.clear();
        this.latestBrokerClosedBarAt.clear();
        this.staleHistoricalResponses.clear();
        this.contextRecoveryAttemptAt.clear();
        // When a FULL_AUTO session switches accounts, including a certified
        // Pepperstone LIVE binding, warm exact-account context without raising
        // provider request rates, importing DEMO bars, or fabricating spread.
        // USDJPY first improves the observed chart/entry inspection case only;
        // all symbols retain the same execution eligibility and risk gates.
        const instruments = this.instruments();
        const priorityOrder = [
          ...instruments.filter((instrument) => instrument === 'USDJPY'),
          ...instruments.filter((instrument) => instrument !== 'USDJPY'),
        ];
        this.contextWarmupQueue =
          selected && selected !== configuredSource
            ? priorityOrder.flatMap((instrument) =>
                (['H1', 'H4', 'M5', 'M15'] as const).map((timeframe) => ({
                  instrument,
                  timeframe,
                })),
              )
            : [];
        this.logger.log(
          `cTrader M1 collection source selected connection=${connectionId} ` +
            `reason=${selected ? 'RECENT_FULL_AUTO_DEMO_SESSION' : 'CONFIGURED_DEFAULT'}`,
        );
      }
      this.sourceResolution = { connectionId, resolvedAtMs: now };
      return connectionId;
    } catch (error) {
      this.warnThrottled(
        'm1-collection-session-source-unavailable',
        `Unable to resolve latest broker session for cTrader collection: ${(error as Error).message}; configured source retained.`,
      );
      // A transient DB failure must not redirect a previously selected broker
      // to an unverified session; the default account remains explicit.
      return configuredSource;
    }
  }

  private async refreshHistoricalSlice(
    userId: string,
    connectionId: string,
    now: Date,
  ): Promise<void> {
    const instruments = this.instruments();
    if (instruments.length === 0) return;
    const focused = instruments.filter((instrument) =>
      DEMO_SIX_PAIR_ENTRY_INSTRUMENTS_V2.includes(instrument),
    );
    const research = instruments.filter(
      (instrument) => !DEMO_SIX_PAIR_ENTRY_INSTRUMENTS_V2.includes(instrument),
    );
    // Historical 3+3 focus uses a separate prioritized cadence. With all six
    // configurations retain the original round-robin behavior.
    const prioritize = focused.length === 3 && research.length === 3;
    const groupCycle = this.historyCycleCount++;
    // The active six-pair DEMO policy uses the equal-turn round-robin path.
    // Historical 3+3 prioritized scans are kept for reproducible research.
    // The independent live bid/ask loop still covers all six every second.
    // Never suppress a broker quote or synthesize missing bars.
    const m1Instruments = prioritize ? (groupCycle % 4 === 3 ? research : focused) : instruments;
    const m1Count = Math.min(M1_REQUESTS_PER_CYCLE, m1Instruments.length);
    const m1Batch = Array.from(
      { length: m1Count },
      (_, index) => m1Instruments[(this.m1RotationOffset + index) % m1Instruments.length]!,
    );
    // For 3+3, both pools are exactly three, so the offset is immaterial.
    // For all other configurations retain the original round-robin cursor.
    this.m1RotationOffset = (this.m1RotationOffset + m1Count) % m1Instruments.length;

    // Keep the same three M1 + one context historical calls per cycle. The
    // H1/M5/M15/H4 rotation is untouched. Under V2 all six pairs share
    // fair turn-taking; M5/M15 must still satisfy strict freshness limits.
    const timeframe =
      CONTEXT_REFRESH_ROTATION[this.contextRotationOffset % CONTEXT_REFRESH_ROTATION.length]!;
    this.contextRotationOffset = (this.contextRotationOffset + 1) % CONTEXT_REFRESH_ROTATION.length;
    const contextResearchTurn = prioritize && this.contextGroupCount[timeframe]++ % 4 === 3;
    const contextInstruments = prioritize
      ? contextResearchTurn
        ? research
        : focused
      : instruments;
    const offsets = prioritize
      ? contextResearchTurn
        ? this.researchContextOffsets
        : this.focusedContextOffsets
      : this.contextInstrumentOffsets;
    const instrumentOffset = offsets[timeframe] % contextInstruments.length;
    const regularContext = { instrument: contextInstruments[instrumentOffset]!, timeframe };
    offsets[timeframe] = (instrumentOffset + 1) % contextInstruments.length;
    // A source switch does not increase historical request throughput: each
    // cycle still fetches exactly three M1 slices and ONE native context slice.
    const context = this.contextWarmupQueue.shift() ?? regularContext;

    // All provider requests are independent; slow research history must not
    // block the cTrader live quote lane or postpone the focused M1 refresh.
    const m1Tasks = m1Batch.map((instrument) =>
      this.refreshM1(userId, connectionId, instrument, now),
    );
    await Promise.all([
      ...m1Tasks,
      this.refreshContext(userId, connectionId, context.instrument, context.timeframe, now),
    ]);
  }

  private async refreshM1(
    userId: string,
    connectionId: string,
    instrument: string,
    now: Date,
  ): Promise<void> {
    try {
      const existing = await this.store.countM1Candles(connectionId, instrument);
      const requestCount = existing < M1_WARM_TARGET ? M1_WARM_TARGET : M1_REFRESH_COUNT;
      const rows = await this.brokerService.getOhlcvForConnection(
        userId,
        connectionId,
        instrument,
        'M1',
        requestCount,
      );
      const closed = this.closedRows(rows, 1, now);
      if (closed.length > 0) {
        await this.store.upsertHistoricalCandles(
          connectionId,
          instrument,
          'M1',
          closed,
          'ctrader-broker-native',
        );
        this.collectHistorySucceeded(instrument, 'M1', now);
        this.recordContextFreshness(connectionId, instrument, 'M1', closed, now, 1);
      }
    } catch (error) {
      this.collectHistoryFailed(instrument, 'M1');
      this.warnThrottled(
        `${connectionId}:${instrument}:M1`,
        `cTrader M1 refresh deferred connection=${connectionId} instrument=${instrument}: ${(error as Error).message}`,
      );
    }
  }

  private async contextRequestCount(
    connectionId: string,
    instrument: string,
    timeframe: (typeof CONTEXT_REFRESH_ROTATION)[number],
    now: Date,
  ): Promise<number> {
    if (timeframe !== 'M5') return CONTEXT_REFRESH_COUNT;
    const key = `${connectionId}:${instrument}`;
    const nowMs = now.getTime();
    const previous = this.contextRecoveryAttemptAt.get(key);
    if (previous !== undefined && nowMs - previous < M5_CONTEXT_RECOVERY_COOLDOWN_MS) {
      return CONTEXT_REFRESH_COUNT;
    }
    try {
      const rows = await this.store.getStoredCandles(
        connectionId,
        instrument,
        timeframe,
        M5_CONTEXT_REQUIRED_BARS,
        now,
      );
      const duration = 5 * 60_000;
      const expectedLast = Math.floor(nowMs / duration) * duration - duration;
      const latest = rows.length ? new Date(rows[rows.length - 1]!.timestamp).getTime() : NaN;
      // A normally closing bar can be absent until this very refresh. The
      // ordinary 40-bar request can cover a short suffix of missing history.
      const complete =
        rows.length === M5_CONTEXT_REQUIRED_BARS &&
        Number.isFinite(latest) &&
        latest <= expectedLast &&
        expectedLast - latest < (CONTEXT_REFRESH_COUNT - 1) * duration &&
        rows.every(
          (row, index) =>
            row.source === 'ctrader-broker-native' &&
            new Date(row.timestamp).getTime() ===
              latest - (M5_CONTEXT_REQUIRED_BARS - 1 - index) * duration,
        );
      if (complete) return CONTEXT_REFRESH_COUNT;
      this.contextRecoveryAttemptAt.set(key, nowMs);
      return M5_CONTEXT_RECOVERY_COUNT;
    } catch {
      // Continuity inspection is optional; preserve normal collection if the
      // inspection itself is unavailable. No synthesized data or new requests.
      return CONTEXT_REFRESH_COUNT;
    }
  }

  private async refreshContext(
    userId: string,
    connectionId: string,
    instrument: string,
    timeframe: (typeof CONTEXT_REFRESH_ROTATION)[number],
    now: Date,
  ): Promise<void> {
    const minutes =
      timeframe === 'M5' ? 5 : timeframe === 'M15' ? 15 : timeframe === 'H1' ? 60 : 240;
    const requestCount = await this.contextRequestCount(connectionId, instrument, timeframe, now);
    let lastError: unknown = null;
    // Single bounded retry for a failed historical context request. Only
    // historical OHLCV is retried; independent live quotes remain unaffected.
    // The broker adapter enforces the 5-requests/second historical rate limit.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const rows = await this.brokerService.getOhlcvForConnection(
          userId,
          connectionId,
          instrument,
          timeframe,
          requestCount,
        );
        const closed = this.closedRows(rows, minutes, now);
        if (closed.length > 0) {
          await this.store.upsertHistoricalCandles(
            connectionId,
            instrument,
            timeframe,
            closed,
            'ctrader-broker-native',
          );
          this.collectHistorySucceeded(instrument, timeframe, now);
          this.recordContextFreshness(connectionId, instrument, timeframe, closed, now, minutes);
        }
        return;
      } catch (error) {
        lastError = error;
        this.collectHistoryFailed(instrument, timeframe);
      }
    }
    this.warnThrottled(
      `${connectionId}:${instrument}:${timeframe}`,
      `cTrader ${timeframe} refresh deferred after one retry connection=${connectionId} instrument=${instrument}: ${(lastError as Error).message}`,
    );
  }

  private closedRows(rows: OHLCV[], minutes: number, now: Date): OHLCV[] {
    const decisionMs = now.getTime();
    const durationMs = minutes * 60_000;
    return rows.filter((row) => {
      const openMs = new Date(row.timestamp).getTime();
      return Number.isFinite(openMs) && openMs + durationMs <= decisionMs;
    });
  }

  private async sampleLiveSpreads(userId: string, connectionId: string): Promise<void> {
    const quoteStatuses = await Promise.all(
      this.instruments().map(async (instrument) => {
        try {
          const quote = await this.brokerService.getCurrentPriceForConnection(
            userId,
            connectionId,
            instrument,
            { propagateProviderError: true },
          );
          if (!quote) return false;

          // Compare against receipt time, not the collection-cycle start.
          // Spotware can return a newer broker timestamp after a delayed
          // subscription response; rejecting it against the start clock
          // incorrectly labels valid quotes as future-dated. This does not
          // extend the allowed age or future-clock tolerance.
          const receivedAtMs = Date.now();
          const providerTimestampMs = new Date(quote.timestamp).getTime();
          const ageMs = receivedAtMs - providerTimestampMs;
          if (
            !Number.isFinite(providerTimestampMs) ||
            !Number.isFinite(receivedAtMs) ||
            ageMs > EXECUTION_SPREAD_MAX_AGE_MS ||
            ageMs < -MAX_PROVIDER_CLOCK_AHEAD_MS
          ) {
            const ageSeconds = Number.isFinite(ageMs) ? Math.round(ageMs / 1_000) : null;
            this.warnThrottled(
              `${connectionId}:${instrument}:stale-quote`,
              `cTrader live quote rejected connection=${connectionId} instrument=${instrument} ` +
                `providerTimestamp=${new Date(quote.timestamp).toISOString()} ` +
                `ageSeconds=${ageSeconds ?? 'INVALID'}; execution spread remains fail-closed.`,
            );
            return false;
          }

          await this.store.upsertM1Sample(connectionId, instrument, quote, 'ctrader-broker-native');
          return true;
        } catch (error) {
          this.warnThrottled(
            `${connectionId}:${instrument}:quote`,
            `cTrader quote collection failed connection=${connectionId} instrument=${instrument}: ${(error as Error).message}`,
          );
          return false;
        }
      }),
    );
    // Broker APIs can return no usable quote across all symbols without throwing.
    // Report this provider gap, but never synthesize a candle or relax readiness.
    if (quoteStatuses.length > 0 && quoteStatuses.every((accepted) => accepted === false)) {
      this.warnThrottled(
        `${connectionId}:no-usable-live-quotes`,
        `cTrader provided no usable fresh live quotes for ${quoteStatuses.length} configured pairs; ` +
          'broker-native execution spread and M1 readiness remain fail-closed.',
      );
    }
  }

  private enabled(): boolean {
    return (
      this.config.get<boolean>('vpsForexScanner.enabled', false) === true &&
      this.config.get<boolean>('vpsForexScanner.m1CtraderCollectionEnabled', false) === true &&
      Boolean(this.userId()) &&
      Boolean(this.sourceConnectionId())
    );
  }

  private userId(): string {
    return this.config.get<string>('vpsForexScanner.userId', '').trim();
  }

  private sourceConnectionId(): string {
    return this.config.get<string>('vpsForexScanner.m1MarketDataConnectionId', '').trim();
  }

  private intervalMs(): number {
    const raw = Number(
      this.config.get<number | string>(
        'vpsForexScanner.m1CtraderCollectionIntervalMs',
        DEFAULT_INTERVAL_MS,
      ),
    );
    if (!Number.isFinite(raw)) return DEFAULT_INTERVAL_MS;
    return Math.min(MAX_INTERVAL_MS, Math.max(MIN_INTERVAL_MS, Math.floor(raw)));
  }

  private liveQuoteIntervalMs(): number {
    const raw = Number(
      this.config.get<number | string>(
        'vpsForexScanner.m1CtraderLiveQuoteIntervalMs',
        DEFAULT_LIVE_QUOTE_INTERVAL_MS,
      ),
    );
    if (!Number.isFinite(raw)) return DEFAULT_LIVE_QUOTE_INTERVAL_MS;
    return Math.min(
      MAX_LIVE_QUOTE_INTERVAL_MS,
      Math.max(MIN_LIVE_QUOTE_INTERVAL_MS, Math.floor(raw)),
    );
  }

  private instruments(): string[] {
    const raw = this.config.get<string>(
      'vpsForexScanner.m1CtraderCollectionInstruments',
      DEFAULT_INSTRUMENTS.join(','),
    );
    const values = raw
      .split(',')
      .map((value) => value.trim().toUpperCase())
      .filter(Boolean);
    return values.length > 0 ? [...new Set(values)] : [...DEFAULT_INSTRUMENTS];
  }

  private schedule(intervalMs: number, delayMs: number): void {
    if (this.stopping) return;
    this.timer = setTimeout(
      async () => {
        const startedAt = Date.now();
        try {
          await this.collectOnce();
        } finally {
          if (!this.stopping) {
            this.schedule(intervalMs, Math.max(1_000, intervalMs - (Date.now() - startedAt)));
          }
        }
      },
      Math.max(0, delayMs),
    );
    this.timer.unref?.();
  }

  private scheduleLiveQuotes(intervalMs: number, delayMs: number): void {
    if (this.stopping) return;
    this.liveQuoteTimer = setTimeout(
      async () => {
        const startedAt = Date.now();
        try {
          await this.collectLiveQuotesOnce();
        } finally {
          if (!this.stopping) {
            this.scheduleLiveQuotes(
              intervalMs,
              Math.max(100, intervalMs - (Date.now() - startedAt)),
            );
          }
        }
      },
      Math.max(0, delayMs),
    );
    this.liveQuoteTimer.unref?.();
  }

  private warnThrottled(key: string, message: string): void {
    const now = Date.now();
    const previous = this.warnedAt.get(key) ?? 0;
    if (now - previous < 60_000) return;
    this.warnedAt.set(key, now);
    this.logger.warn(message);
  }
}
