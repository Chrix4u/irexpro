import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ORDER_RUNTIME_OPERATIONS,
  OrderRuntimeOperationService,
} from '../../execution/runtime-handover/order-runtime-operation.service';
import { ManagedPaperStreamLifetime } from './managed-paper-stream-lifetime';
import { LivePaperMarketDataService } from './live-paper-market-data.service';
import { PaperBrokerStateService } from './paper-broker-state.service';
import { isFxWeeklySessionOpen } from '../../market-data/utils/fx-weekly-session';

type WsEvent = { data?: unknown; code?: number };
type NativeWebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(
    type: 'open' | 'message' | 'error' | 'close',
    listener: (event: WsEvent) => void,
  ): void;
};
type NativeWebSocketCtor = new (url: string) => NativeWebSocketLike;

const PROVIDER_SYMBOLS = ['EUR/USD', 'GBP/USD', 'USD/JPY', 'AUD/USD', 'USD/CAD', 'USD/CHF'];
const SYMBOL_MAP = new Map(PROVIDER_SYMBOLS.map((symbol) => [symbol, symbol.replace('/', '')]));
const PROVIDER_BY_INSTRUMENT = new Map(
  [...SYMBOL_MAP.entries()].map(([provider, instrument]) => [instrument, provider]),
);
const M1_CONTINUITY_BARS = 60;
const M1_GAP_REPAIR_DELAYS_MS = Object.freeze([15_000, 60_000, 120_000] as const);
const M1_GAP_REPAIR_MAX_ATTEMPTS = M1_GAP_REPAIR_DELAYS_MS.length;

