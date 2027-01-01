/**
 * iRexPro Multi-Engine Runtime — per-user, per-account-type, per-engine
 * runtime configuration (DB-persisted).
 *
 * One row per (user, account type, engine): DEMO and LIVE engine sets are
 * fully independent (assignment §9). `enabled` is a USER PREFERENCE only —
 * it never confers execution authority (contracts I2); authority stays with
 * the execution-session mode, rollout policy phase, risk grants and the
 * fail-closed operating-mode envs.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { ENGINE_CODES, type EngineCode } from '../engine-contracts';

export type EngineAccountType = 'DEMO' | 'LIVE';

@Entity({ name: 'engine_runtime_configs', schema: 'trading' })
@Index('engine_cfg_unique', ['userId', 'accountType', 'engine'], { unique: true })
@Index('engine_cfg_user_idx', ['userId'])
export class EngineRuntimeConfigEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  /** DEMO and LIVE configurations are independent (§9). */
  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: EngineAccountType;

  @Column({ name: 'engine', type: 'varchar', length: 24 })
  engine: EngineCode;

  /** User toggle. Preference only — never execution authority. */
  @Column({ name: 'enabled', type: 'boolean', default: true })
  enabled: boolean;

  /** Clamped legal payload (engine-config-parser). Structured, never raw user JSON. */
  @Column({ name: 'config', type: 'jsonb' })
  config: Record<string, unknown>;

  /** Optimistic concurrency (ATI preference precedent). */
  @Column({ name: 'revision', type: 'integer', default: 0 })
  revision: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}

export function isEngineAccountType(value: unknown): value is EngineAccountType {
  return value === 'DEMO' || value === 'LIVE';
}

export function isEngineCodeValue(value: unknown): value is EngineCode {
  return typeof value === 'string' && (ENGINE_CODES as readonly string[]).includes(value);
}
