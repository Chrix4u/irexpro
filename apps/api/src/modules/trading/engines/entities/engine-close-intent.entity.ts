/**
 * iRexPro Multi-Engine Runtime — durable trade-level close coordination
 * (architect-review P0-5).
 *
 * ONE authoritative close intent per trade. Competing exit sources raise
 * candidates through ExitArbitrationService; the intent row records which
 * source currently owns the close (fixed priority, upgrades allowed toward
 * more protective sources), how many dispatch attempts were made, and the
 * broker-confirmed terminal state. State machine:
 *
 *   RAISED ──dispatch──▶ DISPATCHED ──broker-confirmed close──▶ CONFIRMED
 *     ▲                     │
 *     └──stale retry────────┘ (closeTrade idempotency + CAS make retries safe)
 *
 * Any path may converge the intent to CONFIRMED: the coordinator's own
 * closeTrade completion, a competing close observed on the next pass
 * (trade already terminal), or the trade.closed reconciliation event.
 * The intent is never marked CONFIRMED without a broker-confirmed terminal
 * trade state (CLOSED), mirroring "reconciliation before CLOSED".
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const ENGINE_CLOSE_INTENT_STATES = [
  'RAISED',
  'DISPATCHED',
  'CONFIRMED',
  'ABANDONED',
] as const;
export type EngineCloseIntentState = (typeof ENGINE_CLOSE_INTENT_STATES)[number];

export interface EngineCloseIntentRaise {
  source: string;
  priority: number;
  raisedAtMs: number;
  rationale: string;
  decisionId: string;
}

@Entity({ name: 'engine_close_intents', schema: 'trading' })
@Index('engine_close_intents_trade_id_idx', ['tradeId'], { unique: true })
@Index('engine_close_intents_owner_scope_idx', ['userId', 'accountType', 'engineCode'])
export class EngineCloseIntentEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** One authoritative close intent per trade (unique). */
  @Column({ name: 'trade_id', type: 'uuid' })
  tradeId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: 'DEMO' | 'LIVE';

  @Column({ name: 'engine_code', type: 'varchar', length: 24 })
  engineCode: string;

  /** Current authoritative winner (EXIT_ARBITRATION_SOURCES member). */
  @Column({ name: 'winner_source', type: 'varchar', length: 32 })
  winnerSource: string;

  /** Fixed-priority rank of the current winner (lower = more protective). */
  @Column({ name: 'winner_priority', type: 'integer' })
  winnerPriority: number;

  /** Decision id of the latest raise (source-free, per-second bucket). */
  @Column({ name: 'decision_id', type: 'varchar', length: 128 })
  decisionId: string;

  @Column({ name: 'state', type: 'varchar', length: 16 })
  state: EngineCloseIntentState;

  /** Close dispatch attempts (safe retry: closeTrade attempts are idempotent). */
  @Column({ name: 'attempts', type: 'integer', default: 0 })
  attempts: number;

  /** Append-only raise history (every arbitration that touched this trade). */
  @Column({ name: 'raise_history', type: 'jsonb' })
  raiseHistory: EngineCloseIntentRaise[];

  @Column({ name: 'last_raised_at', type: 'timestamptz' })
  lastRaisedAt: Date;

  @Column({ name: 'dispatched_at', type: 'timestamptz', nullable: true })
  dispatchedAt: Date | null;

  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;

  @Column({ name: 'close_reason', type: 'varchar', length: 48, nullable: true })
  closeReason: string | null;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
