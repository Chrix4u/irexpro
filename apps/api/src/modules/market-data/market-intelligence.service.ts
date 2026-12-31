import { Injectable, Logger, ServiceUnavailableException, Optional } from '@nestjs/common';
import { AuditAction } from '../../common/enums/audit-action.enum';
import { BrokerService } from '../broker/broker.service';
import { BrokerConnectionStatus } from '../broker/interfaces/broker-adapter.interface';
import { CredentialEncryptionService } from '../broker/services/credential-encryption.service';
import { ManagedBrokerReadRelay } from '../broker/services/managed-broker-read-relay';
import { LivePaperMarketDataService } from '../broker/services/live-paper-market-data.service';
import { BrokerCredentialLifecycle } from '../broker/authorization/broker-credential-status';
import { CTRADER_FAMILY_BROKER_IDS } from '../broker/registry/broker-catalog';
import { AuditService } from '../audit/audit.service';
import { AuditSeverity } from '../audit/entities/audit-log.entity';
import { MarketIntelligenceQueryDto } from './dto/market-intelligence-query.dto';
import {
  MarketDataFreshness,
  MarketIntelligenceResponseDto,
} from './dto/market-intelligence-response.dto';
import { MetaTraderMarketDataReaderService } from './meta-trader-market-data-reader.service';
import { ProviderQuoteCandleStoreService } from './services/provider-quote-candle-store.service';

const QUOTE_FRESHNESS_MS = 60_000;
const PROVIDER_BACKED_MARKET_BROKER_ID = 'metatrader5';
const PAPER_MARKET_BROKER_ID = 'paper-broker';
const TIMEFRAME_MS: Record<string, number> = {
  M1: 60_000,
  M5: 5 * 60_000,
  M15: 15 * 60_000,
  M30: 30 * 60_000,
  H1: 60 * 60_000,
  H4: 4 * 60 * 60_000,
  D1: 24 * 60 * 60_000,
};

function toIso(value: Date): string {
  const time = value.getTime();
  if (!Number.isFinite(time)) {
    throw new Error('Invalid market-data timestamp');
  }
  return value.toISOString();
}

function freshness(timestamp: Date, thresholdMs: number, nowMs: number): MarketDataFreshness {
  const ageMs = Math.max(0, nowMs - timestamp.getTime());
  return ageMs <= thresholdMs ? 'FRESH' : 'STALE';
}

/**
 * Authenticated, read-only market projection for trader-facing clients.
 *
 * Real-broker market intelligence is read-only and connection-scoped. MetaTrader
 * reads remain provider-backed via the decrypted MetaAPI account reference.
 * cTrader DEMO and LIVE reads consume the exact connection's persisted
 * broker-native quote/candle store, so browser polling never competes
 * with execution infrastructure for provider quota. The built-in DEMO-only paper
 * broker exposes either its deterministic simulator or scanner-owned read-only
 * live cache. No browser market values are synthesized and no real/live broker
 * eligibility is widened.
 *
 * MetaTrader credentials remain in memory only and are cleared in a finally
 * block. Paper reads delegate to BrokerService, which enforces tenant,
 * CONNECTED, credential-lifecycle, and adapter boundaries.
 */
@Injectable()
export class MarketIntelligenceService {
  private readonly logger = new Logger(MarketIntelligenceService.name);

  constructor(
    private readonly brokerService: BrokerService,
    private readonly marketDataReader: MetaTraderMarketDataReaderService,
    private readonly encryptionService: CredentialEncryptionService,
    private readonly auditService: AuditService,
    private readonly livePaperMarket: LivePaperMarketDataService,
    private readonly providerQuoteStore: ProviderQuoteCandleStoreService,
    @Optional() private readonly managedReadRelay?: ManagedBrokerReadRelay,
  ) {}

