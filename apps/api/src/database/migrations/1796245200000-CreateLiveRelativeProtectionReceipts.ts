import { MigrationInterface, QueryRunner } from 'typeorm';

/** Prospective evidence only. No historical reconstruction or authority. */
export class CreateLiveRelativeProtectionReceipts1796245200000 implements MigrationInterface {
  name = 'CreateLiveRelativeProtectionReceipts1796245200000';
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.live_relative_protection_receipts (
        order_id uuid PRIMARY KEY REFERENCES trading.orders(id) ON DELETE RESTRICT,
        trade_id uuid NOT NULL UNIQUE REFERENCES trading.trades(id) ON DELETE RESTRICT,
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        allocation_id uuid NOT NULL REFERENCES trading.capital_allocations(id) ON DELETE RESTRICT,
        credential_generation integer NOT NULL CHECK (credential_generation >= 0),
        native_order_id varchar(32) NOT NULL CHECK (native_order_id ~ '^[1-9][0-9]*$'),
        native_position_id varchar(32) NOT NULL CHECK (native_position_id ~ '^[1-9][0-9]*$'),
        native_deal_id varchar(32) NOT NULL CHECK (native_deal_id ~ '^[1-9][0-9]*$'),
        receipt jsonb NOT NULL CHECK (jsonb_typeof(receipt) = 'object'),
        risk_snapshot jsonb NOT NULL CHECK (jsonb_typeof(risk_snapshot) = 'object'),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (broker_connection_id,native_deal_id),
        UNIQUE (broker_connection_id,native_position_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reject_live_relative_protection_receipt_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'LIVE relative protection receipts are append-only'; END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_live_relative_protection_receipts_append_only
      BEFORE UPDATE OR DELETE ON trading.live_relative_protection_receipts
      FOR EACH ROW EXECUTE FUNCTION trading.reject_live_relative_protection_receipt_mutation()
    `);
  }
  async down(q: QueryRunner): Promise<void> {
    // Runtime rollback retains this additive evidence. Never destroy receipts.
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM trading.live_relative_protection_receipts) THEN
        RAISE EXCEPTION 'LIVE protection evidence must be retained';
      END IF;
    END $$`);
    await q.query(
      'DROP TRIGGER trg_live_relative_protection_receipts_append_only ON trading.live_relative_protection_receipts',
    );
    await q.query('DROP FUNCTION trading.reject_live_relative_protection_receipt_mutation()');
    await q.query('DROP TABLE trading.live_relative_protection_receipts');
  }
}
