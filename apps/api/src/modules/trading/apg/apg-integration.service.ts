/**
 * IREX-APG-001 — Integration bridge between the deployed 5s protection loop
 * and the APG guardian.
 *
 * The deployed LiveDemoProfitProtectionService calls observePosition() ONCE
 * per verified open position per 5s tick, immediately after persistTelemetry.
 * Everything APG does afterwards is contained here: M1 loading, fact assembly,
 * guardian tick, error containment. A failure inside APG can NEVER break,
 * delay or alter the deployed loop (catch-all + no rethrow). In DISABLED mode
 * the call returns in O(1) with zero I/O.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  ApgM1Candle,
  ApgOperatingMode,
  ApgPathTelemetry,
  ApgPositionFacts,
  parseApgMode,
} from './apg-contracts';
import { ApgGuardianService } from './apg-guardian.service';

export interface ApgObserveInput {
  tradeId: string;
  userId: string;
  brokerConnectionId: string;
  accountType: 'DEMO' | 'LIVE';
  accountCurrency: string;
  brokerId: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  lotSize: number;
  entryPrice: number;
  originalStopLoss: number;
  originalTakeProfit: number;
  openedAt: Date;
  initialRiskPnl: number | null;
  strategyRoute: ApgPositionFacts['strategyRoute'];
  isM1Strategy: boolean;
  positionId: string;
  mark: {
    observedAt: Date;
    netPnl: number;
    currentPrice: number;
    stopLoss: number | null;
    takeProfit: number | null;
    markIsStale: boolean;
    markObservedAt: Date | null;
    commission: number;
    swap: number;
  };
  telemetry: ApgPathTelemetry;
  observedAt: Date;
}

const M1_LOAD_LIMIT = 300;

@Injectable()
export class ApgIntegrationService {
  private readonly logger = new Logger(ApgIntegrationService.name);
  private guardian: ApgGuardianService | null = null;
  private disabled = false;

  constructor(
    private readonly dataSource: DataSource,
    @Optional() guardian?: ApgGuardianService,
  ) {
    this.guardian = guardian ?? null;
    this.disabled = parseApgMode(process.env.IREXPRO_APG_MODE) === 'DISABLED';
  }

  get operatingMode(): ApgOperatingMode {
    return this.guardian?.operatingMode ?? parseApgMode(process.env.IREXPRO_APG_MODE);
  }

  /** Called by the deployed loop; never throws, never delays materially. */
  async observePosition(input: ApgObserveInput): Promise<void> {
    if (this.disabled || !this.guardian) return;
    try {
      const m1Candles = await this.loadM1Candles(input);
      const facts: ApgPositionFacts = {
        positionId: input.positionId,
        tradeId: input.tradeId,
        userId: input.userId,
        brokerConnectionId: input.brokerConnectionId,
        accountKey: `${input.userId}:${input.brokerConnectionId}:${input.accountCurrency}`,
        accountType: input.accountType,
        accountCurrency: input.accountCurrency,
        brokerId: input.brokerId,
        instrument: input.instrument,
        direction: input.direction,
        lotSize: input.lotSize,
        entryPrice: input.entryPrice,
        originalStopLoss: input.originalStopLoss,
        originalTakeProfit: input.originalTakeProfit,
        openedAt: input.openedAt,
        initialRiskPnl: input.initialRiskPnl,
        strategyRoute: input.strategyRoute,
        isM1Strategy: input.isM1Strategy,
      };
      await this.guardian.tick({
        facts,
        mark: input.mark,
        telemetry: input.telemetry,
        m1Candles,
        observedAt: input.observedAt,
      });
    } catch (error) {
      // Containment: the deployed loop must proceed unaffected. The gap is
      // logged (visible), never swallowed silently, never rethrown.
      this.logger.warn(
        `APG observation deferred for trade=${input.tradeId}: ${(error as Error).message}`,
      );
    }
  }

  private async loadM1Candles(input: ApgObserveInput): Promise<ApgM1Candle[]> {
    const rows = (await this.dataSource.query(
      `SELECT bucket_time, open, high, low, close, spread_close, sample_count,
              positive_quote_sample_count, last_quote_sample_at, source
       FROM market_data.provider_quote_candles
       WHERE connection_id = $1
         AND instrument = $2
         AND timeframe = 'M1'
         AND source = 'ctrader-broker-native'
       ORDER BY bucket_time DESC
       LIMIT $3`,
      [input.brokerConnectionId, input.instrument.toUpperCase(), M1_LOAD_LIMIT],
    )) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      bucketTime: new Date(row.bucket_time as string),
      open: Number(row.open),
      high: Number(row.high),
      low: Number(row.low),
      close: Number(row.close),
      spreadClose: row.spread_close === null ? null : Number(row.spread_close),
      sampleCount: Number(row.sample_count ?? 0),
      positiveQuoteSampleCount:
        row.positive_quote_sample_count === null ? undefined : Number(row.positive_quote_sample_count),
      lastQuoteSampleAt: row.last_quote_sample_at ? new Date(row.last_quote_sample_at as string) : null,
      source: String(row.source ?? ''),
    }));
  }
}
