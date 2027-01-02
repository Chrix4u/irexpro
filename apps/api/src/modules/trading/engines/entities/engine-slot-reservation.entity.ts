/**
 * Durable engine-slot reservation. Solves the check-then-open race: two
 * engines polling the same census window could both pass an in-memory
 * check before either position exists. A reservation row inserted under
 * the SAME per-account advisory lock as the capital allocator makes the
 * census atomic: the second engine's census sees the first's reservation.
 *
 * Lifecycle: RESERVED → (trade opens → released) | (expires, bounded TTL).
 * Never mutated in place — released/expired rows are deleted; the audit
 * trail lives in the engine decision-evidence ledgers.
 */
import { Column, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'engine_slot_reservations', schema: 'trading' })
@Index('engine_slot_res_key_idx', ['reservationKey'], { unique: true })
@Index('engine_slot_res_scope_idx', ['userId', 'logicalAccountKey', 'engine'])
export class EngineSlotReservationEntity {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** sha256(userId:logicalAccountKey:engine:instrument:nonce) — idempotency anchor. */
  @Column({ name: 'reservation_key', type: 'varchar', length: 128 })
  reservationKey: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @Column({ name: 'logical_account_key', type: 'varchar', length: 255 })
  logicalAccountKey: string;

  @Column({ name: 'engine', type: 'varchar', length: 24 })
  engine: string;

  @Column({ name: 'instrument', type: 'varchar', length: 50 })
  instrument: string;

  @Column({ name: 'account_type', type: 'varchar', length: 8 })
  accountType: 'DEMO' | 'LIVE';

  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  /** Hard TTL — an unconverted reservation can never pin a slot forever. */
  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;
}