  async getSnapshot(
    userId: string,
    query: MarketIntelligenceQueryDto,
  ): Promise<MarketIntelligenceResponseDto> {
    const instrument = query.instrument.toUpperCase();
    const timeframe = query.timeframe.toUpperCase();

    // The trading workspace knows the exact broker/session it is displaying.
    // Honor that binding instead of selecting an arbitrary newest CONNECTED
    // account (which could be an unrelated/disconnected MetaTrader account
    // while PAPER is the active AI execution authority).
    let connection = null;
    if (query.brokerConnectionId) {
      try {
        const requested = await this.brokerService.findConnectionById(
          query.brokerConnectionId,
          userId,
        );
        connection = requested.status === BrokerConnectionStatus.CONNECTED ? requested : null;
      } catch {
        connection = null;
      }
    } else {
      connection = await this.brokerService.findActiveConnectionForUser(userId);
    }

    if (!connection) {
      throw new ServiceUnavailableException({
        code: 'MARKET_DATA_UNAVAILABLE',
        message: query.brokerConnectionId
          ? 'Selected broker connection is not available for market data'
          : 'Market data requires an active broker connection',
      });
    }

    if (connection.brokerId === PAPER_MARKET_BROKER_ID) {
      if (connection.accountType !== 'DEMO') {
        throw new ServiceUnavailableException({
          code: 'MARKET_DATA_UNAVAILABLE',
          message: 'Paper market data is available only for DEMO connections',
        });
      }

      const scannerOwned = this.livePaperMarket.isLiveConnection(connection.id);
      try {
        if (scannerOwned) {
          if (this.managedReadRelay?.enabled) {
            const view = await this.managedReadRelay.scannerView(
              connection,
              instrument,
              timeframe,
              query.limit,
            );
            return await this.buildSnapshot(
              userId,
              connection.id,
              instrument,
              timeframe,
              query.limit,
              view.quote,
              view.candles,
            );
          }
          // Trader charts are read-only. Use the fast Deriv mark + causal M1-derived
          // candles directly from the exact scanner-owned cache. Never route this
          // view through getCurrentPriceForConnection(), which is deliberately the
          // strict execution-safety quote seam and must remain M5/Bid-Ask based.
          const mark = this.livePaperMarket.getPositionMarkQuote(
            instrument,
            QUOTE_FRESHNESS_MS,
            20 * 60_000,
            connection.id,
          );
          const decimals = Math.max(
            mark.bid.split('.')[1]?.length ?? 0,
            mark.ask.split('.')[1]?.length ?? 0,
          );
          const spread = (Number(mark.ask) - Number(mark.bid)).toFixed(decimals);
          const rawCandles = this.livePaperMarket.getReadOnlyOHLCV(
            instrument,
            timeframe,
            query.limit,
            connection.id,
          );
          return await this.buildSnapshot(
            userId,
            connection.id,
            instrument,
            timeframe,
            query.limit,
            { bid: mark.bid, ask: mark.ask, spread, timestamp: mark.timestamp },
            rawCandles,
          );
        }

        // Non-scanner PAPER retains the deterministic simulator behavior. The
        // quote advances one simulator tick and candles anchor to that clock.
        const quote = await this.brokerService.getCurrentPriceForConnection(
          userId,
          connection.id,
          instrument,
        );
        if (!quote) {
          throw new Error('Paper broker returned no verifiable quote');
        }
        const rawCandles = await this.brokerService.getOhlcvForConnection(
          userId,
          connection.id,
          instrument,
          timeframe,
          query.limit,
        );

        return await this.buildSnapshot(
          userId,
          connection.id,
          instrument,
          timeframe,
          query.limit,
          quote,
          rawCandles,
        );
      } catch {
        await this.auditFailure(
          userId,
          connection.id,
          instrument,
          timeframe,
          scannerOwned ? 'paper-live-cache-unavailable' : 'simulator-unavailable',
        );
        this.logger.warn(
          `Paper market-data request failed user=${userId} instrument=${instrument} timeframe=${timeframe}`,
        );
        throw new ServiceUnavailableException({
          code: 'MARKET_DATA_UNAVAILABLE',
          message: 'Unable to fetch paper market data at this time',
        });
      }
    }

    if (
      CTRADER_FAMILY_BROKER_IDS.includes(connection.brokerId) &&
      (connection.accountType === 'DEMO' || connection.accountType === 'LIVE')
    ) {
      try {
        // cTrader DEMO/LIVE is sampled by CTraderQuoteCollectorService.
        // A workspace reads the exact selected connection's data: NEVER
        // reuse DEMO history for LIVE. Missing LIVE quotes/candles return 503,
        // with no provider burst or execution-guard relaxation.
        const [quote, rawCandles] = await Promise.all([
          this.providerQuoteStore.getLatestQuote(connection.id, instrument),
          this.providerQuoteStore.getCandles(connection.id, instrument, timeframe, query.limit),
        ]);
        if (!quote) {
          throw new Error('Persisted cTrader broker quote is unavailable');
        }
        return await this.buildSnapshot(
          userId,
          connection.id,
          instrument,
          timeframe,
          query.limit,
          quote,
          rawCandles,
        );
      } catch {
        await this.auditFailure(
          userId,
          connection.id,
          instrument,
          timeframe,
          'provider-unavailable',
        );
        this.logger.warn(
          `cTrader cached market-data request failed user=${userId} instrument=${instrument} timeframe=${timeframe}`,
        );
        throw new ServiceUnavailableException({
          code: 'MARKET_DATA_UNAVAILABLE',
          message: 'Unable to fetch live market data from broker at this time',
        });
      }
    }

    if (connection.brokerId !== PROVIDER_BACKED_MARKET_BROKER_ID) {
      throw new ServiceUnavailableException({
        code: 'MARKET_DATA_UNAVAILABLE',
        message: 'Live market data requires a provider-backed broker connection',
      });
    }

    if (!connection.encryptedCredentials || !connection.credentialIv || !connection.credentialTag) {
      throw new ServiceUnavailableException({
        code: 'MARKET_DATA_UNAVAILABLE',
        message: 'Live market data requires an active broker connection',
      });
    }

    // A3 (architect correction): credential-lifecycle gate before decrypt —
    // unusable credential states never produce a provider-backed read.
    if (!BrokerCredentialLifecycle.isUsable(connection.credentialStatus)) {
      throw new ServiceUnavailableException({
        code: 'MARKET_DATA_UNAVAILABLE',
        message: 'Broker credentials are not usable for market data reads (fail-closed)',
      });
    }

    const credentials = this.encryptionService.decrypt({
      ciphertext: connection.encryptedCredentials,
      iv: connection.credentialIv,
      tag: connection.credentialTag,
      keyId: connection.encryptionKeyId ?? 'env-key-v1',
    });

    try {
      const [quote, rawCandles] = await Promise.all([
        this.marketDataReader.getCurrentPrice(credentials.accountId, instrument),
        this.marketDataReader.getOHLCV(credentials.accountId, instrument, timeframe, query.limit),
      ]);

      return await this.buildSnapshot(
        userId,
        connection.id,
        instrument,
        timeframe,
        query.limit,
        quote,
        rawCandles,
      );
    } catch {
      await this.auditFailure(userId, connection.id, instrument, timeframe, 'provider-unavailable');
      this.logger.warn(
        `Trader market-data request failed user=${userId} instrument=${instrument} timeframe=${timeframe}`,
      );
      throw new ServiceUnavailableException({
        code: 'MARKET_DATA_UNAVAILABLE',
        message: 'Unable to fetch live market data from broker at this time',
      });
    } finally {
      Object.keys(credentials).forEach((key) => {
        (credentials as unknown as Record<string, unknown>)[key] = null;
      });
    }
  }

