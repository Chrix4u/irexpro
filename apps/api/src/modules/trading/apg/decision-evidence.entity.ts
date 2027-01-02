/**
 * IREX-APG-001 — Decision Evidence & Audit Store entity (Phase 15).
 *
 * One append-only row per guardian decision (5s cadence per position). The PG
 * trigger in the migration rejects UPDATE and DELETE — the same ledger
 * discipline as the PR #1074 decision table.
 */
import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'apg_decision_evidence', schema: 'trading' })
@Index('apg_evidence_position_time_idx', ['positionId', 'tickObservedAt'])
@Index('apg_evidence_trade_idx', ['tradeId'])
@Index('apg_evidence_mode_idx', ['operatingMode'])
export class ApgDecisionEvidenceEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 96 })
  decisionId: string;

  @Column({ name: 'position_id', type: 'varchar', length: 128 })
  positionId: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'account_key', type: 'varchar', length: 128 })
  accountKey: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: string;

  @Column({ name: 'account_currency', type: 'varchar', length: 8 })
  accountCurrency: string;

  @Column({ name: 'broker_id', type: 'varchar', length: 48 })
  brokerId: string;

  @Column({ name: 'instrument', type: 'varchar', length: 24 })
  instrument: string;

  @Column({ name: 'feature_schema_version', type: 'varchar', length: 32 })
  featureSchemaVersion: string;

  /** Full decision-time feature snapshot (availability flags included). */
  @Column({ name: 'features', type: 'jsonb' })
  features: Record<string, unknown>;

  /** Lifecycle phase + recovery attempt state at decision time. */
  @Column({ name: 'lifecycle_state', type: 'jsonb' })
  lifecycleState: Record<string, unknown>;

  @Column({ name: 'situation_class', type: 'varchar', length: 32 })
  situationClass: string;

  @Column({ name: 'detector_confidence', type: 'numeric', precision: 6, scale: 4, nullable: true })
  detectorConfidence: string | null;

  @Column({ name: 'recovery_probabilities', type: 'jsonb' })
  recoveryProbabilities: Record<string, unknown>;

  @Column({ name: 'expected_exit_value', type: 'jsonb', nullable: true })
  expectedExitValue: Record<string, unknown> | null;

  @Column({ name: 'giveback_floor_r', type: 'numeric', precision: 10, scale: 4, nullable: true })
  givebackFloorR: string | null;

  @Column({ name: 'selected_action', type: 'varchar', length: 16 })
  selectedAction: string;

  @Column({ name: 'reason_codes', type: 'jsonb' })
  reasonCodes: string[];

  /**
   * Multi-engine runtime (§6.1, P0-6): the strategy-aware profile the
   * decision was resolved under (profile, feature source, resolved-from,
   * execution qualification). NULL on legacy rows.
   */
  @Column({ name: 'engine_policy', type: 'jsonb', nullable: true })
  enginePolicy: Record<string, unknown> | null;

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

/** Model registry row: versioned predictive artifacts with mode pinning. */
@Entity({ name: 'apg_model_registry', schema: 'trading' })
@Index('apg_model_version_idx', ['modelKind', 'version'], { unique: true })
export class ApgModelRegistryEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'model_kind', type: 'varchar', length: 48 })
  modelKind: string;

  @Column({ name: 'version', type: 'varchar', length: 64 })
  version: string;

  /** sha256 of the artifact; promotion requires a matching file hash. */
  @Column({ name: 'artifact_sha256', type: 'varchar', length: 64 })
  artifactSha256: string;

  /** SHADOW | DEMO_ELIGIBLE | RETIRED — never LIVE from this subsystem. */
  @Column({ name: 'qualification', type: 'varchar', length: 16 })
  qualification: string;

  @Column({ name: 'training_window', type: 'varchar', length: 64 })
  trainingWindow: string;

  @Column({ name: 'metrics', type: 'jsonb' })
  metrics: Record<string, unknown>;

  @Column({ name: 'registered_at', type: 'timestamptz' })
  registeredAt: Date;
}
