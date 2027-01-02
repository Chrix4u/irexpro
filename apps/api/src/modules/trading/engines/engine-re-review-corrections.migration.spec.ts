import type { QueryRunner } from 'typeorm';
import { AddSmartRecoveryAccountScope1799000007000 } from '../../../database/migrations/1799000007000-AddSmartRecoveryAccountScope';
import { CreateEngineShadowCounterfactuals1799000008000 } from '../../../database/migrations/1799000008000-CreateEngineShadowCounterfactuals';

/**
 * Re-review corrections migrations — additive-only contract with a full
 * rollback (rollback rehearsal contract, §14):
 *   - smart_recovery_states gains its account scope, the pending terminal
 *     state and the CLOSED_EXTERNAL reconciliation state;
 *   - the order-free SHADOW counterfactual store is research-only (DEMO-only
 *     CHECK, no execution columns).
 */
describe('engine re-review correction migrations', () => {
  function recorder() {
    const sql: string[] = [];
    const queryRunner = {
      query: jest.fn(async (statement: string) => {
        sql.push(String(statement));
        return [];
      }),
    } as unknown as QueryRunner;
    return { sql, queryRunner };
  }

  it('recovery account scope: additive columns, account-scoped index, CLOSED_EXTERNAL in the state CHECK', async () => {
    const { sql, queryRunner } = recorder();
    await new AddSmartRecoveryAccountScope1799000007000().up(queryRunner);
    const alter = sql.find((s) => s.includes('ALTER TABLE trading.smart_recovery_states'));
    expect(alter).toContain('ADD COLUMN IF NOT EXISTS account_type');
    expect(alter).toContain("CHECK (account_type IN ('DEMO', 'LIVE'))");
    expect(alter).toContain('ADD COLUMN IF NOT EXISTS logical_account_key');
    expect(alter).toContain('ADD COLUMN IF NOT EXISTS pending_terminal_state');
    expect(sql.some((s) => s.includes("'CLOSED_EXTERNAL'"))).toBe(true);
    expect(sql.some((s) => s.includes('CREATE INDEX IF NOT EXISTS recovery_state_scope_idx'))).toBe(
      true,
    );
    // No existing column is dropped or narrowed.
    expect(sql.some((s) => /DROP COLUMN/i.test(s))).toBe(false);
  });

  it('recovery account scope down() restores the prior constraint and columns', async () => {
    const { sql, queryRunner } = recorder();
    await new AddSmartRecoveryAccountScope1799000007000().down(queryRunner);
    expect(
      sql.some((s) => s.includes('DROP INDEX IF EXISTS trading.recovery_state_scope_idx')),
    ).toBe(true);
    expect(sql.some((s) => s.includes('DROP COLUMN IF EXISTS account_type'))).toBe(true);
    expect(sql.some((s) => s.includes('DROP COLUMN IF EXISTS logical_account_key'))).toBe(true);
    expect(sql.some((s) => s.includes('DROP COLUMN IF EXISTS pending_terminal_state'))).toBe(true);
    const check = sql.find((s) => s.includes('ADD CONSTRAINT smart_recovery_states_state_check'));
    expect(check).toBeDefined();
    expect(check).not.toContain('CLOSED_EXTERNAL');
  });

  it('shadow counterfactuals: DEMO-only, RSE/ESE-only, no execution columns, unique decision ids', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineShadowCounterfactuals1799000008000().up(queryRunner);
    const create = sql.find((s) =>
      s.includes('CREATE TABLE trading.engine_shadow_counterfactuals'),
    );
    expect(create).toBeDefined();
    expect(create).toContain("CHECK (account_type = 'DEMO')");
    expect(create).toContain("CHECK (engine_code IN ('RAPID_SCALPING', 'EXTENDED_SCALPING'))");
    expect(create).toContain("'RECOVERY_HARVESTED', 'RECOVERY_TIMEOUT'");
    // Research-only: no order/execution identifiers exist on the row.
    for (const forbidden of ['order_id', 'external_order_id', 'execution_', 'dispatch']) {
      expect(create).not.toContain(forbidden);
    }
    expect(
      sql.some((s) => s.includes('CREATE UNIQUE INDEX shadow_counterfactual_decision_idx')),
    ).toBe(true);
  });

  it('shadow counterfactuals down() drops the store', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineShadowCounterfactuals1799000008000().down(queryRunner);
    expect(
      sql.some((s) => s.includes('DROP TABLE IF EXISTS trading.engine_shadow_counterfactuals')),
    ).toBe(true);
  });
});
