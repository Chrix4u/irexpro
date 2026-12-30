import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * IREX telemetry recovery (2026-12-30) — durable historical-finalization
 * provenance for market_data.provider_quote_candles.
 *
 * Architect review of PR #1105 (P0 finding 2): collectMinuteBoundaryOnce
 * deduplicated the just-closed bucket by `source = 'ctrader-broker-native'`,
 * but upsertM1Sample (live quote sampling) writes the SAME source string, so
 * a provisional quote-sampled row written during the minute suppressed the
 * native historical refresh. Stored-candle lookup cannot distinguish the two
 * provenance classes by source alone.
 *
 * This migration adds an explicit, durable column that only
 * upsertHistoricalCandles ever sets. Deduplication, and the F6B/ATI/APG
 * observation readers, can now require broker-native FINALIZED bars and
 * structurally ignore provisional quote-only rows (open=high=low=close=quote
 * midpoint, zero range) for closed buckets.
 *
 * Backfill is deliberately conservative: only rows that could ONLY have been
 * written by upsertHistoricalCandles (no quote-sample provenance at all) are
 * marked finalized. Ambiguous rows stay unfinalized — a false negative costs
 * at most one bounded refresh per instrument-minute; a false positive would
 * permanently suppress a genuine native refresh.
 */
export class AddProviderQuoteHistoricalFinalization1798700000000 implements MigrationInterface {
  name = 'AddProviderQuoteHistoricalFinalization1798700000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE market_data.provider_quote_candles
       ADD COLUMN IF NOT EXISTS historical_finalized_at timestamptz`,
    );
    // Legacy quote samples predate last_quote_sample_at and may have it
    // NULL despite populated quote/spread fields. Require a native source
    // and every available quote-evidence field to be empty. Mixed or
    // ambiguous history stays unfinalized until a real native refresh.
    await q.query(
      `UPDATE market_data.provider_quote_candles
       SET historical_finalized_at = last_sample_at
       WHERE historical_finalized_at IS NULL
         AND source = 'ctrader-broker-native'
         AND last_quote_sample_at IS NULL
         AND bid_close IS NULL AND ask_close IS NULL AND spread_close IS NULL
         AND positive_quote_sample_count = 0
         AND last_positive_bid IS NULL AND last_positive_ask IS NULL
         AND last_positive_spread IS NULL AND last_positive_sample_at IS NULL`,
    );
    // Partial index: the hot paths (minute-boundary dedup, observation
    // readers) filter on finalized rows only.
    await q.query(
      `CREATE INDEX IF NOT EXISTS idx_provider_quote_candles_finalized
       ON market_data.provider_quote_candles (connection_id, instrument, timeframe, bucket_time DESC)
       WHERE historical_finalized_at IS NOT NULL`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS market_data.idx_provider_quote_candles_finalized`);
    await q.query(
      `ALTER TABLE market_data.provider_quote_candles
       DROP COLUMN IF EXISTS historical_finalized_at`,
    );
  }
}
