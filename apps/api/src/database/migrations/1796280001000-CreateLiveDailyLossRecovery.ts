import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateLiveDailyLossRecovery1796280001000 implements MigrationInterface {
  name = 'CreateLiveDailyLossRecovery1796280001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
CREATE TABLE trading.live_daily_loss_recovery_approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  broker_connection_id uuid NOT NULL,
  logical_account_key text NOT NULL,
  account_currency text NOT NULL,
  account_type text NOT NULL DEFAULT 'LIVE' CHECK (account_type = 'LIVE'),
  risk_period_date date NOT NULL,
  risk_profile_revision integer NOT NULL CHECK (risk_profile_revision > 0),
  broker_credential_generation integer NOT NULL CHECK (broker_credential_generation >= 0),
  recorded_historical_loss_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (recorded_historical_loss_usd >= 0),
  daily_loss_limit_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (daily_loss_limit_usd >= 0),
  additional_risk_budget_usd numeric(18, 4) NOT NULL CHECK (additional_risk_budget_usd > 0),
  post_auth_baseline_loss_usd numeric(18, 4) NOT NULL DEFAULT 0 CHECK (post_auth_baseline_loss_usd >= 0),
  approval_reference text NOT NULL UNIQUE,
  approved_by text NOT NULL,
  verification_method text NOT NULL DEFAULT 'STEP_UP',
  acknowledged boolean NOT NULL DEFAULT true CHECK (acknowledged = true),
  idempotency_key text NOT NULL,
  reconciliation_verified_at timestamptz NOT NULL,
  allocation_guard_reviewed_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('APPROVED', 'CONSUMED', 'REVOKED', 'EXPIRED')),
  authorized_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_request_id text NULL,
  consumed_at timestamptz NULL,
  revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (expires_at > authorized_at),
  CHECK ((consumed_request_id IS NULL) = (consumed_at IS NULL)),
  CHECK (status <> 'CONSUMED' OR consumed_at IS NOT NULL)
);

CREATE UNIQUE INDEX uq_live_recovery_approval_active_scope
  ON trading.live_daily_loss_recovery_approvals (
    user_id, broker_connection_id, logical_account_key, account_currency, risk_period_date
  )
  WHERE status IN ('APPROVED', 'CONSUMED') AND revoked_at IS NULL;

CREATE UNIQUE INDEX uq_live_recovery_approval_idempotency
  ON trading.live_daily_loss_recovery_approvals (user_id, broker_connection_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE trading.daily_loss_protection_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  broker_connection_id uuid NOT NULL,
  logical_account_key text NOT NULL,
  account_currency text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
  mode text NOT NULL CHECK (mode IN ('AUTOMATIC_PROTECTION', 'OWNER_DECISION', 'DISABLED')),
  configured_daily_loss_percent numeric(10, 4) NULL CHECK (configured_daily_loss_percent IS NULL OR configured_daily_loss_percent > 0),
  configured_daily_loss_usd numeric(18, 4) NULL CHECK (configured_daily_loss_usd IS NULL OR configured_daily_loss_usd > 0),
  acknowledged boolean NOT NULL CHECK (acknowledged = true),
  verification_method text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, broker_connection_id, logical_account_key, account_currency, account_type)
);

CREATE TABLE trading.daily_loss_protection_settings_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  broker_connection_id uuid NOT NULL,
  logical_account_key text NOT NULL,
  account_currency text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('DEMO', 'LIVE')),
  previous_mode text NULL,
  new_mode text NOT NULL CHECK (new_mode IN ('AUTOMATIC_PROTECTION', 'OWNER_DECISION', 'DISABLED')),
  configured_daily_loss_percent numeric(10, 4) NULL,
  configured_daily_loss_usd numeric(18, 4) NULL,
  acknowledged boolean NOT NULL CHECK (acknowledged = true),
  verification_method text NOT NULL,
  changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_daily_loss_protection_settings_audit_append_only
BEFORE UPDATE OR DELETE ON trading.daily_loss_protection_settings_audit
FOR EACH ROW EXECUTE FUNCTION trading.reject_daily_loss_protection_decision_mutation();
`);
  }

  async down(): Promise<void> {
    // Runtime rollback leaves the additive schema and all owner evidence intact.
    throw new Error(
      'LIVE recovery evidence is retained; roll back the runtime, not this migration',
    );
  }
}