@Injectable()
export class TwelveDataFastMarkStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TwelveDataFastMarkStreamService.name);
  private socket: NativeWebSocketLike | null = null;
  private readonly managed?: ManagedPaperStreamLifetime;
  private managedConnectionId?: string;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private preferenceTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 5_000;
  private destroyed = false;
  private marketSessionPaused = false;
  private preferredProviderSymbol = PROVIDER_SYMBOLS[0]!;
  private readonly m1BootstrapTasks = new Map<string, Promise<void>>();
  private readonly m1BootstrapCompletedAt = new Map<string, number>();
  private readonly m1GapRepairTimers = new Map<string, NodeJS.Timeout>();
  private readonly m1GapRepairAttempts = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    private readonly market: LivePaperMarketDataService,
    private readonly paperState: PaperBrokerStateService,
    @Optional() @Inject(ORDER_RUNTIME_OPERATIONS) runtime?: OrderRuntimeOperationService,
  ) {
    if (runtime) this.managed = new ManagedPaperStreamLifetime(runtime);
  }

  async onModuleInit(): Promise<void> {
    if (this.managed || process.env.NODE_ENV === 'test' || !this.enabled()) return;
    await this.startProvider();
  }

  private async startProvider(): Promise<void> {
    await this.refreshPreferredSymbol(false);
    if (!this.acceptsCallbacks()) return;
    this.reconcileMarketSession();
    this.preferenceTimer = setInterval(() => {
      if (!this.acceptsCallbacks()) return;
      const task = this.refreshPreferredSymbol(true).finally(() => this.reconcileMarketSession());
      if (this.managed) this.managed.trackTask(task);
      void task;
    }, 30_000);
    this.preferenceTimer.unref?.();
  }

  async startManaged(connectionId: string, generation: number): Promise<void> {
    if (!this.managed) throw new Error('Managed PAPER stream unavailable');
    const configured = this.config.get<string>('vpsForexScanner.brokerConnectionId', '').trim();
    const user = this.config.get<string>('vpsForexScanner.userId', '').trim();
    if (!configured || configured !== connectionId || !user) {
      throw new Error('Managed PAPER stream binding unavailable');
    }
    if (!this.enabled()) return;
    if (!this.market.isLiveConnection(connectionId))
      throw new Error('Managed PAPER market is not bound');
    await this.managed.start(
      connectionId,
      user,
      generation,
      async () => {
        this.market.prepareManagedGeneration(connectionId, generation);
        this.managedConnectionId = connectionId;
        this.destroyed = false;
        this.marketSessionPaused = false;
        this.reconnectDelayMs = 5000;
        this.m1BootstrapCompletedAt.clear();
        await this.startProvider();
      },
      () => this.stopProvider(),
    );
  }

  async stopManaged(): Promise<void> {
    if (!this.managed) throw new Error('Managed PAPER stream unavailable');
    await this.managed.stop();
  }

  private acceptsCallbacks(socket?: NativeWebSocketLike): boolean {
    return (
      !this.destroyed &&
      (!this.managed || (this.managed.acceptsCallbacks && (!socket || this.socket === socket)))
    );
  }

  onModuleDestroy(): void | Promise<void> {
    if (this.managed) return this.stopManaged();
    this.stopProvider();
  }

  private stopProvider(): void {
    this.destroyed = true;
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.preferenceTimer) clearInterval(this.preferenceTimer);
    for (const timer of this.m1GapRepairTimers.values()) clearTimeout(timer);
    this.m1GapRepairTimers.clear();
    this.m1GapRepairAttempts.clear();
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.preferenceTimer = null;
    try {
      this.socket?.close();
    } catch {
      // no-op during shutdown
    }
    this.socket = null;
  }

  private enabled(): boolean {
    if (this.config.get<boolean>('vpsForexScanner.enabled', false) !== true) return false;
    if (this.config.get<boolean>('vpsForexScanner.fastMarkStreamEnabled', true) === false)
      return false;
    const provider = this.config
      .get<string>('vpsForexScanner.fastMarkProvider', 'TWELVE_DATA')
      .trim()
      .toUpperCase();
    const failoverEnabled = this.config.get<boolean>(
      'vpsForexScanner.fastMarkFailoverEnabled',
      true,
    );
    const primaryOrSecondary =
      provider === 'TWELVE_DATA' || (provider === 'DERIV' && failoverEnabled === true);
    if (!primaryOrSecondary) return false;
    const key = this.config.get<string>('vpsForexScanner.apiKey', '').trim();
    return Boolean(key && key.toLowerCase() !== 'demo');
  }

  private reconcileMarketSession(): void {
    if (!this.acceptsCallbacks() || !this.enabled()) return;
    const marketOpen = isFxWeeklySessionOpen(new Date());
    if (!marketOpen) {
      if (!this.marketSessionPaused) {
        this.marketSessionPaused = true;
        this.logger.log(
          'Twelve Data fast-mark stream paused while the FX weekly session is closed',
        );
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      const socket = this.socket;
      this.socket = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          // Session-close owns the disconnect; no reconnect while the market is closed.
        }
      }
      return;
    }

    if (this.marketSessionPaused) {
      this.marketSessionPaused = false;
      this.logger.log('Twelve Data fast-mark stream resuming for the open FX weekly session');
    }
    this.connect();
  }

  private connect(): void {
    if (
      !this.acceptsCallbacks() ||
      !this.enabled() ||
      this.socket ||
      !isFxWeeklySessionOpen(new Date())
    )
      return;
    if (this.managed?.hasPendingSockets) {
      this.scheduleReconnect();
      return;
    }
    const Ctor = (globalThis as unknown as { WebSocket?: NativeWebSocketCtor }).WebSocket;
    if (!Ctor) {
      this.logger.warn('Node WebSocket client unavailable; fast PAPER marks disabled');
      return;
    }
    const key = this.config.get<string>('vpsForexScanner.apiKey', '').trim();
    const socket = new Ctor(
      `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(key)}`,
    );
    this.socket = socket;
    this.managed?.trackSocket(socket);

    socket.addEventListener('open', () => {
      if (!this.acceptsCallbacks(socket)) return;
      this.reconnectDelayMs = 5_000;
      // Basic currently exposes eight trial WebSocket credits. The six PAPER
      // FX pairs consume six credits, so request the complete real-time universe
      // in one subscription event. Every accepted symbol bootstraps its own real
      // M1 history; rejected symbols remain fail-closed and visible in readiness.
      socket.send(
        JSON.stringify({
          action: 'subscribe',
          params: { symbols: PROVIDER_SYMBOLS.join(',') },
        }),
      );
      this.startHeartbeat();
      this.logger.log(
        `Twelve Data fast-mark WebSocket connected; six-pair subscription requested symbols=${PROVIDER_SYMBOLS.join(',')}`,
      );
    });
    socket.addEventListener('message', (event) => {
      if (!this.acceptsCallbacks(socket)) return;
      const task = this.onMessage(event.data);
      if (this.managed) this.managed.trackTask(task);
      void task;
    });
    socket.addEventListener('error', () => {
      if (!this.acceptsCallbacks(socket)) return;
      this.logger.warn('Twelve Data fast-mark WebSocket reported an error');
    });
    socket.addEventListener('close', () => {
      if (this.managed && this.socket !== socket) return;
      if (this.socket === socket) this.socket = null;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      this.scheduleReconnect();
    });
  }

  private async onMessage(raw: unknown): Promise<void> {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(raw)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (message.event === 'subscribe-status') {
      const success = Array.isArray(message.success)
        ? message.success
            .map((entry) =>
              typeof entry === 'object' && entry !== null
                ? String((entry as { symbol?: unknown }).symbol ?? '')
                : '',
            )
            .filter(Boolean)
        : [];
      const fails = Array.isArray(message.fails)
        ? message.fails
            .map((entry) =>
              typeof entry === 'object' && entry !== null
                ? String((entry as { symbol?: unknown }).symbol ?? '')
                : '',
            )
            .filter(Boolean)
        : [];
      this.logger.log(
        `Twelve Data fast-mark subscription accepted=${success.join(',') || 'none'} fallback=${fails.join(',') || 'none'}`,
      );
      if (fails.length > 0) {
        this.logger.warn(
          `Twelve Data fast-mark entitlement rejected symbols=${fails.join(',')}; rejected pairs remain fail-closed`,
        );
      }
      for (const providerSymbol of success) {
        if (!this.acceptsCallbacks()) break;
        await this.ensureM1Bootstrap(providerSymbol);
      }
      return;
    }

    const providerSymbol = typeof message.symbol === 'string' ? message.symbol : '';
    const instrument = SYMBOL_MAP.get(providerSymbol);
    const price = Number(message.price);
    if (!instrument || !Number.isFinite(price) || price <= 0) return;
    const epochSeconds = Number(message.timestamp);
    // Managed handover never turns an undated provider observation into a fresh mark.
    if (this.managed && (!Number.isFinite(epochSeconds) || epochSeconds <= 0)) return;
    const observedAt =
      Number.isFinite(epochSeconds) && epochSeconds > 0
        ? new Date(epochSeconds * 1000)
        : new Date();
    try {
      const connectionId =
        this.managedConnectionId ??
        this.config.get<string>('vpsForexScanner.brokerConnectionId', '').trim();
      this.market.updateStreamingMidQuote(
        instrument,
        price,
        observedAt,
        connectionId || undefined,
        'TWELVE_DATA',
        new Date(),
      );
    } catch (error) {
      this.logger.warn(`Rejected fast mark for ${instrument}: ${(error as Error).message}`);
      return;
    }
    // Mark-only by design: position reads consume this fresher quote and
    // recalculate unrealized P&L. v5 PAPER SL/TP remains governed by the
    // closed-M5 evidence path; tick-level exits require a separately
    // versioned execution model once a six-pair broker-grade stream exists.
  }

  private ensureM1Bootstrap(providerSymbol: string, force = false): Promise<void> {
    if (!this.acceptsCallbacks()) return Promise.resolve();
    const now = Date.now();
    const completedAt = this.m1BootstrapCompletedAt.get(providerSymbol);
    if (!force && completedAt != null && now - completedAt < 60_000) return Promise.resolve();

    const existing = this.m1BootstrapTasks.get(providerSymbol);
    if (existing) return existing;

    const task: Promise<void> = this.bootstrapM1History(providerSymbol)
      .then(() => {
        this.m1BootstrapCompletedAt.set(providerSymbol, Date.now());
      })
      .catch((error) => {
        this.logger.warn(
          `M1 PAPER bootstrap deferred for ${providerSymbol}: ${(error as Error).message}`,
        );
        this.scheduleM1GapRepair(providerSymbol);
      })
      .finally(() => {
        if (this.m1BootstrapTasks.get(providerSymbol) === task) {
          this.m1BootstrapTasks.delete(providerSymbol);
        }
      });
    this.m1BootstrapTasks.set(providerSymbol, task);
    this.managed?.trackTask(task);
    return task;
  }

  private async bootstrapM1History(providerSymbol: string): Promise<void> {
    const instrument = SYMBOL_MAP.get(providerSymbol);
    if (!instrument) return;
    const apiKey = this.config.get<string>('vpsForexScanner.apiKey', '').trim();
    if (!apiKey) throw new Error('Twelve Data API key is unavailable');
    const connectionId =
      this.managedConnectionId ??
      this.config.get<string>('vpsForexScanner.brokerConnectionId', '').trim();
    if (!connectionId) throw new Error('PAPER broker connection binding is unavailable');

    const currentMinuteStart = Math.floor(Date.now() / 60_000) * 60_000;
    const params = new URLSearchParams({
      symbol: providerSymbol,
      interval: '1min',
      outputsize: '100',
      timezone: 'UTC',
      order: 'asc',
      end_date: new Date(currentMinuteStart - 1_000).toISOString().slice(0, 19),
      apikey: apiKey,
    });
    const response = await fetch(`https://api.twelvedata.com/time_series?${params.toString()}`, {
      signal: AbortSignal.timeout(10_000),
      headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`Twelve Data HTTP ${response.status}`);
    const payload = (await response.json()) as {
      status?: string;
      message?: string;
      values?: Array<{
        datetime?: string;
        open?: string;
        high?: string;
        low?: string;
        close?: string;
      }>;
    };
    if (payload.status === 'error' || !Array.isArray(payload.values)) {
      throw new Error(payload.message || 'Twelve Data returned no M1 history');
    }
    const rows = payload.values
      .map((value) => ({
        timestamp: new Date(`${String(value.datetime ?? '').replace(' ', 'T')}Z`),
        open: String(value.open ?? ''),
        high: String(value.high ?? ''),
        low: String(value.low ?? ''),
        close: String(value.close ?? ''),
      }))
      .filter((row) => {
        const timestamp = row.timestamp.getTime();
        const prices = [row.open, row.high, row.low, row.close].map(Number);
        return (
          Number.isFinite(timestamp) &&
          timestamp < currentMinuteStart &&
          prices.every((price) => Number.isFinite(price) && price > 0)
        );
      })
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    if (rows.length < 60) {
      throw new Error(`Twelve Data returned only ${rows.length} completed M1 candles`);
    }
    if (!this.acceptsCallbacks()) return;
    this.market.updateClosedM1Candles(instrument, rows.slice(-100), connectionId);
    this.logger.log(
      `M1 PAPER history bootstrapped instrument=${instrument} candles=${Math.min(rows.length, 100)} source=TWELVE_DATA_REST`,
    );

    const expectedLatestClosedOpen = new Date(currentMinuteStart - 60_000);
    if (
      this.market.hasContiguousM1History(
        instrument,
        M1_CONTINUITY_BARS,
        expectedLatestClosedOpen,
        connectionId,
      )
    ) {
      this.clearM1GapRepair(providerSymbol);
    } else {
      this.scheduleM1GapRepair(providerSymbol);
    }
  }

  private scheduleM1GapRepair(providerSymbol: string): void {
    if (!this.acceptsCallbacks() || this.m1GapRepairTimers.has(providerSymbol)) return;
    const attempts = this.m1GapRepairAttempts.get(providerSymbol) ?? 0;
    if (attempts >= M1_GAP_REPAIR_MAX_ATTEMPTS) {
      this.logger.warn(
        `M1 PAPER continuity repair exhausted for ${providerSymbol} after ${attempts} REST attempts`,
      );
      return;
    }
    const delayMs = M1_GAP_REPAIR_DELAYS_MS[attempts]!;
    this.logger.warn(
      `M1 PAPER continuity gap detected for ${providerSymbol}; scheduling bounded REST repair attempt ${attempts + 1}/${M1_GAP_REPAIR_MAX_ATTEMPTS} in ${Math.round(delayMs / 1000)}s`,
    );
    const timer = setTimeout(() => {
      this.m1GapRepairTimers.delete(providerSymbol);
      if (!this.acceptsCallbacks()) return;
      this.m1GapRepairAttempts.set(providerSymbol, attempts + 1);
      void this.ensureM1Bootstrap(providerSymbol, true);
    }, delayMs);
    timer.unref?.();
    this.m1GapRepairTimers.set(providerSymbol, timer);
  }

  private clearM1GapRepair(providerSymbol: string): void {
    const timer = this.m1GapRepairTimers.get(providerSymbol);
    if (timer) clearTimeout(timer);
    this.m1GapRepairTimers.delete(providerSymbol);
    const attempts = this.m1GapRepairAttempts.get(providerSymbol) ?? 0;
    this.m1GapRepairAttempts.delete(providerSymbol);
    if (attempts > 0) {
      this.logger.log(
        `M1 PAPER continuity repaired for ${providerSymbol} after ${attempts} REST attempt(s)`,
      );
    }
  }

  private async refreshPreferredSymbol(_reconnectOnChange: boolean): Promise<void> {
    const connectionId =
      this.managedConnectionId ??
      this.config.get<string>('vpsForexScanner.brokerConnectionId', '').trim();
    if (!connectionId) return;
    let state: Record<string, unknown> | null = null;
    try {
      state = await this.paperState.load(connectionId);
    } catch (error) {
      this.logger.debug(`Fast-mark preference lookup deferred: ${(error as Error).message}`);
      return;
    }
    const positions = Array.isArray(state?.positions) ? state.positions : [];
    const score = new Map<string, { count: number; latest: number }>();
    for (const raw of positions) {
      if (!raw || typeof raw !== 'object') continue;
      const position = raw as { instrument?: unknown; openedAt?: unknown };
      const instrument =
        typeof position.instrument === 'string' ? position.instrument.trim().toUpperCase() : '';
      const provider = PROVIDER_BY_INSTRUMENT.get(instrument);
      if (!provider) continue;
      const openedAt = new Date(String(position.openedAt ?? '')).getTime();
      const current = score.get(provider) ?? { count: 0, latest: 0 };
      current.count += 1;
      if (Number.isFinite(openedAt)) current.latest = Math.max(current.latest, openedAt);
      score.set(provider, current);
    }
    const preferred =
      [...score.entries()]
        .sort((a, b) => b[1].count - a[1].count || b[1].latest - a[1].latest)
        .map(([provider]) => provider)[0] ?? PROVIDER_SYMBOLS[0]!;
    if (preferred === this.preferredProviderSymbol) return;
    const previous = this.preferredProviderSymbol;
    this.preferredProviderSymbol = preferred;
    this.logger.log(
      `Fast-mark primary changed ${previous} -> ${preferred} based on open PAPER exposure`,
    );
    // All six pairs now remain subscribed concurrently, so changing the
    // exposure preference must not recycle the socket or spend bootstrap credits.
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.acceptsCallbacks() && this.socket?.readyState === 1) {
        try {
          this.socket.send(JSON.stringify({ action: 'heartbeat' }));
        } catch {
          // close/reconnect handler owns recovery
        }
      }
    }, 10_000);
    this.heartbeatTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (
      !this.acceptsCallbacks() ||
      !this.enabled() ||
      this.reconnectTimer ||
      !isFxWeeklySessionOpen(new Date())
    )
      return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(60_000, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
