/**
 * IREX-ATI-001 §9 — Per-user ATI runtime preferences (DB-persisted).
 *
 * The user-facing strategy preference is stored PER ACCOUNT TYPE (DEMO and
 * LIVE independent, §9). Operational modes (SHADOW / DEMO_ACTIVE) remain
 * env-controlled deploy-time settings — the UI preference can only NARROW
 * what the selector may choose, never widen execution authority.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

@Entity({ name: 'ati_runtime_preferences', schema: 'trading' })
@Index('ati_prefs_user_idx', ['userId'])
export class AtiRuntimePreferencesEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid', unique: true })
  userId: string;

  /** §9 user strategy options — DEMO account type. */
  @Column({
    name: 'demo_strategy_mode',
    type: 'varchar',
    length: 32,
    default: 'INTELLIGENT_AUTOMATIC',
  })
  demoStrategyMode: string;

  /** §9 user strategy options — LIVE account type (independent). */
  @Column({
    name: 'live_strategy_mode',
    type: 'varchar',
    length: 32,
    default: 'INTELLIGENT_AUTOMATIC',
  })
  liveStrategyMode: string;

  /** Dashboard display preferences (forecast panel default open, etc.). */
  @Column({ name: 'ui_preferences', type: 'jsonb', default: '{}' })
  uiPreferences: Record<string, unknown>;

  @Column({ name: 'revision', type: 'integer', default: 0 })
  revision: number;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
