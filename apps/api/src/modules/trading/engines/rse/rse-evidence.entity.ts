/**
 * RSE decision evidence — append-only research/ops ledger (F6B precedent).
 * Every entry qualification, dispatch, harvest decision, recovery handoff
 * and contained error is recorded exactly once per decision id.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export type RseEvidenceKind =
  | 'ENTRY_QUALIFIED'
  | 'ENTRY_DISPATCHED'
  | 'ENTRY_REJECTED'
  | 'HARVEST'
  | 'HANDOFF_RECOVERY'
  | 'CONTAINED_ERROR';

@Entity({ name: 'rse_decision_evidence', schema: 'trading' })
@Index('rse_evidence_decision_id_idx', ['decisionId'], { unique: true })
@Index('rse_evidence_owner_scope_idx', ['userId', 'accountType', 'instrument'])
export class RseDecisionEvidenceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 128 })
  decisionId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: 'DEMO' | 'LIVE';

  @Column({ name: 'operating_mode', type: 'varchar', length: 12 })
  operatingMode: string;

  @Column({ name: 'instrument', type: 'varchar', length: 50 })
  instrument: string;

  @Column({ name: 'kind', type: 'varchar', length: 24 })
  kind: RseEvidenceKind;

  @Column({ name: 'payload', type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
