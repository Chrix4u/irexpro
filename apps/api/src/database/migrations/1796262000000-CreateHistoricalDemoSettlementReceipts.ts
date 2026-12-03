import { MigrationInterface, QueryRunner } from 'typeorm';

/** Historical DEMO position settlement receipts are not order-fill evidence. */
export class CreateHistoricalDemoSettlementReceipts1796262000000 implements MigrationInterface {
  name = 'CreateHistoricalDemoSettlementReceipts1796262000000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.historical_demo_settlement_receipts (
        trade_id uuid PRIMARY KEY REFERENCES trading.trades(id) ON DELETE RESTRICT,
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        native_position_id varchar(32) NOT NULL CHECK (native_position_id ~ '^[1-9][0-9]*$'),
        native_order_id varchar(32) NOT NULL CHECK (native_order_id ~ '^[1-9][0-9]*$'),
        native_deal_id varchar(32) NOT NULL CHECK (native_deal_id ~ '^[1-9][0-9]*$'),
        local_closed_at timestamptz NOT NULL,
        broker_executed_at timestamptz NOT NULL,
        close_kind text NOT NULL CHECK (close_kind IN ('MARKET','PROTECTIVE')),
        receipt_hash varchar(64) NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
        maintenance_revision bigint NOT NULL CHECK (maintenance_revision > 0),
        economics jsonb NOT NULL CHECK (jsonb_typeof(economics) = 'object'),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (broker_connection_id,native_position_id),
        UNIQUE (broker_connection_id,native_order_id),
        UNIQUE (broker_connection_id,native_deal_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reject_historical_demo_settlement_receipt_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Historical DEMO settlement receipts are append-only'; END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_historical_demo_settlement_receipt_append_only
      BEFORE UPDATE OR DELETE ON trading.historical_demo_settlement_receipts
      FOR EACH ROW EXECUTE FUNCTION trading.reject_historical_demo_settlement_receipt_mutation()
    `);
    await q.query(`
      CREATE TRIGGER trg_historical_demo_settlement_receipt_no_truncate
      BEFORE TRUNCATE ON trading.historical_demo_settlement_receipts
      FOR EACH STATEMENT EXECUTE FUNCTION trading.reject_historical_demo_settlement_receipt_mutation()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM trading.historical_demo_settlement_receipts) THEN
        RAISE EXCEPTION 'Historical settlement evidence must be retained';
      END IF;
    END $$`);
    await q.query(
      'DROP TRIGGER trg_historical_demo_settlement_receipt_append_only ON trading.historical_demo_settlement_receipts',
    );
    await q.query(
      'DROP TRIGGER trg_historical_demo_settlement_receipt_no_truncate ON trading.historical_demo_settlement_receipts',
    );
    await q.query('DROP FUNCTION trading.reject_historical_demo_settlement_receipt_mutation()');
    await q.query('DROP TABLE trading.historical_demo_settlement_receipts');
  }
}
