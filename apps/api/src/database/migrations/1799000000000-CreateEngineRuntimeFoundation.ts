import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Multi-engine runtime foundation:
 *  1. trading.engine_runtime_configs — per-user, per-account-type, per-engine
 *     user preferences (additive; no existing table changed).
 *  2. trading.trades engine-ownership columns (additive, nullable — legacy
 *     rows keep NULL and fall back to read-time intent attribution).
 */
export class CreateEngineRuntimeFoundation1799000000000 implements MigrationInterface {
  name = 'CreateEngineRuntimeFoundation1799000000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.engine_runtime_configs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      engine varchar(24) NOT NULL CHECK (engine IN ('STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING')),
      enabled boolean NOT NULL DEFAULT true,
      config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
      revision integer NOT NULL DEFAULT 0,
      updated_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT engine_cfg_unique UNIQUE (user_id, account_type, engine)
    )`);
    await q.query(`CREATE INDEX engine_cfg_user_idx ON trading.engine_runtime_configs (user_id)`);

    await q.query(`ALTER TABLE trading.trades
      ADD COLUMN engine_code varchar(24) NULL,
      ADD COLUMN engine_version varchar(32) NULL,
      ADD COLUMN strategy_version varchar(64) NULL,
      ADD COLUMN entry_decision_id varchar(128) NULL,
      ADD COLUMN exit_decision_id varchar(128) NULL`);
    await q.query(
      `COMMENT ON COLUMN trading.trades.engine_code IS 'Durable owning-engine provenance (STANDARD_AI | RAPID_SCALPING | EXTENDED_SCALPING). NULL = legacy rows attributed read-time via trade_intents; engine-scoped actions fail closed on NULL.'`,
    );
    // Partial index: engine-scoped position scans.
    await q.query(
      `CREATE INDEX trades_engine_code_idx ON trading.trades (user_id, engine_code) WHERE engine_code IS NOT NULL`,
    );
    // Ownership uniqueness of decision ids per trade lifecycle (idempotency anchor).
    await q.query(
      `CREATE UNIQUE INDEX trades_entry_decision_id_idx ON trading.trades (entry_decision_id) WHERE entry_decision_id IS NOT NULL`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS trading.trades_entry_decision_id_idx`);
    await q.query(`DROP INDEX IF EXISTS trading.trades_engine_code_idx`);
    await q.query(`ALTER TABLE trading.trades
      DROP COLUMN IF EXISTS exit_decision_id,
      DROP COLUMN IF EXISTS entry_decision_id,
      DROP COLUMN IF EXISTS strategy_version,
      DROP COLUMN IF EXISTS engine_version,
      DROP COLUMN IF EXISTS engine_code`);
    await q.query(`DROP TABLE IF EXISTS trading.engine_runtime_configs`);
  }
}
