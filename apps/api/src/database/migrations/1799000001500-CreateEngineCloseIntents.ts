import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Durable trade-level close coordination (architect-review P0-5): ONE
 * authoritative close intent per trade, priority-arbitrated across
 * competing exit sources, with safe retry and broker-confirmed terminal
 * state. Additive only — no existing table is changed.
 */
export class CreateEngineCloseIntents1799000001500 implements MigrationInterface {
  name = 'CreateEngineCloseIntents1799000001500';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.engine_close_intents (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      trade_id uuid NOT NULL,
      user_id uuid NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      engine_code varchar(24) NOT NULL,
      winner_source varchar(32) NOT NULL,
      winner_priority integer NOT NULL,
      decision_id varchar(128) NOT NULL,
      state varchar(16) NOT NULL CHECK (state IN ('RAISED', 'DISPATCHED', 'CONFIRMED', 'ABANDONED')),
      attempts integer NOT NULL DEFAULT 0,
      raise_history jsonb NOT NULL CHECK (jsonb_typeof(raise_history) = 'array'),
      last_raised_at timestamptz NOT NULL,
      dispatched_at timestamptz,
      confirmed_at timestamptz,
      close_reason varchar(48),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE UNIQUE INDEX engine_close_intents_trade_id_idx
      ON trading.engine_close_intents (trade_id)`);
    await q.query(`CREATE INDEX engine_close_intents_owner_scope_idx
      ON trading.engine_close_intents (user_id, account_type, engine_code)`);
    await q.query(`CREATE INDEX engine_close_intents_state_idx
      ON trading.engine_close_intents (state) WHERE state <> 'CONFIRMED'`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS trading.engine_close_intents_state_idx`);
    await q.query(`DROP INDEX IF EXISTS trading.engine_close_intents_owner_scope_idx`);
    await q.query(`DROP INDEX IF EXISTS trading.engine_close_intents_trade_id_idx`);
    await q.query(`DROP TABLE IF EXISTS trading.engine_close_intents`);
  }
}
