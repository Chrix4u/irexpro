import { MigrationInterface, QueryRunner } from 'typeorm';

/** Engine-slot reservations (concurrency coordination); additive only. */
export class CreateEngineSlotReservations1799000002000 implements MigrationInterface {
  name = 'CreateEngineSlotReservations1799000002000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE trading.engine_slot_reservations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      reservation_key varchar(128) NOT NULL,
      user_id uuid NOT NULL,
      logical_account_key varchar(255) NOT NULL,
      engine varchar(24) NOT NULL CHECK (engine IN ('STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING')),
      instrument varchar(50) NOT NULL,
      account_type varchar(8) NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
      created_at timestamptz NOT NULL,
      expires_at timestamptz NOT NULL,
      CONSTRAINT engine_slot_res_key_unique UNIQUE (reservation_key)
    )`);
    await q.query(`CREATE INDEX engine_slot_res_scope_idx
      ON trading.engine_slot_reservations (user_id, logical_account_key, engine)`);
    // Reconciliation sweep support: TTL-based cleanup.
    await q.query(`CREATE INDEX engine_slot_res_expires_idx
      ON trading.engine_slot_reservations (expires_at)`);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS trading.engine_slot_reservations`);
  }
}
