import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ExecutionMode } from '../interfaces/execution-authority';

export enum TradingSessionStatus {
  ACTIVE = 'ACTIVE',
  PAUSED = 'PAUSED',
  SUSPENDED_RISK_LIMIT = 'SUSPENDED_RISK_LIMIT',
  SUSPENDED_BROKER = 'SUSPENDED_BROKER',
  ENDED = 'ENDED',
}

/**
 * TradingSession — THE authoritative execution target (Round 5, issue #295).
 *
 * (userId, sessionId, sessionGeneration, brokerConnectionId) identifies one
 * immutable execution target. RiskService and ExecutionService MUST use
 * session.brokerConnectionId — never findActiveConnectionForUser().
 *
 * CONCURRENT ACCOUNT AUTHORITY (2026-12-03): at most ONE NON-ENDED session per
 * LOGICAL BROKER ACCOUNT, enforced by two partial unique indexes:
 *   (user_id, logical_account_key) WHERE status <> 'ENDED' AND key IS NOT NULL
 *   (user_id, broker_connection_id) WHERE status <> 'ENDED'
 * "Non-ended" includes PAUSED and both SUSPENDED states, so Stop/Start cannot
 * manufacture a fresh session for an account and reset its risk limits.
 *
 * authorityGeneration (issue #298): monotonic counter advanced on explicit,
 * audited changes (mode change, connection switch, suspension/resume).
 * Outstanding RiskGrants and SEMI_AUTO confirmations bind the generation at
 * issuance; a mismatch invalidates them (never revived when switching back).
 *
 * executionMode (issue #298): PAPER_ONLY | SEMI_AUTO | FULL_AUTO — durable,
 * never inferred from connection.accountType. PAPER_ONLY is
 * database-authoritatively incapable of producing LIVE NEW exposure.
 *
 * See: docs/architecture/11-risk-engine-architecture.md §5.1
 */
@Entity({ name: 'trading_sessions', schema: 'trading' })
export class TradingSession {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  @Index()
  userId: string;

  @Column({ name: 'broker_connection_id', type: 'uuid' })
  brokerConnectionId: string;

  /**
   * Server-derived logical broker account identity copied from the connection
   * the session was opened from (never client-supplied). NULL only for legacy
   * rows whose connection carries no key; those are still covered by the
   * per-connection uniqueness index.
   */
  @Column({ name: 'logical_account_key', type: 'varchar', length: 255, nullable: true })
  logicalAccountKey: string | null;

  /** Durable execution mode — part of the session authority (issue #298). */
  @Column({
    name: 'execution_mode',
    type: 'varchar',
    length: 20,
    default: ExecutionMode.PAPER_ONLY,
  })
  executionMode: ExecutionMode;

  /** Monotonic session authority generation — invalidates outstanding
   *  RiskGrants / SEMI_AUTO confirmations when advanced (issue #298). */
  @Column({ name: 'authority_generation', type: 'integer', default: 1 })
  authorityGeneration: number;

  @Column({
    name: 'status',
    type: 'enum',
    enum: TradingSessionStatus,
    default: TradingSessionStatus.ACTIVE,
  })
  @Index()
  status: TradingSessionStatus;

  /** Snapshot of opening account balance for daily loss % calculation. Decimal string. */
  @Column({
    name: 'opening_balance',
    type: 'numeric',
    precision: 15,
    scale: 2,
    nullable: true,
  })
  openingBalance: string | null;

  // ─── Round-6 opening financial binding (issues #297/#312) ─────────────────

  /**
   * Coherent account currency from the SAME accepted versioned snapshot the
   * session opened from. NULL = legacy sessions opened before snapshot
   * authority (and sessions created without a financial binding) — NEVER a
   * synthesized 'USD': unknown stays unknown and fails closed where
   * currency identity is required.
   */
  @Column({ name: 'account_currency', type: 'varchar', length: 3, nullable: true })
  accountCurrency: string | null;

  /**
   * The accepted broker-account snapshot the session opened from — immutable
   * provenance for the opening balance/equity and the daily-risk-period
   * baseline. NULL = legacy sessions.
   */
  @Column({ name: 'opening_snapshot_id', type: 'uuid', nullable: true })
  openingSnapshotId: string | null;

  /** Generation of the opening snapshot (monotonic logical version). */
  @Column({ name: 'opening_snapshot_generation', type: 'integer', nullable: true })
  openingSnapshotGeneration: number | null;

  /** Peak equity seen during this session — used for drawdown calculation. Decimal string. */
  @Column({
    name: 'peak_equity',
    type: 'numeric',
    precision: 15,
    scale: 2,
    nullable: true,
  })
  peakEquity: string | null;

  /** Snapshot of the RiskProfile at session start for audit purposes. */
  @Column({ name: 'risk_profile_snapshot', type: 'jsonb', nullable: true })
  riskProfileSnapshot: Record<string, unknown> | null;

  @Column({ name: 'started_at', type: 'timestamptz', default: () => 'NOW()' })
  startedAt: Date;

  @Column({ name: 'ended_at', type: 'timestamptz', nullable: true })
  endedAt: Date | null;

  /**
   * Durable user intent: an explicit Stop AI Trading request requires every
   * AI-opened position from this session to be flattened. Reconciliation uses
   * this marker to catch late fills that surface after the initial stop scan.
   *
   * Default false preserves historical ENDED/suspended-session behavior.
   */
  @Column({ name: 'close_ai_positions_on_stop', type: 'boolean', default: false })
  closeAiPositionsOnStop: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
