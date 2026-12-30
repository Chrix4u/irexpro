import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { QueryRunner } from 'typeorm';
import { AddProviderQuoteHistoricalFinalization1798700000000 } from './migrations/1798700000000-AddProviderQuoteHistoricalFinalization';

/**
 * IREX telemetry recovery (2026-12-30) — durable historical-finalization
 * provenance (architect review of PR #1105, P0 finding 2).
 *
 * The minute-aligned post-close pass previously deduplicated the just-closed
 * bucket by source string; live quote sampling writes the same string, so a
 * provisional row suppressed the native historical refresh. This migration
 * adds the explicit provenance column the dedup and the observation readers
 * (F6B/ATI/APG) now require.
 */
describe('provider quote candle historical-finalization migration', () => {
  function recorder() {
    const sql: string[] = [];
    const queryRunner = {
      query: jest.fn(async (statement: string) => {
        sql.push(String(statement));
        return [];
      }),
    } as unknown as QueryRunner;
    return { sql, queryRunner };
  }

  it('adds the provenance column, backfills only unambiguous historical rows, and indexes finalized rows', async () => {
    const { sql, queryRunner } = recorder();
    await new AddProviderQuoteHistoricalFinalization1798700000000().up(queryRunner);

    expect(
      sql.find(
        (s) =>
          s.includes('ALTER TABLE market_data.provider_quote_candles') &&
          s.includes('ADD COLUMN IF NOT EXISTS historical_finalized_at timestamptz'),
      ),
    ).toBeDefined();

    // Conservative backfill: ONLY rows with no quote-sample provenance at all
    // (including legacy rows predating last_quote_sample_at) are marked finalized.
    // Ambiguous rows stay unfinalized — a false negative costs one bounded
    // refresh; a false positive would permanently suppress a native refresh.
    const backfill = sql.find(
      (s) =>
        s.includes('UPDATE market_data.provider_quote_candles') &&
        s.includes('SET historical_finalized_at = last_sample_at'),
    );
    expect(backfill).toBeDefined();
    expect(backfill).toContain('WHERE historical_finalized_at IS NULL');
    expect(backfill).toContain("AND source = 'ctrader-broker-native'");
    expect(backfill).toContain('AND last_quote_sample_at IS NULL');
    // A null timestamp alone is not proof: older quote-derived candles can
    // carry bid/ask/spread or positive tick evidence without that timestamp.
    for (const column of [
      'bid_close',
      'ask_close',
      'spread_close',
      'last_positive_bid',
      'last_positive_ask',
      'last_positive_spread',
      'last_positive_sample_at',
    ]) {
      expect(backfill).toContain(column + ' IS NULL');
    }
    expect(backfill).toContain('positive_quote_sample_count = 0');

    expect(
      sql.find(
        (s) =>
          s.includes('CREATE INDEX IF NOT EXISTS idx_provider_quote_candles_finalized') &&
          s.includes('WHERE historical_finalized_at IS NOT NULL'),
      ),
    ).toBeDefined();
  });

  it('drops the column and index cleanly on rollback (no data fabrication)', async () => {
    const { sql, queryRunner } = recorder();
    await new AddProviderQuoteHistoricalFinalization1798700000000().down(queryRunner);
    expect(
      sql.find((s) =>
        s.includes('DROP INDEX IF EXISTS market_data.idx_provider_quote_candles_finalized'),
      ),
    ).toBeDefined();
    expect(
      sql.find(
        (s) =>
          s.includes('ALTER TABLE market_data.provider_quote_candles') &&
          s.includes('DROP COLUMN IF EXISTS historical_finalized_at'),
      ),
    ).toBeDefined();
  });

  it('the store upserts guard finalized rows against quote-sample OHLC overwrite', () => {
    // SQL-shape contract on the live store service: the ON CONFLICT branch of
    // upsertM1Sample must keep native OHLC/tick volume on finalized rows, and
    // upsertHistoricalCandles must set historical_finalized_at on both the
    // INSERT and the ON CONFLICT path.
    const source = readFileSync(
      join(__dirname, '../modules/market-data/services/provider-quote-candle-store.service.ts'),
      'utf8',
    );
    expect(source).toContain('historical_finalized_at IS NOT NULL');
    // Finalized close is preserved against a later quote sample…
    expect(source).toMatch(
      /close = CASE\s*\n\s*WHEN market_data\.provider_quote_candles\.historical_finalized_at IS NOT NULL\s*\n\s*THEN market_data\.provider_quote_candles\.close/,
    );
    // …native tick volume is preserved…
    expect(source).toMatch(
      /WHEN market_data\.provider_quote_candles\.historical_finalized_at IS NOT NULL\s*\n\s*THEN market_data\.provider_quote_candles\.sample_count/,
    );
    // …and the historical upsert stamps finalization idempotently.
    expect(source).toContain('historical_finalized_at = COALESCE(');
  });
});
