import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Multi-engine APG (§6.1, P0-6): persist the strategy-aware engine-policy
 * resolution on every APG decision-evidence row (profile, feature source,
 * resolved-from attribution, execution qualification). Additive, nullable —
 * legacy rows keep NULL.
 */
export class AddApgEnginePolicyEvidence1799000006500 implements MigrationInterface {
  name = 'AddApgEnginePolicyEvidence1799000006500';

  async up(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE trading.apg_decision_evidence ADD COLUMN engine_policy jsonb NULL`,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(
      `ALTER TABLE trading.apg_decision_evidence DROP COLUMN IF EXISTS engine_policy`,
    );
  }
}
