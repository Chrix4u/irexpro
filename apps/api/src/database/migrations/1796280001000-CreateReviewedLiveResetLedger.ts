import type { MigrationInterface, QueryRunner } from 'typeorm';

/** Additive review evidence only. This migration does not change admission or trading. */
export class CreateReviewedLiveResetLedger1796280001000 implements MigrationInterface {
  name = 'CreateReviewedLiveResetLedger1796280001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE trading.reviewed_live_reset_approvals (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_user_id uuid NOT NULL,
        reviewer_user_id uuid NOT NULL CHECK (reviewer_user_id <> owner_user_id),
        logical_account_key varchar(200) NOT NULL CHECK (length(trim(logical_account_key)) > 0),
        currency varchar(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
        risk_period_date date NOT NULL,
        period_start timestamptz NOT NULL,
        period_end timestamptz NOT NULL,
        expires_at timestamptz NOT NULL,
        release_sha varchar(40) NOT NULL CHECK (release_sha ~ '^[a-f0-9]{40}$'),
        policy_fingerprint varchar(64) NOT NULL CHECK (policy_fingerprint ~ '^[a-f0-9]{64}$'),
        approved_whole_day_limit_usd numeric NOT NULL
          CHECK (approved_whole_day_limit_usd > 0 AND approved_whole_day_limit_usd < 'Infinity'::numeric),
        approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK (period_start < expires_at AND expires_at <= period_end),
        UNIQUE (owner_user_id, logical_account_key, currency, risk_period_date)
      );
      CREATE TABLE trading.reviewed_live_reset_revocations (
        approval_id uuid PRIMARY KEY REFERENCES trading.reviewed_live_reset_approvals(id),
        actor_user_id uuid NOT NULL,
        revoked_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE TABLE trading.reviewed_live_reset_receipts (
        approval_id uuid PRIMARY KEY REFERENCES trading.reviewed_live_reset_approvals(id),
        broker_connection_id uuid NOT NULL,
        request_id varchar(200) NOT NULL CHECK (request_id ~ '^[A-Za-z0-9._:-]{1,200}$'),
        release_sha varchar(40) NOT NULL,
        policy_fingerprint varchar(64) NOT NULL,
        reset_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE FUNCTION trading.refuse_reviewed_live_reset_evidence_mutation()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'Reviewed LIVE reset evidence is append-only';
      END;
      $$;
      CREATE FUNCTION trading.validate_reviewed_live_reset_receipt_insert()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        grant_row trading.reviewed_live_reset_approvals%ROWTYPE;
        observed_at timestamptz;
      BEGIN
        SELECT * INTO STRICT grant_row FROM trading.reviewed_live_reset_approvals
        WHERE id = NEW.approval_id FOR UPDATE;
        observed_at := clock_timestamp();
        IF grant_row.release_sha <> NEW.release_sha
          OR grant_row.policy_fingerprint <> NEW.policy_fingerprint
          OR grant_row.risk_period_date <> observed_at::date
          OR grant_row.period_start <> date_trunc('day', observed_at)
          OR grant_row.period_end <> date_trunc('day', observed_at) + interval '1 day'
          OR observed_at < grant_row.approved_at
          OR observed_at >= grant_row.expires_at
          OR EXISTS (SELECT 1 FROM trading.reviewed_live_reset_revocations WHERE approval_id = NEW.approval_id)
        THEN
          RAISE EXCEPTION 'A current independently reviewed LIVE reset approval is required';
        END IF;
        NEW.reset_at := observed_at;
        RETURN NEW;
      END;
      $$;
      CREATE FUNCTION trading.validate_reviewed_live_reset_revocation_insert()
      RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE
        grant_row trading.reviewed_live_reset_approvals%ROWTYPE;
      BEGIN
        SELECT * INTO STRICT grant_row FROM trading.reviewed_live_reset_approvals
        WHERE id = NEW.approval_id FOR UPDATE;
        IF NEW.actor_user_id NOT IN (grant_row.owner_user_id, grant_row.reviewer_user_id) THEN
          RAISE EXCEPTION 'Reviewed LIVE reset revocation is outside the approved scope';
        END IF;
        NEW.revoked_at := clock_timestamp();
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER reviewed_live_reset_receipts_validate
        BEFORE INSERT ON trading.reviewed_live_reset_receipts
        FOR EACH ROW EXECUTE FUNCTION trading.validate_reviewed_live_reset_receipt_insert();
      CREATE TRIGGER reviewed_live_reset_revocations_validate
        BEFORE INSERT ON trading.reviewed_live_reset_revocations
        FOR EACH ROW EXECUTE FUNCTION trading.validate_reviewed_live_reset_revocation_insert();
    `);
    for (const table of [
      'reviewed_live_reset_approvals',
      'reviewed_live_reset_revocations',
      'reviewed_live_reset_receipts',
    ] as const) {
      await queryRunner.query(`
        CREATE TRIGGER ${table}_immutable
          BEFORE UPDATE OR DELETE OR TRUNCATE ON trading.${table}
          FOR EACH STATEMENT EXECUTE FUNCTION trading.refuse_reviewed_live_reset_evidence_mutation()
      `);
    }
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      LOCK TABLE trading.reviewed_live_reset_receipts, trading.reviewed_live_reset_revocations,
        trading.reviewed_live_reset_approvals IN ACCESS EXCLUSIVE MODE;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM trading.reviewed_live_reset_approvals) THEN
          RAISE EXCEPTION 'Reviewed LIVE reset evidence must be retained';
        END IF;
      END $$;
      DROP TABLE trading.reviewed_live_reset_receipts;
      DROP TABLE trading.reviewed_live_reset_revocations;
      DROP TABLE trading.reviewed_live_reset_approvals;
      DROP FUNCTION trading.validate_reviewed_live_reset_receipt_insert();
      DROP FUNCTION trading.validate_reviewed_live_reset_revocation_insert();
      DROP FUNCTION trading.refuse_reviewed_live_reset_evidence_mutation();
    `);
  }
}