  private async buildSnapshot(
    userId: string,
    connectionId: string,
    instrument: string,
    timeframe: string,
    limit: number,
    quote: {
      bid: string;
      ask: string;
      spread: string;
      timestamp: Date;
    },
    rawCandles: Array<{
      timestamp: Date;
      open: string;
      high: string;
      low: string;
      close: string;
      volume: string;
    }>,
  ): Promise<MarketIntelligenceResponseDto> {
    const candles = rawCandles
      .map((candle) => {
        const highCandidates = [candle.high, candle.open, candle.close];
        const lowCandidates = [candle.low, candle.open, candle.close];
        const high = highCandidates.reduce((best, value) =>
          Number(value) > Number(best) ? value : best,
        );
        const low = lowCandidates.reduce((best, value) =>
          Number(value) < Number(best) ? value : best,
        );

        return {
          timestamp: toIso(candle.timestamp),
          open: candle.open,
          high,
          low,
          close: candle.close,
          volume: candle.volume,
        };
      })
      .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));

    if (candles.length === 0) {
      throw new Error('Broker returned no candles');
    }

    const nowMs = Date.now();
    const quoteFreshness = freshness(quote.timestamp, QUOTE_FRESHNESS_MS, nowMs);
    const latestCandleAt = new Date(candles[candles.length - 1].timestamp);
    const candleFreshness = freshness(
      latestCandleAt,
      (TIMEFRAME_MS[timeframe] ?? TIMEFRAME_MS.H1) * 2,
      nowMs,
    );
    const status: MarketDataFreshness =
      quoteFreshness === 'FRESH' && candleFreshness === 'FRESH' ? 'FRESH' : 'STALE';

    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.MARKET_DATA_REQUESTED,
      resourceType: 'BrokerConnection',
      resourceId: connectionId,
      metadata: {
        instrument,
        timeframe,
        limit,
        count: candles.length,
        status,
      },
    });

    return {
      instrument,
      timeframe,
      source: 'BROKER',
      status,
      retrievedAt: new Date(nowMs).toISOString(),
      latestCandleAt: latestCandleAt.toISOString(),
      quote: {
        bid: quote.bid,
        ask: quote.ask,
        spread: quote.spread,
        timestamp: toIso(quote.timestamp),
        freshness: quoteFreshness,
      },
      candles,
    };
  }

  private async auditFailure(
    userId: string,
    connectionId: string,
    instrument: string,
    timeframe: string,
    reason: 'provider-unavailable' | 'simulator-unavailable' | 'paper-live-cache-unavailable',
  ): Promise<void> {
    await this.auditService.log({
      actorUserId: userId,
      action: AuditAction.MARKET_DATA_REQUEST_FAILED,
      resourceType: 'BrokerConnection',
      resourceId: connectionId,
      metadata: { instrument, timeframe, reason },
      severity: AuditSeverity.WARNING,
    });
  }
}
