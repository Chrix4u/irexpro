import {
  PAPER_MARKET_SPECS as SPECS,
  PaperInstrumentSpec as InstrumentSpec,
} from './paper-market-spec';
import { Injectable } from '@nestjs/common';
import { BrokerAdapterError, BrokerErrorCode } from '../interfaces/broker-adapter.errors';
import type { OHLCV } from '../interfaces/broker-adapter.interface';

export type FastMarkProvider = 'DERIV' | 'TWELVE_DATA';

export interface LivePaperQuote {
  bid: string;
  ask: string;
  timestamp: Date;
  source: 'REST_M5' | 'STREAM' | 'PROVIDER';
  streamProvider?: FastMarkProvider;
}

export interface LivePaperPositionMark extends LivePaperQuote {
  /**
   * Informational freshness only. A stale mark may be shown in the UI, but it
   * must never be used by execution, risk sizing, margin authority or SL/TP.
   */
  isStale: boolean;
}

export interface LivePaperCandleInput {
  timestamp: Date;
  open: string;
  high: string;
  low: string;
  close: string;
}

interface FastMarkObservation {
  mid: number;
  observedAt: Date;
  receivedAt: Date;
  sourceLagMs: number;
}

interface LivePaperMarketState {
  candles: Map<string, OHLCV[]>;
  m1Candles: Map<string, OHLCV[]>;
  candleQuotes: Map<string, LivePaperQuote>;
  streamingQuotes: Map<string, LivePaperQuote>;
  providerExecutionQuotes: Map<string, LivePaperQuote>;
  streamProviderObservations: Map<string, Map<FastMarkProvider, FastMarkObservation>>;
  paperFallbackSpreads: Map<string, number>;
  latestObservedAt: Date | null;
  latestQuoteObservedAt: Date | null;
  latestM1ObservedAt: Date | null;
}

const DEFAULT_MARKET_SCOPE = '__default__';
const PROVIDER_HEALTH_MAX_AGE_MS = 15_000;
const EXECUTION_REFERENCE_MAX_SKEW_MS = 90_000;
const FAST_MARK_FRESH_MAX_AGE_MS = 60_000;
const FAST_MARK_PROVIDERS = Object.freeze(['DERIV', 'TWELVE_DATA'] as const);

/**
 * In-memory market cache used only by the PAPER broker when the VPS-native
 * forex evidence collector is explicitly enabled for one paper connection.
 *
 * Twelve Data's Basic time-series endpoint supplies mid OHLC rather than
 * executable bid/ask. PAPER execution therefore applies a conservative,
 * documented fixed spread per pair around the latest fully CLOSED candle.
 * This is a simulation assumption and is never represented as broker-live
 * execution evidence.
 */
@Injectable()
export class LivePaperMarketDataService {
  private readonly liveConnections = new Set<string>();
  private readonly states = new Map<string, LivePaperMarketState>();
  private readonly managedGenerations = new Map<string, number>();

  readonly instruments = Object.freeze(Object.keys(SPECS));

  private marketState(connectionId?: string): LivePaperMarketState {
    const key = connectionId?.trim() || DEFAULT_MARKET_SCOPE;
    let state = this.states.get(key);
    if (!state) {
      state = {
        candles: new Map<string, OHLCV[]>(),
        m1Candles: new Map<string, OHLCV[]>(),
        candleQuotes: new Map<string, LivePaperQuote>(),
        streamingQuotes: new Map<string, LivePaperQuote>(),
        providerExecutionQuotes: new Map<string, LivePaperQuote>(),
        streamProviderObservations: new Map<string, Map<FastMarkProvider, FastMarkObservation>>(),
        paperFallbackSpreads: new Map<string, number>(),
        latestObservedAt: null,
        latestQuoteObservedAt: null,
        latestM1ObservedAt: null,
      };
      this.states.set(key, state);
    }
    return state;
  }

  /** Called only after exact managed ownership admission. A process which
   * gets the account back cannot reuse its earlier-generation observations.
   * Do not unregister the live connection: that could enable synthetic data. */
  prepareManagedGeneration(connectionId: string, generation: number): void {
    if (!connectionId || !Number.isSafeInteger(generation) || generation < 1)
      throw new Error('Invalid managed PAPER market generation');
    const previous = this.managedGenerations.get(connectionId);
    if (previous !== undefined && generation < previous)
      throw new Error('Stale managed PAPER market generation');
    if (previous === generation) return;
    this.states.delete(connectionId);
    this.managedGenerations.set(connectionId, generation);
  }

