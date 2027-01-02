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
  | 'CLOSED_RECOVERY_CAPACITY'
  /** Reconciliation: the trade reached a terminal state through a path outside the recovery manager. */
  | 'CLOSED_EXTERNAL';

@Entity({ name: 'smart_recovery_states', schema: 'trading' })
@Index('recovery_state_trade_idx', ['tradeId'], { unique: true })
@Index('recovery_state_engine_idx', ['engine', 'state'])
@Index('recovery_state_scope_idx', ['userId', 'accountType', 'engine', 'state'])
export class SmartRecoveryStateEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'engine', type: 'varchar', length: 24 })
  engine: 'RAPID_SCALPING' | 'EXTENDED_SCALPING';

  /** Account scope of the recovered position (migration 1799000007000; DEMO by construction, I5). */
  @Column({ name: 'account_type', type: 'varchar', length: 8, default: 'DEMO' })
  accountType: 'DEMO' | 'LIVE';

  /** Logical broker-account identity at handoff (NULL = legacy rows before the scope existed). */
  @Column({ name: 'logical_account_key', type: 'varchar', length: 255, nullable: true })
  logicalAccountKey: string | null;

  /**
   * The terminal recovery state the manager decided and dispatched; applied
   * ONLY once the trade is broker-confirmed CLOSED (its own dispatch, the
   * reconciliation sweep, or the trade.closed event). NULL = no pending close.
   */
  @Column({ name: 'pending_terminal_state', type: 'varchar', length: 32, nullable: true })
  pendingTerminalState: RecoveryState | null;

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
