/**
 * IREX-ATI-001 — ATI decision evidence entity (§8 persistence).
 *
 * One append-only row per ATI decision tick per position. The PG trigger in
 * the migration rejects UPDATE and DELETE — identical ledger discipline to
 * trading.apg_decision_evidence (APG-001 Phase 15).
 */
import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
} from 'typeorm';

@Entity({ name: 'ati_decision_evidence', schema: 'trading' })
@Index('ati_evidence_position_time_idx', ['positionId', 'tickObservedAt'])
@Index('ati_evidence_mode_idx', ['operatingMode'])
export class AtiDecisionEvidenceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 96 })
  decisionId: string;

  @Column({ name: 'position_id', type: 'varchar', length: 128 })
  positionId: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'instrument', type: 'varchar', length: 24 })
  instrument: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: string;

  @Column({ name: 'lifecycle_state', type: 'jsonb' })
  lifecycleState: Record<string, unknown>;

  @Column({ name: 'family', type: 'varchar', length: 8 })
  family: string;

  @Column({ name: 'action', type: 'varchar', length: 24 })
  action: string;

  @Column({ name: 'reason', type: 'varchar', length: 64 })
  reason: string;

  @Column({ name: 'explanation', type: 'text' })
  explanation: string;

  /** ISS selection snapshot (may be null on steady-state ticks). */
  @Column({ name: 'selection', type: 'jsonb', nullable: true })
  selection: Record<string, unknown> | null;

  /** ICPE counter evaluation snapshot (close/harvest ticks). */
  @Column({ name: 'counter_evaluation', type: 'jsonb', nullable: true })
  counterEvaluation: Record<string, unknown> | null;

  /** MHPE forecast summary (dominant direction + key horizons). */
  @Column({ name: 'forecast_summary', type: 'jsonb', nullable: true })
  forecastSummary: Record<string, unknown> | null;

  @Column({ name: 'operating_mode', type: 'varchar', length: 24 })
  operatingMode: string;

  @Column({ name: 'execution_status', type: 'varchar', length: 32 })
  executionStatus: string;

  @Column({ name: 'execution_detail', type: 'jsonb', nullable: true })
  executionDetail: Record<string, unknown> | null;

  @Column({ name: 'tick_observed_at', type: 'timestamptz' })
  tickObservedAt: Date;

  @CreateDateColumn({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;
}
