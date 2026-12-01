import { MigrationInterface, QueryRunner } from 'typeorm';

/** Separate account-local user preferences from the executable risk profile. */
export class AddAccountLiveRiskPolicyProposal1796155200000 implements MigrationInterface {
  name = 'AddAccountLiveRiskPolicyProposal1796155200000';
  async up(q: QueryRunner): Promise<void> {
    await q.query(
      'ALTER TABLE trading.risk_profiles ADD COLUMN IF NOT EXISTS approved_live_risk_policy jsonb',
    );
    await q.query(
      `ALTER TABLE trading.capital_budgets ADD COLUMN IF NOT EXISTS live_risk_policy_proposal jsonb`,
    );
  }
  async down(q: QueryRunner): Promise<void> {
    await q.query(
      'ALTER TABLE trading.risk_profiles DROP COLUMN IF EXISTS approved_live_risk_policy',
    );
    await q.query(
      `ALTER TABLE trading.capital_budgets DROP COLUMN IF EXISTS live_risk_policy_proposal`,
    );
  }
}
