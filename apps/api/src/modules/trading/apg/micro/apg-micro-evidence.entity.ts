/**
 * Micro-horizon APG shadow evidence — append-only, SHADOW-only research
 * ledger (F6B evidence precedent). operating_mode is CHECK-constrained to
 * 'SHADOW' at the database level: the candidate structurally cannot record
 * an executing decision.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'apg_micro_shadow_evidence', schema: 'trading' })
@Index('apg_micro_ev_decision_id_idx', ['decisionId'], { unique: true })
@Index('apg_micro_ev_owner_scope_idx', ['userId', 'instrument'])
export class ApgMicroShadowEvidenceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 128 })
  decisionId: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'instrument', type: 'varchar', length: 50 })
  instrument: string;

  @Column({ name: 'operating_mode', type: 'varchar', length: 8, default: 'SHADOW' })
  operatingMode: 'SHADOW';

  @Column({ name: 'action', type: 'varchar', length: 20 })
  action: 'MICRO_HOLD' | 'MICRO_LOCK' | 'MICRO_HARVEST_NOW';

  @Column({ name: 'policy_version', type: 'varchar', length: 32 })
  policyVersion: string;

  @Column({ name: 'payload', type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ name: 'observed_at', type: 'timestamptz' })
  observedAt: Date;

  @Column({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;
}
