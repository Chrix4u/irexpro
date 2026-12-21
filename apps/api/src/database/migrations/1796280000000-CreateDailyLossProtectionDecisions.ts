import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Durable, append-only owner decision ledger for the account-scoped
 * daily-loss protection workflow.
 *
 * DESIGN CONTRACT (see docs/risk/daily-loss-protection-owner-workflow.md)
 * ─────────────────────────────────────────────────────────────────────
 *  - One row per recorded owner decision (KEEP_PROTECTION or
 *    RESET_AND_RESUME) for one exact broker account and its applicable risk day.
 *  - The ledger NEVER stores or mutates financial state: historical P&L,
 *    accounting records and the daily-loss measurement live exclusively in
 *    trading.trades / daily_loss_resets. This table records the owner's
 *    explicit acknowledgement and the protection facts they saw.
 *  - (user_id, request_id) is UNIQUE: duplicate submissions of the same
 *    request (double-click, retry, redelivery) converge on the first
 *    recorded decision — idempotent, never a second state change.
 *  - APPEND-ONLY: rows can never be updated or deleted. Corrections are new
 *    rows; the audit trail can never be rewritten after the fact.
 *  - Remaining wait is captured at decision time so later period transitions
 *    in the applicable risk day never rewrite what the owner was told.
 */
export class CreateDailyLossProtectionDecisions1796280000000 implements MigrationInterface {
  name = 'CreateDailyLossProtectionDecisions1796280000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE trading.daily_loss_protection_decisions (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        broker_connection_id uuid NOT NULL,
        logical_account_key varchar(200) NOT NULL,
        account_currency varchar(3) NOT NULL,
        account_type varchar(4) NOT NULL CHECK (account_type IN ('DEMO','LIVE')),
        risk_period_date date NOT NULL,
        action varchar(32) NOT NULL
          CHECK (action IN ('KEEP_PROTECTION','RESET_AND_RESUME')),
        request_id varchar(200) NOT NULL,
        protection_state varchar(16) NOT NULL
          CHECK (protection_state IN ('ACTIVE','NOT_TRIGGERED','UNAVAILABLE')),
        recorded_loss_usd numeric(18,2) NOT NULL CHECK (recorded_loss_usd >= 0),
        remaining_wait_seconds integer NOT NULL CHECK (remaining_wait_seconds >= 0),
        reset_applied boolean NOT NULL DEFAULT false,
        decision_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        created_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT uq_daily_loss_protection_decisions_request
          UNIQUE (user_id, request_id)
      )
    `);
    // The durable claim commits before the existing DEMO reset delegate runs.
    // A crash between delegation and receipt creation cannot replay this request.
    await queryRunner.query(`
      CREATE TABLE trading.daily_loss_protection_requests (
        user_id uuid NOT NULL,
        request_id varchar(200) NOT NULL,
        broker_connection_id uuid NOT NULL,
        logical_account_key varchar(200) NOT NULL,
        account_currency varchar(3) NOT NULL,
        action varchar(32) NOT NULL CHECK (action IN ('KEEP_PROTECTION','RESET_AND_RESUME')),
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (user_id, request_id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX idx_daily_loss_protection_decisions_scope
        ON trading.daily_loss_protection_decisions
        (user_id, broker_connection_id, risk_period_date)
    `);
    await queryRunner.query(`
      CREATE FUNCTION trading.reject_daily_loss_protection_decision_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Daily-loss protection decisions are append-only'; END;
      $$
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_daily_loss_protection_requests_append_only
      BEFORE UPDATE OR DELETE ON trading.daily_loss_protection_requests
      FOR EACH ROW EXECUTE FUNCTION trading.reject_daily_loss_protection_decision_mutation()
    `);
    await queryRunner.query(`
      CREATE TRIGGER trg_daily_loss_protection_decisions_append_only
      BEFORE UPDATE OR DELETE ON trading.daily_loss_protection_decisions
      FOR EACH ROW EXECUTE FUNCTION trading.reject_daily_loss_protection_decision_mutation()
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // Runtime rollback retains this additive evidence. Never destroy owner
    // decisions (the same contract as the LIVE protection receipts).
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM trading.daily_loss_protection_decisions) THEN
          RAISE EXCEPTION 'Daily-loss protection decisions must be retained';
        END IF;
      END $$`);
    await queryRunner.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM trading.daily_loss_protection_requests) THEN
          RAISE EXCEPTION 'Daily-loss protection request claims must be retained';
        END IF;
      END $$
    `);
    await queryRunner.query('DROP TABLE trading.daily_loss_protection_requests');
    await queryRunner.query(
      'DROP TRIGGER trg_daily_loss_protection_decisions_append_only ON trading.daily_loss_protection_decisions',
    );
    await queryRunner.query(
      'DROP FUNCTION trading.reject_daily_loss_protection_decision_mutation()',
    );
    await queryRunner.query('DROP TABLE trading.daily_loss_protection_decisions');
  }
}