  registerLiveConnection(connectionId: string): void {
    if (connectionId.trim()) this.liveConnections.add(connectionId.trim());
  }

  unregisterLiveConnection(connectionId: string): void {
    this.liveConnections.delete(connectionId.trim());
  }

  isLiveConnection(connectionId?: string): boolean {
    return Boolean(connectionId && this.liveConnections.has(connectionId));
  }

  updateClosedCandles(
    instrument: string,
    rows: LivePaperCandleInput[],
    connectionId?: string,
  ): void {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    if (rows.length < 2) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Live paper market data requires at least two closed candles for ${symbol}.`,
      );
    }
    const spec = SPECS[symbol]!;
    const spreadPoints = String(
      Math.max(
        0,
        Math.round((state.paperFallbackSpreads.get(symbol) ?? spec.spread) * 10 ** spec.digits),
      ),
    );
    const normalized = rows
      .map((row) => ({
        timestamp: new Date(row.timestamp),
        open: this.decimal(row.open, spec.digits),
        high: this.decimal(row.high, spec.digits),
        low: this.decimal(row.low, spec.digits),
        close: this.decimal(row.close, spec.digits),
        volume: '0',
        tickVolume: '0',
        spreadPoints,
        priceDigits: spec.digits,
        brokerTime: new Date(row.timestamp).toISOString(),
      }))
      .filter((row) => Number.isFinite(row.timestamp.getTime()))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

    if (normalized.length < 2) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Live paper market data contains insufficient valid timestamps for ${symbol}.`,
      );
    }

    const latest = normalized[normalized.length - 1]!;
    const mid = Number(latest.close);
    if (!Number.isFinite(mid) || mid <= 0) {
      throw new BrokerAdapterError(BrokerErrorCode.INVALID_PRICE, `Invalid ${symbol} close price.`);
    }
    const halfSpread = this.getPaperFallbackSpread(symbol, connectionId) / 2;
    const quoteTimestamp = new Date(latest.timestamp.getTime() + 5 * 60_000);
    state.candles.set(symbol, normalized.slice(-1200));
    state.candleQuotes.set(symbol, {
      bid: (mid - halfSpread).toFixed(spec.digits),
      ask: (mid + halfSpread).toFixed(spec.digits),
      timestamp: quoteTimestamp,
      source: 'REST_M5',
    });
    if (!state.latestObservedAt || quoteTimestamp > state.latestObservedAt) {
      state.latestObservedAt = quoteTimestamp;
    }
    if (!state.latestQuoteObservedAt || quoteTimestamp > state.latestQuoteObservedAt) {
      state.latestQuoteObservedAt = quoteTimestamp;
    }
  }

  updateClosedM1Candles(
    instrument: string,
    rows: LivePaperCandleInput[],
    connectionId?: string,
  ): void {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    if (rows.length < 2) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Live paper M1 market data requires at least two closed candles for ${symbol}.`,
      );
    }
    const spec = SPECS[symbol]!;
    const spreadPoints = String(
      Math.max(
        0,
        Math.round((state.paperFallbackSpreads.get(symbol) ?? spec.spread) * 10 ** spec.digits),
      ),
    );
    const normalized = rows
      .map((row) => ({
        timestamp: new Date(row.timestamp),
        open: this.decimal(row.open, spec.digits),
        high: this.decimal(row.high, spec.digits),
        low: this.decimal(row.low, spec.digits),
        close: this.decimal(row.close, spec.digits),
        volume: '0',
        tickVolume: '0',
        spreadPoints,
        priceDigits: spec.digits,
        brokerTime: new Date(row.timestamp).toISOString(),
      }))
      .filter((row) => Number.isFinite(row.timestamp.getTime()))
      .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    if (normalized.length < 2) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `Live paper M1 market data contains insufficient valid timestamps for ${symbol}.`,
      );
    }
    const mergedByOpenTime = new Map<number, OHLCV>();
    for (const row of state.m1Candles.get(symbol) ?? []) {
      mergedByOpenTime.set(row.timestamp.getTime(), row);
    }
    // REST bootstrap rows are complete provider candles and may repair an
    // already closed streamed bucket. A newer live/incomplete bucket is not
    // present in the bootstrap response and therefore survives this merge.
    for (const row of normalized) {
      mergedByOpenTime.set(row.timestamp.getTime(), row);
    }
    const merged = [...mergedByOpenTime.values()].sort(
      (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
    );
    state.m1Candles.set(symbol, merged.slice(-500));
    const latestClosedAt = normalized.at(-1)!.timestamp.getTime() + 60_000;
    if (!state.latestM1ObservedAt || latestClosedAt > state.latestM1ObservedAt.getTime()) {
      state.latestM1ObservedAt = new Date(latestClosedAt);
    }
  }

  hasContiguousM1History(
    instrument: string,
    count: number,
    throughOpenTime: Date,
    connectionId?: string,
  ): boolean {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const required = Math.max(2, Math.floor(count));
    const throughMs = new Date(throughOpenTime).getTime();
    if (!Number.isFinite(throughMs)) return false;

    const eligible = (state.m1Candles.get(symbol) ?? []).filter(
      (row) => row.timestamp.getTime() <= throughMs,
    );
    const window = eligible.slice(-required);
    if (window.length < required || window.at(-1)!.timestamp.getTime() !== throughMs) return false;
    for (let index = 1; index < window.length; index += 1) {
      if (window[index]!.timestamp.getTime() - window[index - 1]!.timestamp.getTime() !== 60_000) {
        return false;
      }
    }
    return true;
  }

  updateStreamingMidQuote(
    instrument: string,
    price: number | string,
    observedAt: Date,
    connectionId?: string,
    streamProvider?: FastMarkProvider,
    receivedAt = new Date(),
  ): void {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const spec = SPECS[symbol]!;
    const mid = Number(price);
    const timestamp = new Date(observedAt);
    const received = new Date(receivedAt);
    if (
      !Number.isFinite(mid) ||
      mid <= 0 ||
      !Number.isFinite(timestamp.getTime()) ||
      !Number.isFinite(received.getTime())
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `Invalid streaming PAPER quote for ${symbol}.`,
      );
    }
    if (streamProvider) {
      const byProvider =
        state.streamProviderObservations.get(symbol) ??
        new Map<FastMarkProvider, FastMarkObservation>();
      const currentObservation = byProvider.get(streamProvider);
      if (!currentObservation || timestamp.getTime() >= currentObservation.observedAt.getTime()) {
        byProvider.set(streamProvider, {
          mid,
          observedAt: new Date(timestamp),
          receivedAt: new Date(received),
          sourceLagMs: Math.max(0, received.getTime() - timestamp.getTime()),
        });
        state.streamProviderObservations.set(symbol, byProvider);
      }
    }
    const spreadPoints = String(
      Math.max(
        0,
        Math.round((state.paperFallbackSpreads.get(symbol) ?? spec.spread) * 10 ** spec.digits),
      ),
    );
    const previousM1ObservedAt = state.latestM1ObservedAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    if (timestamp.getTime() >= previousM1ObservedAt) {
      const bucketTime = Math.floor(timestamp.getTime() / 60_000) * 60_000;
      const rows = state.m1Candles.get(symbol) ?? [];
      const latest = rows.at(-1);
      if (latest && latest.timestamp.getTime() === bucketTime) {
        const high = Math.max(Number(latest.high), mid);
        const low = Math.min(Number(latest.low), mid);
        latest.high = high.toFixed(spec.digits);
        latest.low = low.toFixed(spec.digits);
        latest.close = mid.toFixed(spec.digits);
        latest.tickVolume = String(Number(latest.tickVolume || '0') + 1);
        latest.spreadPoints = spreadPoints;
        latest.priceDigits = spec.digits;
      } else if (!latest || latest.timestamp.getTime() < bucketTime) {
        rows.push({
          timestamp: new Date(bucketTime),
          open: mid.toFixed(spec.digits),
          high: mid.toFixed(spec.digits),
          low: mid.toFixed(spec.digits),
          close: mid.toFixed(spec.digits),
          volume: '0',
          tickVolume: '1',
          spreadPoints,
          priceDigits: spec.digits,
          brokerTime: new Date(bucketTime).toISOString(),
        });
        state.m1Candles.set(symbol, rows.slice(-500));
      }
      state.latestM1ObservedAt = new Date(timestamp);
    }
    const halfSpread = this.getPaperFallbackSpread(symbol, connectionId) / 2;
    const quote: LivePaperQuote = {
      bid: (mid - halfSpread).toFixed(spec.digits),
      ask: (mid + halfSpread).toFixed(spec.digits),
      timestamp,
      source: 'STREAM',
      ...(streamProvider ? { streamProvider } : {}),
    };
    const current = state.streamingQuotes.get(symbol);
    const incomingIsTwelveDataFallback = streamProvider === 'TWELVE_DATA';
    const currentIsFreshDerivPrimary =
      current?.streamProvider === 'DERIV' &&
      timestamp.getTime() >= current.timestamp.getTime() &&
      timestamp.getTime() - current.timestamp.getTime() <= FAST_MARK_FRESH_MAX_AGE_MS;
    const mayReplaceCurrent = !(incomingIsTwelveDataFallback && currentIsFreshDerivPrimary);
    if (mayReplaceCurrent && (!current || timestamp.getTime() >= current.timestamp.getTime())) {
      state.streamingQuotes.set(symbol, quote);
    }
    if (!state.latestQuoteObservedAt || timestamp > state.latestQuoteObservedAt) {
      state.latestQuoteObservedAt = timestamp;
    }
  }

  setPaperFallbackSpread(instrument: string, spreadPrice: number, connectionId?: string): void {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const spread = Number(spreadPrice);
    if (!Number.isFinite(spread) || spread <= 0) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `Invalid PAPER fallback spread for ${symbol}: ${spreadPrice}.`,
      );
    }
    state.paperFallbackSpreads.set(symbol, spread);

    const spec = SPECS[symbol]!;
    const rows = state.candles.get(symbol);
    const latest = rows?.[rows.length - 1];
    if (latest) {
      const mid = Number(latest.close);
      if (Number.isFinite(mid) && mid > 0) {
        const halfSpread = spread / 2;
        const current = state.candleQuotes.get(symbol);
        const timestamp = current?.timestamp ?? new Date(latest.timestamp.getTime() + 5 * 60_000);
        state.candleQuotes.set(symbol, {
          bid: (mid - halfSpread).toFixed(spec.digits),
          ask: (mid + halfSpread).toFixed(spec.digits),
          timestamp: new Date(timestamp),
          source: 'REST_M5',
        });
      }
    }

    const stream = state.streamingQuotes.get(symbol);
    if (stream?.source === 'STREAM') {
      const mid = (Number(stream.bid) + Number(stream.ask)) / 2;
      if (Number.isFinite(mid) && mid > 0) {
        const halfSpread = spread / 2;
        state.streamingQuotes.set(symbol, {
          bid: (mid - halfSpread).toFixed(spec.digits),
          ask: (mid + halfSpread).toFixed(spec.digits),
          timestamp: new Date(stream.timestamp),
          source: 'STREAM',
          ...(stream.streamProvider ? { streamProvider: stream.streamProvider } : {}),
        });
      }
    }
  }

  getPaperFallbackSpread(instrument: string, connectionId?: string): number {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    return state.paperFallbackSpreads.get(symbol) ?? SPECS[symbol]!.spread;
  }

  updateProviderQuote(
    instrument: string,
    bid: number | string,
    ask: number | string,
    observedAt: Date,
    connectionId?: string,
  ): void {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const spec = SPECS[symbol]!;
    const bidNumber = Number(bid);
    const askNumber = Number(ask);
    const timestamp = new Date(observedAt);
    if (
      !Number.isFinite(bidNumber) ||
      !Number.isFinite(askNumber) ||
      bidNumber <= 0 ||
      askNumber <= 0 ||
      askNumber < bidNumber ||
      !Number.isFinite(timestamp.getTime())
    ) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `Invalid provider PAPER quote for ${symbol}.`,
      );
    }
    const quote: LivePaperQuote = {
      bid: bidNumber.toFixed(spec.digits),
      ask: askNumber.toFixed(spec.digits),
      timestamp,
      source: 'PROVIDER',
    };
    const current = state.streamingQuotes.get(symbol);
    if (!current || timestamp.getTime() >= current.timestamp.getTime()) {
      state.streamingQuotes.set(symbol, quote);
    }
    // A positive broker-native bid/ask is also execution-authoritative. Keep
    // it separate from generic STREAM marks so a newer mid-only stream tick
    // cannot overwrite executable provider evidence. Zero-spread provider
    // snapshots remain valid read-only marks but never authorize a free fill.
    if (askNumber > bidNumber) {
      const currentExecution = state.providerExecutionQuotes.get(symbol);
      if (!currentExecution || timestamp.getTime() >= currentExecution.timestamp.getTime()) {
        state.providerExecutionQuotes.set(symbol, quote);
      }
    }
    if (!state.latestQuoteObservedAt || timestamp > state.latestQuoteObservedAt) {
      state.latestQuoteObservedAt = timestamp;
    }
  }

  /**
   * Execution/evidence quote: ALWAYS the latest fully closed M5 REST candle.
   * Streaming ticks must never alter v5 fills, margin/risk, or SL/TP evidence.
   */
  getQuote(instrument: string, maxAgeMs = 20 * 60_000, connectionId?: string): LivePaperQuote {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const provider = state.providerExecutionQuotes.get(symbol);
    if (provider) {
      const providerAge = Date.now() - provider.timestamp.getTime();
      // Provider execution quotes are only trusted while genuinely fresh. The
      // model remains closed-M5 causal; this quote is used only after a model
      // decision for sizing, risk and broker fill.
      if (Number.isFinite(providerAge) && providerAge >= -5_000 && providerAge <= 90_000) {
        return { ...provider, timestamp: new Date(provider.timestamp) };
      }
    }
    const quote = state.candleQuotes.get(symbol);
    if (!quote) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No live PAPER execution quote is cached yet for ${symbol}.`,
        undefined,
        true,
      );
    }
    const age = Date.now() - quote.timestamp.getTime();
    if (!Number.isFinite(age) || age > maxAgeMs) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `Live PAPER execution quote for ${symbol} is stale (${Math.max(0, Math.round(age / 1000))}s old).`,
        undefined,
        true,
      );
    }
    return { ...quote, timestamp: new Date(quote.timestamp) };
  }

  /**
   * Fast position/protection mark: prefer a genuinely fresh streaming tick,
   * otherwise fall back to the same closed-M5 execution quote. The PAPER broker
   * may use fresh STREAM/PROVIDER marks to trigger SL/TP on already-open positions;
   * entry fills, risk sizing, margin authority and model evidence remain M5-based.
   */
  getMarkQuote(
    instrument: string,
    streamMaxAgeMs = 60_000,
    fallbackMaxAgeMs = 20 * 60_000,
    connectionId?: string,
  ): LivePaperQuote {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const stream = state.streamingQuotes.get(symbol);
    if (stream) {
      const age = Date.now() - stream.timestamp.getTime();
      if (Number.isFinite(age) && age >= -5_000 && age <= streamMaxAgeMs) {
        return { ...stream, timestamp: new Date(stream.timestamp) };
      }
    }
    return this.getQuote(symbol, fallbackMaxAgeMs, connectionId);
  }

  /**
   * Position valuation/protection mark.
   *
   * Unlike getQuote()/getMarkQuote(), this method may return the newest cached
   * quote even when it is stale. That is intentional: the Live Account UI can
   * keep displaying the last known market valuation with an explicit STALE
   * marker during provider gaps/rollover, while every trading decision remains
   * fail-closed on the freshness-enforcing methods above.
   */
  getPositionMarkQuote(
    instrument: string,
    streamMaxAgeMs = 60_000,
    fallbackMaxAgeMs = 20 * 60_000,
    connectionId?: string,
  ): LivePaperPositionMark {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const now = Date.now();
    const stream = state.streamingQuotes.get(symbol);
    const candle = state.candleQuotes.get(symbol);

    if (stream) {
      const age = now - stream.timestamp.getTime();
      if (Number.isFinite(age) && age >= -5_000 && age <= streamMaxAgeMs) {
        return { ...stream, timestamp: new Date(stream.timestamp), isStale: false };
      }
    }

    if (candle) {
      const age = now - candle.timestamp.getTime();
      if (Number.isFinite(age) && age >= -5_000 && age <= fallbackMaxAgeMs) {
        return { ...candle, timestamp: new Date(candle.timestamp), isStale: false };
      }
    }

    const candidates = [stream, candle].filter((quote): quote is LivePaperQuote => Boolean(quote));
    const latest = candidates.sort((a, b) => b.timestamp.getTime() - a.timestamp.getTime())[0];
    if (!latest) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No live PAPER position mark is cached yet for ${symbol}.`,
        undefined,
        true,
      );
    }
    return { ...latest, timestamp: new Date(latest.timestamp), isStale: true };
  }

  /**
   * Trader-facing/read-only candles for a scanner-owned PAPER connection.
   *
   * This path NEVER writes candleQuotes/providerExecutionQuotes and therefore
   * cannot become execution, sizing, margin, SL/TP, or model-evidence authority.
   * Prefer the deeper provider-backed M5 cache when it exists; otherwise build
   * complete higher-timeframe buckets causally from the Deriv-backed M1 cache.
   */
  getReadOnlyOHLCV(
    instrument: string,
    timeframe: string,
    count: number,
    connectionId?: string,
  ): OHLCV[] {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const tf = timeframe.trim().toUpperCase();

    if (tf === 'M1') {
      return this.getOHLCV(symbol, tf, count, connectionId);
    }

    // If the scanner has a real provider-backed M5 corpus, retain its deeper
    // history for the UI. This is a read only projection of existing evidence.
    if ((state.candles.get(symbol) ?? []).length > 0) {
      return this.getOHLCV(symbol, tf, count, connectionId);
    }

    const timeframeMinutes: Record<string, number> = {
      M5: 5,
      M15: 15,
      M30: 30,
      H1: 60,
      H4: 240,
      D1: 1440,
    };
    const minutes = timeframeMinutes[tf];
    if (!minutes) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `VPS live PAPER read-only market data supports M1/M5/M15/M30/H1/H4/D1 (requested ${timeframe}).`,
      );
    }

    const latestClosedAt = state.latestM1ObservedAt?.getTime() ?? 0;
    const closedM1 = (state.m1Candles.get(symbol) ?? []).filter(
      (row) => row.timestamp.getTime() + 60_000 <= latestClosedAt,
    );
    if (!closedM1.length) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No live PAPER read-only M1 candles are cached yet for ${symbol}.`,
        undefined,
        true,
      );
    }

    const bucketMs = minutes * 60_000;
    const buckets = new Map<number, OHLCV[]>();
    for (const row of closedM1) {
      const ts = row.timestamp.getTime();
      const bucketStart = Math.floor(ts / bucketMs) * bucketMs;
      if (bucketStart + bucketMs > latestClosedAt) continue;
      const bucket = buckets.get(bucketStart) ?? [];
      bucket.push(row);
      buckets.set(bucketStart, bucket);
    }

    const expectedRows = minutes;
    const aggregated = [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .filter(([bucketStart, bucket]) => {
        if (bucket.length !== expectedRows) return false;
        if (bucket[0]!.timestamp.getTime() !== bucketStart) return false;
        if (bucket.at(-1)!.timestamp.getTime() !== bucketStart + (expectedRows - 1) * 60_000) {
          return false;
        }
        return bucket.every(
          (row, index) => row.timestamp.getTime() === bucketStart + index * 60_000,
        );
      })
      .map(([bucketStart, bucket]) => {
        const first = bucket[0]!;
        const last = bucket.at(-1)!;
        const digits = first.priceDigits ?? this.spec(symbol).digits;
        const high = Math.max(...bucket.map((row) => Number(row.high)));
        const low = Math.min(...bucket.map((row) => Number(row.low)));
        const volume = bucket.reduce((sum, row) => sum + Number(row.volume || '0'), 0);
        const tickVolume = bucket.reduce((sum, row) => sum + Number(row.tickVolume || '0'), 0);
        return {
          ...first,
          timestamp: new Date(bucketStart),
          open: first.open,
          high: high.toFixed(digits),
          low: low.toFixed(digits),
          close: last.close,
          volume: String(volume),
          tickVolume: String(tickVolume),
          brokerTime: new Date(bucketStart).toISOString(),
        };
      });

    if (!aggregated.length) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No complete live PAPER ${tf} read-only candles are cached yet for ${symbol}.`,
        undefined,
        true,
      );
    }

    return aggregated.slice(-Math.max(1, count));
  }

  getOHLCV(instrument: string, timeframe: string, count: number, connectionId?: string): OHLCV[] {
    const state = this.marketState(connectionId);
    const symbol = this.requireSupported(instrument);
    const tf = timeframe.trim().toUpperCase();
    if (tf === 'M1') {
      const rows = state.m1Candles.get(symbol) ?? [];
      const observedAt = state.latestM1ObservedAt?.getTime() ?? 0;
      const closed = rows.filter((row) => row.timestamp.getTime() + 60_000 <= observedAt);
      if (!closed.length) {
        throw new BrokerAdapterError(
          BrokerErrorCode.PROVIDER_UNAVAILABLE,
          `No live PAPER M1 candles are cached yet for ${symbol}.`,
          undefined,
          true,
        );
      }
      return closed
        .slice(-Math.max(1, count))
        .map((row) => ({ ...row, timestamp: new Date(row.timestamp) }));
    }
    const timeframeMinutes: Record<string, number> = {
      M5: 5,
      M15: 15,
      M30: 30,
      H1: 60,
      H4: 240,
      D1: 1440,
    };
    const minutes = timeframeMinutes[tf];
    if (!minutes) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_REQUEST,
        `VPS live PAPER market data supports M1/M5/M15/M30/H1/H4/D1 (requested ${timeframe}).`,
      );
    }
    const rows = state.candles.get(symbol) ?? [];
    if (!rows.length) {
      throw new BrokerAdapterError(
        BrokerErrorCode.PROVIDER_UNAVAILABLE,
        `No live PAPER candles are cached yet for ${symbol}.`,
        undefined,
        true,
      );
    }
    if (tf === 'M5') {
      return rows
        .slice(-Math.max(1, count))
        .map((row) => ({ ...row, timestamp: new Date(row.timestamp) }));
    }

    const bucketMs = minutes * 60_000;
    const latestClosedAt = state.latestObservedAt?.getTime() ?? 0;
    const buckets = new Map<number, OHLCV[]>();
    for (const row of rows) {
      const ts = row.timestamp.getTime();
      const bucketStart = Math.floor(ts / bucketMs) * bucketMs;
      // Higher-timeframe candles are exposed only after the entire bucket is
      // closed. This avoids presenting a partial H1/H4 bar as final evidence.
      if (bucketStart + bucketMs > latestClosedAt) continue;
      const bucket = buckets.get(bucketStart) ?? [];
      bucket.push(row);
      buckets.set(bucketStart, bucket);
    }

    const aggregated = [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .map(([bucketStart, bucket]) => {
        const first = bucket[0]!;
        const last = bucket[bucket.length - 1]!;
        const high = Math.max(...bucket.map((row) => Number(row.high)));
        const low = Math.min(...bucket.map((row) => Number(row.low)));
        const volume = bucket.reduce((sum, row) => sum + Number(row.volume || '0'), 0);
        const tickVolume = bucket.reduce((sum, row) => sum + Number(row.tickVolume || '0'), 0);
        return {
          ...first,
          timestamp: new Date(bucketStart),
          open: first.open,
          high: high.toFixed(first.priceDigits ?? this.spec(symbol).digits),
          low: low.toFixed(first.priceDigits ?? this.spec(symbol).digits),
          close: last.close,
          volume: String(volume),
          tickVolume: String(tickVolume),
          brokerTime: new Date(bucketStart).toISOString(),
        };
      });

    return aggregated.slice(-Math.max(1, count));
  }

  now(connectionId?: string): Date {
    // PAPER execution clocks are anchored to each connection's own evidence stream.
    const state = this.marketState(connectionId);
    return state.latestObservedAt ? new Date(state.latestObservedAt) : new Date();
  }

  status(connectionId?: string) {
    const state = this.marketState(connectionId);
    const cached = new Set([
      ...state.candleQuotes.keys(),
      ...state.streamingQuotes.keys(),
      ...state.providerExecutionQuotes.keys(),
    ]);
    const now = Date.now();
    const streamingInstruments = [...state.streamingQuotes.entries()]
      .filter(([, quote]) => {
        const age = now - quote.timestamp.getTime();
        return Number.isFinite(age) && age >= -5_000 && age <= FAST_MARK_FRESH_MAX_AGE_MS;
      })
      .map(([symbol]) => symbol)
      .sort();
    const fastMarkFallbackInstruments = [...state.candleQuotes.keys()]
      .filter((symbol) => !streamingInstruments.includes(symbol))
      .sort();
    return {
      cachedInstruments: [...cached].sort(),
      cachedInstrumentCount: cached.size,
      streamingInstruments,
      streamingInstrumentCount: streamingInstruments.length,
      fastMarkFallbackInstruments,
      providerHealth: this.providerHealthSnapshot(state, now),
      latestObservedAt: state.latestObservedAt ? new Date(state.latestObservedAt) : null,
      latestQuoteObservedAt: state.latestQuoteObservedAt
        ? new Date(state.latestQuoteObservedAt)
        : null,
    };
  }

  private providerHealthSnapshot(state: LivePaperMarketState, now: number) {
    const providers = Object.fromEntries(
      FAST_MARK_PROVIDERS.map((provider) => {
        const rows = [...state.streamProviderObservations.entries()]
          .map(([instrument, byProvider]) => ({
            instrument,
            observation: byProvider.get(provider),
          }))
          .filter((row): row is { instrument: string; observation: FastMarkObservation } =>
            Boolean(row.observation),
          );
        const freshRows = rows.filter(({ observation }) => {
          const age = now - observation.observedAt.getTime();
          return Number.isFinite(age) && age >= -5_000 && age <= PROVIDER_HEALTH_MAX_AGE_MS;
        });
        const latest = rows
          .slice()
          .sort(
            (left, right) =>
              right.observation.observedAt.getTime() - left.observation.observedAt.getTime(),
          )[0];
        return [
          provider,
          {
            freshInstruments: freshRows.map(({ instrument }) => instrument).sort(),
            freshInstrumentCount: freshRows.length,
            staleInstruments: rows
              .filter(({ observation }) => {
                const age = now - observation.observedAt.getTime();
                return !Number.isFinite(age) || age < -5_000 || age > PROVIDER_HEALTH_MAX_AGE_MS;
              })
              .map(({ instrument }) => instrument)
              .sort(),
            latestObservedAt: latest ? new Date(latest.observation.observedAt) : null,
            latestReceivedAt: latest ? new Date(latest.observation.receivedAt) : null,
            latestSourceLagMs: latest?.observation.sourceLagMs ?? null,
            maxFreshSourceLagMs:
              freshRows.length > 0
                ? Math.max(...freshRows.map(({ observation }) => observation.sourceLagMs))
                : null,
          },
        ];
      }),
    ) as Record<
      FastMarkProvider,
      {
        freshInstruments: string[];
        freshInstrumentCount: number;
        staleInstruments: string[];
        latestObservedAt: Date | null;
        latestReceivedAt: Date | null;
        latestSourceLagMs: number | null;
        maxFreshSourceLagMs: number | null;
      }
    >;

    const comparisons = [...state.streamingQuotes.entries()]
      .map(([instrument, stream]) => {
        if (!stream.streamProvider) return null;
        const observation = state.streamProviderObservations
          .get(instrument)
          ?.get(stream.streamProvider);
        const reference = state.candleQuotes.get(instrument);
        if (!observation || !reference) return null;
        const streamAge = now - observation.observedAt.getTime();
        const referenceAge = now - reference.timestamp.getTime();
        const timestampSkewMs = Math.abs(
          observation.observedAt.getTime() - reference.timestamp.getTime(),
        );
        if (
          streamAge < -5_000 ||
          streamAge > PROVIDER_HEALTH_MAX_AGE_MS ||
          referenceAge < -5_000 ||
          referenceAge > EXECUTION_REFERENCE_MAX_SKEW_MS ||
          timestampSkewMs > EXECUTION_REFERENCE_MAX_SKEW_MS
        ) {
          return null;
        }
        const referenceMid = (Number(reference.bid) + Number(reference.ask)) / 2;
        if (!Number.isFinite(referenceMid) || referenceMid <= 0) return null;
        const pipSize = SPECS[instrument]!.digits === 3 ? 0.01 : 0.0001;
        const difference = Math.abs(observation.mid - referenceMid);
        return {
          instrument,
          streamProvider: stream.streamProvider,
          timestampSkewMs,
          divergencePips: Number((difference / pipSize).toFixed(4)),
          divergenceBps: Number(((difference / referenceMid) * 10_000).toFixed(4)),
          streamObservedAt: new Date(observation.observedAt),
          referenceObservedAt: new Date(reference.timestamp),
        };
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((left, right) => left.instrument.localeCompare(right.instrument));
    const divergencePips = comparisons.map((row) => row.divergencePips);

    return {
      freshnessMaxAgeMs: PROVIDER_HEALTH_MAX_AGE_MS,
      executionReference: {
        comparisonMaxSkewMs: EXECUTION_REFERENCE_MAX_SKEW_MS,
        comparisonCount: comparisons.length,
        comparisons,
        maxDivergencePips: divergencePips.length ? Math.max(...divergencePips) : null,
        averageDivergencePips: divergencePips.length
          ? Number(
              (
                divergencePips.reduce((sum, value) => sum + value, 0) / divergencePips.length
              ).toFixed(4),
            )
          : null,
      },
      providers,
    };
  }

  spec(instrument: string): InstrumentSpec {
    return SPECS[this.requireSupported(instrument)]!;
  }

  private requireSupported(instrument: string): string {
    const symbol = instrument.trim().toUpperCase();
    if (!SPECS[symbol]) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_INSTRUMENT,
        `Live PAPER market data supports ${Object.keys(SPECS).join(', ')} (received "${instrument}").`,
      );
    }
    return symbol;
  }

  private decimal(value: string, digits: number): string {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) {
      throw new BrokerAdapterError(
        BrokerErrorCode.INVALID_PRICE,
        `Invalid live PAPER price: ${value}`,
      );
    }
    return n.toFixed(digits);
  }
}
