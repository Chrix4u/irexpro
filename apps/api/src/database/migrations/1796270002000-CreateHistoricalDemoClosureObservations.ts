import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Authenticated historical position closure observations, not local order fills.
 * This deliberately leaves trading.orders, trading.trades and fill ledgers
 * untouched. No trading permission is derived from these receipts.
 */
export class CreateHistoricalDemoClosureObservations1796270002000 implements MigrationInterface {
  name = 'CreateHistoricalDemoClosureObservations1796270002000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.historical_demo_closure_observations (
        order_id uuid PRIMARY KEY REFERENCES trading.orders(id) ON DELETE RESTRICT,
        trade_id uuid NOT NULL UNIQUE REFERENCES trading.trades(id) ON DELETE RESTRICT,
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        native_position_id varchar(32) NOT NULL CHECK (native_position_id ~ '^[1-9][0-9]*$'),
        native_order_id varchar(32) NOT NULL CHECK (native_order_id ~ '^[1-9][0-9]*$'),
        native_deal_id varchar(32) NOT NULL CHECK (native_deal_id ~ '^[1-9][0-9]*$'),
        classification text NOT NULL CHECK (classification = 'PROVIDER_CLOSURE_LOCAL_REQUEST_UNPROVEN'),
        quantity numeric(10,4) NOT NULL CHECK (quantity > 0),
        price numeric(18,8) NOT NULL CHECK (price > 0),
        broker_executed_at timestamptz NOT NULL,
        native_snapshot_at timestamptz NOT NULL,
        account_identity_sha256 varchar(64) NOT NULL CHECK (account_identity_sha256 ~ '^[a-f0-9]{64}$'),
        plan_sha256 varchar(64) NOT NULL CHECK (plan_sha256 ~ '^[a-f0-9]{64}$'),
        receipt_sha256 varchar(64) NOT NULL CHECK (receipt_sha256 ~ '^[a-f0-9]{64}$'),
        maintenance_revision bigint NOT NULL CHECK (maintenance_revision > 0),
        recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (broker_connection_id,native_position_id),
        UNIQUE (broker_connection_id,native_order_id),
        UNIQUE (broker_connection_id,native_deal_id)
      )
    `);
    await q.query(`
      CREATE FUNCTION trading.reject_historical_demo_closure_observation_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Historical DEMO closure observations are append-only'; END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_historical_demo_closure_observation_append_only
      BEFORE UPDATE OR DELETE ON trading.historical_demo_closure_observations
      FOR EACH ROW EXECUTE FUNCTION trading.reject_historical_demo_closure_observation_mutation()
    `);
    await q.query(`
      CREATE TRIGGER trg_historical_demo_closure_observation_no_truncate
      BEFORE TRUNCATE ON trading.historical_demo_closure_observations
      FOR EACH STATEMENT EXECUTE FUNCTION trading.reject_historical_demo_closure_observation_mutation()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM trading.historical_demo_closure_observations) THEN
        RAISE EXCEPTION 'Historical closure evidence must be retained';
      END IF;
    END $$`);
    await q.query('DROP TABLE trading.historical_demo_closure_observations');
    await q.query('DROP FUNCTION trading.reject_historical_demo_closure_observation_mutation()');
  }
}
