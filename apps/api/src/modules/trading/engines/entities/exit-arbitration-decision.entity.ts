/**
 * iRexPro Multi-Engine Runtime — append-only exit-arbitration evidence.
 *
 * Every resolved exit decision for an engine-owned position is recorded
 * exactly once: the winning source, the suppressed competing sources, and
 * the net-profit basis the decision was made on. Append-only by DB trigger
 * (F6B evidence precedent) — arbitration history is never rewritten.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'exit_arbitration_decisions', schema: 'trading' })
@Index('exit_arb_decision_id_idx', ['decisionId'], { unique: true })
@Index('exit_arb_owner_scope_idx', ['userId', 'accountType', 'engineCode'])
export class ExitArbitrationDecisionEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 128 })
  decisionId: string;

  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: 'DEMO' | 'LIVE';

  @Column({ name: 'engine_code', type: 'varchar', length: 24 })
  engineCode: string;

  /** Winning exit source (EXIT_ARBITRATION_SOURCES member). */
  @Column({ name: 'winner_source', type: 'varchar', length: 32 })
  winnerSource: string;

  /** Competing candidates that were deterministically suppressed. */
  @Column({ name: 'suppressed_sources', type: 'jsonb' })
  suppressedSources: string[];

  /** Net-profit basis at decision time (executable price, costs, projection). */
  @Column({ name: 'net_profit_basis', type: 'jsonb' })
  netProfitBasis: Record<string, unknown>;

  @Column({ name: 'decided_at', type: 'timestamptz' })
  decidedAt: Date;

  @Column({ name: 'recorded_at', type: 'timestamptz' })
  recordedAt: Date;
}
