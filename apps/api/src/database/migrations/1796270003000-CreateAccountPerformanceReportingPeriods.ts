import { MigrationInterface, QueryRunner } from 'typeorm';

/** Report periods are independent of balances, trading authority and risk/billing. */
export class CreateAccountPerformanceReportingPeriods1796270003000 implements MigrationInterface {
  name = 'CreateAccountPerformanceReportingPeriods1796270003000';

  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE trading.account_performance_reporting_periods (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL REFERENCES broker.broker_connections(id) ON DELETE RESTRICT,
        request_id uuid NOT NULL,
        starts_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (user_id,broker_connection_id,request_id)
      )
    `);
    await q.query(`
      CREATE INDEX idx_account_performance_reporting_periods_latest
      ON trading.account_performance_reporting_periods (user_id,broker_connection_id,starts_at DESC,id DESC)
    `);
    await q.query(`
      CREATE FUNCTION trading.reject_account_reporting_period_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Account reporting periods are append-only'; END;
      $$
    `);
    await q.query(`
      CREATE TRIGGER trg_account_reporting_periods_append_only
      BEFORE UPDATE OR DELETE ON trading.account_performance_reporting_periods
      FOR EACH ROW EXECUTE FUNCTION trading.reject_account_reporting_period_mutation()
    `);
    await q.query(`
      CREATE TRIGGER trg_account_reporting_periods_no_truncate
      BEFORE TRUNCATE ON trading.account_performance_reporting_periods
      FOR EACH STATEMENT EXECUTE FUNCTION trading.reject_account_reporting_period_mutation()
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM trading.account_performance_reporting_periods) THEN
        RAISE EXCEPTION 'Account reporting period history must be retained';
      END IF;
    END $$`);
    await q.query('DROP TABLE trading.account_performance_reporting_periods');
    await q.query('DROP FUNCTION trading.reject_account_reporting_period_mutation()');
  }
}
