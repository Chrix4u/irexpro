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
import { isFxWeeklySessionOpen } from '../../market-data/utils/fx-weekly-session';
import { LivePaperMarketDataService } from './live-paper-market-data.service';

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

const DERIV_PUBLIC_WS = 'wss://api.derivws.com/trading/v1/options/ws/public';
const DERIV_SYMBOLS = Object.freeze([
  ['frxEURUSD', 'EURUSD'],
  ['frxGBPUSD', 'GBPUSD'],
  ['frxUSDJPY', 'USDJPY'],
  ['frxAUDUSD', 'AUDUSD'],
  ['frxUSDCAD', 'USDCAD'],
  ['frxUSDCHF', 'USDCHF'],
] as const);
const INSTRUMENT_BY_DERIV_SYMBOL = new Map<string, string>(DERIV_SYMBOLS);
const REQUIRED_M1_CONTINUITY_BARS = 60;
const M1_BOOTSTRAP_CANDLES = 500;
const SILENT_STREAM_MAX_AGE_MS = 45_000;
const SILENT_STREAM_WATCHDOG_INTERVAL_MS = 5_000;

@Injectable()
export class DerivPublicFxStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DerivPublicFxStreamService.name);
  private socket: NativeWebSocketLike | null = null;
  private readonly managed?: ManagedPaperStreamLifetime;
  private managedConnectionId?: string;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private sessionTimer: NodeJS.Timeout | null = null;
  private reconnectDelayMs = 5_000;
  private destroyed = false;
  private marketSessionPaused = false;
  private readonly seenInstruments = new Set<string>();
  private sixPairReadyLogged = false;
  private connectedAtMs: number | null = null;
  private readonly lastTickReceivedAtByInstrument = new Map<string, number>();

  constructor(
    private readonly config: ConfigService,
    private readonly market: LivePaperMarketDataService,
    @Optional() @Inject(ORDER_RUNTIME_OPERATIONS) runtime?: OrderRuntimeOperationService,
  ) {
    if (runtime) this.managed = new ManagedPaperStreamLifetime(runtime);
  }

  onModuleInit(): void {
    if (this.managed || process.env.NODE_ENV === 'test' || !this.enabled()) return;
    this.startProvider();
  }

  private startProvider(): void {
    this.reconcileMarketSession();
    this.sessionTimer = setInterval(() => this.reconcileMarketSession(), 30_000);
    this.sessionTimer.unref?.();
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
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.sessionTimer) clearInterval(this.sessionTimer);
    this.heartbeatTimer = null;
    this.watchdogTimer = null;
    this.reconnectTimer = null;
    this.sessionTimer = null;
    this.connectedAtMs = null;
    this.lastTickReceivedAtByInstrument.clear();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // Best-effort shutdown only.
      }
    }
  }

  private enabled(): boolean {
    if (this.config.get<boolean>('vpsForexScanner.enabled', false) !== true) return false;
    if (this.config.get<boolean>('vpsForexScanner.fastMarkStreamEnabled', true) === false)
      return false;
    const provider = this.config
      .get<string>('vpsForexScanner.fastMarkProvider', 'TWELVE_DATA')
      .trim()
      .toUpperCase();
    return provider === 'DERIV';
  }

  private connectionId(): string | undefined {
    const value =
      this.managedConnectionId ??
      this.config.get<string>('vpsForexScanner.brokerConnectionId', '').trim();
    return value || undefined;
  }

  private reconcileMarketSession(): void {
    if (!this.acceptsCallbacks() || !this.enabled()) return;
    if (!isFxWeeklySessionOpen(new Date())) {
      if (!this.marketSessionPaused) {
        this.marketSessionPaused = true;
        this.logger.log('Deriv public FX stream paused while the FX weekly session is closed');
      }
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      if (this.watchdogTimer) clearInterval(this.watchdogTimer);
      this.reconnectTimer = null;
      this.heartbeatTimer = null;
      this.watchdogTimer = null;
      this.connectedAtMs = null;
      this.lastTickReceivedAtByInstrument.clear();
      const socket = this.socket;
      this.socket = null;
      if (socket) {
        try {
          socket.close();
        } catch {
          // Session-close owns the disconnect.
        }
      }
      return;
    }

    if (this.marketSessionPaused) {
      this.marketSessionPaused = false;
      this.logger.log('Deriv public FX stream resuming for the open FX weekly session');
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
      this.logger.warn('Node WebSocket client unavailable; Deriv fast PAPER marks disabled');
      return;
    }

    const socket = new Ctor(DERIV_PUBLIC_WS);
    this.socket = socket;
    this.managed?.trackSocket(socket);
    socket.addEventListener('open', () => {
      if (!this.acceptsCallbacks(socket)) return;
      this.reconnectDelayMs = 5_000;
      this.connectedAtMs = Date.now();
      this.lastTickReceivedAtByInstrument.clear();
      this.seenInstruments.clear();
      this.sixPairReadyLogged = false;
      socket.send(
        JSON.stringify({
          ticks: DERIV_SYMBOLS.map(([symbol]) => symbol),
          subscribe: 1,
          req_id: 1,
        }),
      );
      DERIV_SYMBOLS.forEach(([symbol], index) => {
        socket.send(
          JSON.stringify({
            ticks_history: symbol,
            count: M1_BOOTSTRAP_CANDLES,
            end: 'latest',
            style: 'candles',
            granularity: 60,
            req_id: 100 + index,
          }),
        );
      });
      this.startHeartbeat();
      this.startWatchdog();
      this.logger.log('Deriv public FX WebSocket connected; six-pair stream requested');
    });
    socket.addEventListener('message', (event) => {
      if (!this.acceptsCallbacks(socket)) return;
      const task = this.onMessage(event.data);
      if (this.managed) this.managed.trackTask(task);
      void task;
    });
    socket.addEventListener('error', () => {
      if (!this.acceptsCallbacks(socket)) return;
      this.logger.warn('Deriv public FX WebSocket reported an error');
    });
    socket.addEventListener('close', () => {
      // A watchdog recycle clears this.socket before closing the stale socket.
      // Its delayed close event must never disarm timers owned by a replacement.
      if (this.socket !== socket) return;
      this.socket = null;
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      if (this.watchdogTimer) clearInterval(this.watchdogTimer);
      this.heartbeatTimer = null;
      this.watchdogTimer = null;
      this.connectedAtMs = null;
      this.lastTickReceivedAtByInstrument.clear();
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

    if (message.error && typeof message.error === 'object') {
      const error = message.error as { code?: unknown; message?: unknown };
      this.logger.warn(
        `Deriv public FX API error code=${String(error.code ?? 'UNKNOWN')} message=${String(error.message ?? 'unknown')}`,
      );
      return;
    }

    if (message.msg_type === 'tick') {
      this.acceptTick(message.tick);
      return;
    }
    if (message.msg_type === 'candles') {
      this.acceptM1History(message);
    }
  }

  private acceptTick(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const tick = raw as { symbol?: unknown; quote?: unknown; epoch?: unknown };
    const providerSymbol = typeof tick.symbol === 'string' ? tick.symbol : '';
    const instrument = INSTRUMENT_BY_DERIV_SYMBOL.get(providerSymbol);
    const price = Number(tick.quote);
    const epochSeconds = Number(tick.epoch);
    if (
      !instrument ||
      !Number.isFinite(price) ||
      price <= 0 ||
      !Number.isFinite(epochSeconds) ||
      epochSeconds <= 0
    ) {
      return;
    }
    const observedAt = new Date(epochSeconds * 1000);
    const receivedAt = new Date();
    this.lastTickReceivedAtByInstrument.set(instrument, receivedAt.getTime());
    try {
      // Deriv exposes a single public FX quote rather than executable broker
      // Bid/Ask. Keep it in the generic STREAM lane so it can improve marks
      // and M1 telemetry without ever gaining PAPER execution authority.
      this.market.updateStreamingMidQuote(
        instrument,
        price,
        observedAt,
        this.connectionId(),
        'DERIV',
        receivedAt,
      );
    } catch (error) {
      this.logger.warn(`Rejected Deriv fast mark for ${instrument}: ${(error as Error).message}`);
      return;
    }

    this.seenInstruments.add(instrument);
    if (!this.sixPairReadyLogged && this.seenInstruments.size === DERIV_SYMBOLS.length) {
      this.sixPairReadyLogged = true;
      this.logger.log('Deriv public FX stream live instruments=6/6');
    }
  }

  private acceptM1History(message: Record<string, unknown>): void {
    const echo =
      message.echo_req && typeof message.echo_req === 'object'
        ? (message.echo_req as { ticks_history?: unknown })
        : null;
    const providerSymbol = typeof echo?.ticks_history === 'string' ? echo.ticks_history : '';
    const instrument = INSTRUMENT_BY_DERIV_SYMBOL.get(providerSymbol);
    const rawCandles = Array.isArray(message.candles) ? message.candles : [];
    if (!instrument || rawCandles.length === 0) return;

    const currentMinuteStart = Math.floor(Date.now() / 60_000) * 60_000;
    const rows = rawCandles
      .map((raw) => {
        if (!raw || typeof raw !== 'object') return null;
        const candle = raw as {
          epoch?: unknown;
          open?: unknown;
          high?: unknown;
          low?: unknown;
          close?: unknown;
        };
        const timestamp = new Date(Number(candle.epoch) * 1000);
        const prices = [candle.open, candle.high, candle.low, candle.close].map(Number);
        if (
          !Number.isFinite(timestamp.getTime()) ||
          timestamp.getTime() >= currentMinuteStart ||
          prices.some((price) => !Number.isFinite(price) || price <= 0)
        ) {
          return null;
        }
        return {
          timestamp,
          open: String(candle.open),
          high: String(candle.high),
          low: String(candle.low),
          close: String(candle.close),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());

    if (rows.length < REQUIRED_M1_CONTINUITY_BARS) {
      this.logger.warn(
        `Deriv M1 bootstrap deferred instrument=${instrument} completedCandles=${rows.length}`,
      );
      return;
    }

    const connectionId = this.connectionId();
    try {
      this.market.updateClosedM1Candles(
        instrument,
        rows.slice(-M1_BOOTSTRAP_CANDLES),
        connectionId,
      );
      const latestOpen = rows.at(-1)!.timestamp;
      const contiguous = this.market.hasContiguousM1History(
        instrument,
        REQUIRED_M1_CONTINUITY_BARS,
        latestOpen,
        connectionId,
      );
      this.logger.log(
        `Deriv M1 PAPER history bootstrapped instrument=${instrument} candles=${Math.min(rows.length, M1_BOOTSTRAP_CANDLES)} contiguous60=${contiguous}`,
      );
    } catch (error) {
      this.logger.warn(
        `Rejected Deriv M1 bootstrap for ${instrument}: ${(error as Error).message}`,
      );
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.acceptsCallbacks() && this.socket?.readyState === 1) {
        try {
          this.socket.send(JSON.stringify({ ping: 1 }));
        } catch {
          // Close/reconnect owns recovery.
        }
      }
    }, 30_000);
    this.heartbeatTimer.unref?.();
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (
        !this.acceptsCallbacks() ||
        this.socket?.readyState !== 1 ||
        !isFxWeeklySessionOpen(new Date())
      ) {
        return;
      }
      if (this.connectedAtMs == null) return;
      const now = Date.now();
      const staleInstruments = DERIV_SYMBOLS.map(([, instrument]) => instrument).filter(
        (instrument) =>
          now - (this.lastTickReceivedAtByInstrument.get(instrument) ?? this.connectedAtMs!) >
          SILENT_STREAM_MAX_AGE_MS,
      );
      if (staleInstruments.length === 0) return;

      const socket = this.socket;
      this.socket = null;
      if (this.watchdogTimer) clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
      this.connectedAtMs = null;
      this.lastTickReceivedAtByInstrument.clear();
      this.logger.warn(
        `Deriv public FX stream stale instruments=${staleInstruments.join(',')} for >${SILENT_STREAM_MAX_AGE_MS / 1000}s; recycling socket while PAPER marks fall back to closed M5`,
      );
      try {
        socket.close();
      } catch {
        // Reconnect below owns recovery even if close throws.
      }
      this.scheduleReconnect();
    }, SILENT_STREAM_WATCHDOG_INTERVAL_MS);
    this.watchdogTimer.unref?.();
  }

  private scheduleReconnect(): void {
    if (
      !this.acceptsCallbacks() ||
      !this.enabled() ||
      this.reconnectTimer ||
      !isFxWeeklySessionOpen(new Date())
    ) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(60_000, this.reconnectDelayMs * 2);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }
}
