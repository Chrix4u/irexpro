/**
 * Durable order-free counterfactual SHADOW lifecycle (architect re-review,
 * research/acceptance). One row per SHADOW-qualified engine entry; the
 * virtual lifecycle is marked from REAL quotes by the runtime driver's
 * monitor pass. No execution surface: nothing in this module can place,
 * modify or close a broker order.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export const SHADOW_COUNTERFACTUAL_OPEN_STATES = ['OPEN', 'RECOVERY_MONITORING'] as const;
export const SHADOW_COUNTERFACTUAL_STATES = [
  ...SHADOW_COUNTERFACTUAL_OPEN_STATES,
  'HARVESTED',
  'STOPPED',
  'TAKE_PROFIT',
  'RECOVERY_HARVESTED',
  'RECOVERY_TIMEOUT',
] as const;
export type ShadowCounterfactualState = (typeof SHADOW_COUNTERFACTUAL_STATES)[number];

@Entity({ name: 'engine_shadow_counterfactuals', schema: 'trading' })
@Index('shadow_counterfactual_decision_idx', ['decisionId'], { unique: true })
@Index('shadow_counterfactual_open_idx', ['brokerConnectionId', 'instrument', 'state'])
@Index('shadow_counterfactual_owner_idx', ['userId', 'accountType', 'engineCode', 'state'])
export class EngineShadowCounterfactualEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'decision_id', type: 'varchar', length: 128 })
  decisionId: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: 'DEMO';

  @Column({ name: 'broker_connection_id', type: 'uuid' })
  brokerConnectionId: string;

  @Column({ name: 'engine_code', type: 'varchar', length: 24 })
  engineCode: 'RAPID_SCALPING' | 'EXTENDED_SCALPING';

  @Column({ name: 'instrument', type: 'varchar', length: 50 })
  instrument: string;

  @Column({ name: 'direction', type: 'varchar', length: 10 })
  direction: 'BUY' | 'SELL';

  @Column({ name: 'lots', type: 'numeric', precision: 10, scale: 4 })
  lots: string;

  /** Units (lots × contract size); NULL when the contract size was unprovable (price-only research). */
  @Column({ name: 'units', type: 'numeric', precision: 18, scale: 8, nullable: true })
  units: string | null;

  @Column({ name: 'contract_size', type: 'numeric', precision: 18, scale: 8, nullable: true })
  contractSize: string | null;

  @Column({ name: 'account_currency', type: 'varchar', length: 3, nullable: true })
  accountCurrency: string | null;

  @Column({ name: 'conversion_rate', type: 'numeric', precision: 18, scale: 8, nullable: true })
  conversionRate: string | null;

  /** Executable entry: ask for BUY, bid for SELL. */
  @Column({ name: 'entry_price', type: 'numeric', precision: 18, scale: 8 })
  entryPrice: string;

  @Column({ name: 'stop_loss', type: 'numeric', precision: 18, scale: 8 })
  stopLoss: string;

  @Column({ name: 'take_profit', type: 'numeric', precision: 18, scale: 8 })
  takeProfit: string;

  @Column({ name: 'target_net', type: 'numeric', precision: 18, scale: 8, nullable: true })
  targetNet: string | null;

  @Column({ name: 'harvest_window_seconds', type: 'integer' })
  harvestWindowSeconds: number;

  @Column({ name: 'max_recovery_seconds', type: 'integer' })
  maxRecoverySeconds: number;

  @Column({ name: 'state', type: 'varchar', length: 32 })
  state: ShadowCounterfactualState;

  @Column({ name: 'opened_at', type: 'timestamptz' })
  openedAt: Date;

  @Column({ name: 'window_elapsed_at', type: 'timestamptz', nullable: true })
  windowElapsedAt: Date | null;

  @Column({ name: 'closed_at', type: 'timestamptz', nullable: true })
  closedAt: Date | null;

  @Column({ name: 'peak_net_pnl', type: 'numeric', precision: 18, scale: 8, nullable: true })
  peakNetPnl: string | null;

  @Column({ name: 'last_net_pnl', type: 'numeric', precision: 18, scale: 8, nullable: true })
  lastNetPnl: string | null;

  @Column({ name: 'close_net_pnl', type: 'numeric', precision: 18, scale: 8, nullable: true })
  closeNetPnl: string | null;

  @Column({ name: 'close_reason', type: 'varchar', length: 48, nullable: true })
  closeReason: string | null;

  @Column({ name: 'observations', type: 'integer', default: 0 })
  observations: number;

  @Column({ name: 'payload', type: 'jsonb' })
  payload: Record<string, unknown>;

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
