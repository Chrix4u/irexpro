/**
 * Smart Recovery Manager — durable per-position recovery state
 * (restart-safe: state is rebuilt from this table after restart, §14).
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type RecoveryState =
  | 'RECOVERY_MONITORING'
  | 'HARVESTED'
  | 'CLOSED_THESIS_INVALID'
  | 'CLOSED_PROTECTIVE_LIMIT'
  | 'CLOSED_RECOVERY_TIMEOUT'
  | 'CLOSED_RECOVERY_CAPACITY';

@Entity({ name: 'smart_recovery_states', schema: 'trading' })
@Index('recovery_state_trade_idx', ['tradeId'], { unique: true })
@Index('recovery_state_engine_idx', ['engine', 'state'])
export class SmartRecoveryStateEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'engine', type: 'varchar', length: 24 })
  engine: 'RAPID_SCALPING' | 'EXTENDED_SCALPING';

  @Column({ name: 'instrument', type: 'varchar', length: 50 })
  instrument: string;

  @Column({ name: 'state', type: 'varchar', length: 32 })
  state: RecoveryState;

  @Column({ name: 'window_elapsed_at', type: 'timestamptz' })
  windowElapsedAt: Date;

  @Column({ name: 'decisions', type: 'integer', default: 0 })
  decisions: number;

  @Column({ name: 'last_rationale', type: 'text', nullable: true })
  lastRationale: string | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
