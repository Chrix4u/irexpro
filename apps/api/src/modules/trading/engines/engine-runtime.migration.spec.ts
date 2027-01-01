import type { QueryRunner } from 'typeorm';
import { CreateEngineRuntimeFoundation1799000000000 } from '../../../database/migrations/1799000000000-CreateEngineRuntimeFoundation';
import { CreateExitArbitrationEvidence1799000001000 } from '../../../database/migrations/1799000001000-CreateExitArbitrationEvidence';
import { CreateEngineCloseIntents1799000001500 } from '../../../database/migrations/1799000001500-CreateEngineCloseIntents';
import { CreateEngineSlotReservations1799000002000 } from '../../../database/migrations/1799000002000-CreateEngineSlotReservations';

/**
 * Multi-engine runtime foundation migrations — additive-only contract:
 * no existing table is modified except the documented additive
 * engine-ownership columns on trading.trades; every down() restores the
 * prior schema (rollback rehearsal contract, §14).
 */
describe('engine runtime foundation migrations', () => {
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

  it('engine_runtime_configs: unique per (user, account type, engine) + legal CHECK sets', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineRuntimeFoundation1799000000000().up(queryRunner);
    const create = sql.find((s) => s.includes('CREATE TABLE trading.engine_runtime_configs'));
    expect(create).toBeDefined();
    expect(create).toContain('UNIQUE (user_id, account_type, engine)');
    expect(create).toContain("CHECK (account_type IN ('DEMO', 'LIVE'))");
    expect(create).toContain(
      "CHECK (engine IN ('STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING'))",
    );
    // Additive engine-ownership columns on trades (nullable — legacy rows keep NULL).
    const alter = sql.find((s) => s.includes('ALTER TABLE trading.trades'));
    expect(alter).toContain('ADD COLUMN engine_code varchar(24) NULL');
    expect(alter).toContain('ADD COLUMN exit_decision_id varchar(128) NULL');
    // Entry decision ids unique per position lifecycle (idempotency anchor).
    expect(
      sql.find((s) => s.includes('CREATE UNIQUE INDEX trades_entry_decision_id_idx')),
    ).toBeDefined();
  });

  it('foundation down() reverts every change (rollback contract)', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineRuntimeFoundation1799000000000().down(queryRunner);
    expect(sql.some((s) => s.includes('DROP TABLE IF EXISTS trading.engine_runtime_configs'))).toBe(
      true,
    );
    expect(sql.some((s) => s.includes('DROP COLUMN IF EXISTS engine_code'))).toBe(true);
    expect(sql.some((s) => s.includes('DROP INDEX IF EXISTS trading.trades_engine_code_idx'))).toBe(
      true,
    );
  });

  it('exit arbitration evidence: append-only ledger with unique decision ids', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateExitArbitrationEvidence1799000001000().up(queryRunner);
    expect(
      sql.find((s) => s.includes('CREATE TABLE trading.exit_arbitration_decisions')),
    ).toBeDefined();
    expect(
      sql.find((s) => s.includes('CREATE UNIQUE INDEX exit_arb_decision_id_idx')),
    ).toBeDefined();
    const trigger = sql.find((s) => s.includes('CREATE TRIGGER trg_exit_arb_append_only'));
    expect(trigger).toBeDefined();
    // Append-only trigger fires on UPDATE and DELETE.
    expect(sql.join('\n')).toContain(
      'BEFORE UPDATE OR DELETE ON trading.exit_arbitration_decisions',
    );
  });

  it('slot reservations: unique reservation keys + TTL sweep index (race-free coordination)', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineSlotReservations1799000002000().up(queryRunner);
    const create = sql.find((s) => s.includes('CREATE TABLE trading.engine_slot_reservations'));
    expect(create).toContain('CONSTRAINT engine_slot_res_key_unique UNIQUE (reservation_key)');
    expect(sql.find((s) => s.includes('CREATE INDEX engine_slot_res_expires_idx'))).toBeDefined();
  });

  it('close intents: ONE authoritative intent per trade with a lifecycle state machine (P0-5)', async () => {
    const { sql, queryRunner } = recorder();
    await new CreateEngineCloseIntents1799000001500().up(queryRunner);
    const create = sql.find((s) => s.includes('CREATE TABLE trading.engine_close_intents'));
    expect(create).toBeDefined();
    expect(create).toContain("CHECK (state IN ('RAISED', 'DISPATCHED', 'CONFIRMED', 'ABANDONED'))");
    expect(
      sql.find((s) => s.includes('CREATE UNIQUE INDEX engine_close_intents_trade_id_idx')),
    ).toBeDefined();
    // Partial index over unresolved intents (coordination sweeps).
    expect(
      sql.find((s) => s.includes('CREATE INDEX engine_close_intents_state_idx')),
    ).toBeDefined();
    // Rollback contract.
    const down = recorder();
    await new CreateEngineCloseIntents1799000001500().down(down.queryRunner);
    expect(
      down.sql.some((s) => s.includes('DROP TABLE IF EXISTS trading.engine_close_intents')),
    ).toBe(true);
  });
});
