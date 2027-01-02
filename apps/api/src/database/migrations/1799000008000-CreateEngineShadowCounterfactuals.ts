import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Durable ORDER-FREE counterfactual SHADOW lifecycle (architect re-review,
 * research/acceptance). A SHADOW-only deployment cannot create a cohort of
 * real RSE/ESE positions (SHADOW never places orders), so the micro-APG
 * hook — which read real open trades only — had nothing to observe. This
 * table records the counterfactual of every SHADOW-qualified entry and its
 * virtual lifecycle (harvest / stop / take-profit / window elapsed / bounded
 * recovery / timeout) marked from REAL quotes. No order path exists: the
 * table has no execution columns and no adapter ever reads it.
 */
export class CreateEngineShadowCounterfactuals1799000008000 implements MigrationInterface {
  name = 'CreateEngineShadowCounterfactuals1799000008000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.engine_shadow_counterfactuals (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      decision_id varchar(128) NOT NULL,
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type = 'DEMO'),
      broker_connection_id uuid NOT NULL,
      engine_code varchar(24) NOT NULL CHECK (engine_code IN ('RAPID_SCALPING', 'EXTENDED_SCALPING')),
      instrument varchar(50) NOT NULL,
      direction varchar(10) NOT NULL CHECK (direction IN ('BUY', 'SELL')),
      lots numeric(10,4) NOT NULL,
      units numeric(18,8) NULL,
      contract_size numeric(18,8) NULL,
      account_currency varchar(3) NULL,
      conversion_rate numeric(18,8) NULL,
      entry_price numeric(18,8) NOT NULL,
      stop_loss numeric(18,8) NOT NULL,
      take_profit numeric(18,8) NOT NULL,
      target_net numeric(18,8) NULL,
      harvest_window_seconds integer NOT NULL,
      max_recovery_seconds integer NOT NULL,
      state varchar(32) NOT NULL CHECK (state IN (
        'OPEN', 'RECOVERY_MONITORING', 'HARVESTED', 'STOPPED', 'TAKE_PROFIT',
        'RECOVERY_HARVESTED', 'RECOVERY_TIMEOUT')),
      opened_at timestamptz NOT NULL,
      window_elapsed_at timestamptz NULL,
      closed_at timestamptz NULL,
      peak_net_pnl numeric(18,8) NULL,
      last_net_pnl numeric(18,8) NULL,
      close_net_pnl numeric(18,8) NULL,
      close_reason varchar(48) NULL,
      observations integer NOT NULL DEFAULT 0,
      payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(
      `CREATE UNIQUE INDEX shadow_counterfactual_decision_idx ON trading.engine_shadow_counterfactuals (decision_id)`,
    );
    await q.query(
      `CREATE INDEX shadow_counterfactual_open_idx ON trading.engine_shadow_counterfactuals (broker_connection_id, instrument, state)`,
    );
    await q.query(
      `CREATE INDEX shadow_counterfactual_owner_idx ON trading.engine_shadow_counterfactuals (user_id, account_type, engine_code, state)`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS trading.engine_shadow_counterfactuals`);
  }
}
