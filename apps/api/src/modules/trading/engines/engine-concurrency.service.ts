/**
 * Engine concurrency coordinator service — account-level, race-free slot
 * allocation for the NEW engines (RSE/ESE).
 *
 * Scope decision (preserving existing functionality, assignment §7/§8):
 *   - STANDARD_AI entries keep their EXISTING pipeline untouched (risk
 *     engine + capital allocation). Its positions still COUNT toward the
 *     account census that gates new-engine entries.
 *   - Every RSE/ESE entry MUST first reserve a slot here. Reservation and
 *     census run inside ONE transaction guarded by the SAME
 *     pg_advisory_xact_lock key as the capital allocator, so no two
 *     engines can interleave between census check and reservation insert.
 *
 * Fail closed on any unprovable state (typed codes, allocation precedent).
 */
import { createHash, randomUUID } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { EngineSlotReservationEntity } from './entities/engine-slot-reservation.entity';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import { engineConcurrencyLockKey } from './engine-concurrency-lock-key';
import { evaluateEngineConcurrency } from './engine-concurrency-evaluator';
import {
  ENGINE_DESCRIPTORS,
  type EngineCode,
  type EngineConcurrencyDecision,
  type EngineOperatingMode,
} from './engine-contracts';
import { parseEngineConfig } from './engine-config-parser';

/** Reservation TTL — an unconverted reservation self-expires (bounded). */
export const ENGINE_SLOT_RESERVATION_TTL_MS = 60_000;
/** Conservative DEMO account ceiling for engine-managed entries. */
export const ENGINE_DEMO_ACCOUNT_CONCURRENT_CEILING = 10;

export interface ReserveSlotRequest {
  userId: string;
  logicalAccountKey: string;
  accountType: 'DEMO' | 'LIVE';
  engine: EngineCode;
  instrument: string;
  operatingMode: EngineOperatingMode;
  hasActiveFullAutoSession: boolean;
  /** Account-level LIVE ceiling when the deployment defines one (LIVE micro-risk ceiling); null for DEMO. */
  accountConcurrentCeiling: number | null;
  /** Broker position-accounting mode for the target account. */
  positionAccountingMode: 'NETTING' | 'HEDGING' | 'UNKNOWN';
  /** Idempotency: re-reserving the same key returns the existing reservation. */
  reservationKey?: string;
}

export interface ReserveSlotResult {
  reservationKey: string;
  decision: EngineConcurrencyDecision;
  /** Existing unexpired reservation reused (idempotent path). */
  reused: boolean;
}

@Injectable()
export class EngineConcurrencyService {
  private readonly logger = new Logger(EngineConcurrencyService.name);

  constructor(
    private readonly dataSource: DataSource,
    @InjectRepository(EngineSlotReservationEntity)
    private readonly reservations: Repository<EngineSlotReservationEntity>,
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly engineConfigs: Repository<EngineRuntimeConfigEntity>,
  ) {}

  /**
   * Atomically census + evaluate + reserve. The transaction takes the SAME
   * advisory lock key as the capital allocator (engine-concurrency-lock-key),
   * so engine-slot checks serialize against every other account-level mutator.
   */
  async reserveSlot(request: ReserveSlotRequest): Promise<ReserveSlotResult> {
    const lockKey = engineConcurrencyLockKey(request.userId, request.logicalAccountKey);
    return this.dataSource.transaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);

      const reservationKey =
        request.reservationKey ??
        createHash('sha256')
          .update(
            `${request.userId}:${request.logicalAccountKey}:${request.engine}:${request.instrument}:${randomUUID()}`,
          )
          .digest('hex');

      const existing = await manager
        .getRepository(EngineSlotReservationEntity)
        .createQueryBuilder('r')
        .where('r.reservationKey = :key AND r.expiresAt > now()', { key: reservationKey })
        .getOne();
      if (existing) {
        return { reservationKey, decision: { allowed: true }, reused: true };
      }

      // Census 1: open positions by engine (engine-attributed + legacy).
      const openRows: Array<{ engine_code: string | null; instrument: string; n: string }> =
        await manager.query(
          `SELECT t.engine_code, t.instrument, COUNT(*)::text AS n
             FROM trading.trades t
            WHERE t.user_id = $1
              AND t.logical_account_key = $2
              AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')
            GROUP BY t.engine_code, t.instrument`,
          [request.userId, request.logicalAccountKey],
        );
      const openPositionsByEngine: Partial<Record<EngineCode, number>> = {};
      let accountOpenPositions = 0;
      for (const row of openRows) {
        const n = Number(row.n);
        accountOpenPositions += n;
        if (row.engine_code === null) {
          openPositionsByEngine.STANDARD_AI = (openPositionsByEngine.STANDARD_AI ?? 0) + n; // legacy rows are standard-pipeline trades
        } else {
          openPositionsByEngine[row.engine_code as EngineCode] =
            (openPositionsByEngine[row.engine_code as EngineCode] ?? 0) + n;
        }
      }

      // Census 2: outstanding unexpired reservations by engine.
      const resRows: Array<{ engine: string; n: string }> = await manager.query(
        `SELECT r.engine, COUNT(*)::text AS n
           FROM trading.engine_slot_reservations r
          WHERE r.user_id = $1 AND r.logical_account_key = $2 AND r.expires_at > now()
          GROUP BY r.engine`,
        [request.userId, request.logicalAccountKey],
      );
      for (const row of resRows) {
        const n = Number(row.n);
        openPositionsByEngine[row.engine as EngineCode] =
          (openPositionsByEngine[row.engine as EngineCode] ?? 0) + n;
        accountOpenPositions += n;
      }

      // Netting conflict: another engine (or legacy attribution) on the same instrument
      // on a NETTING (or UNKNOWN — fail-closed) account.
      const treatAsNetting = request.positionAccountingMode !== 'HEDGING';
      const nettingInstrumentConflict =
        treatAsNetting &&
        openRows.some(
          (row) =>
            row.instrument === request.instrument &&
            row.engine_code !== request.engine &&
            row.engine_code !== null,
        );

      // Engine config (user cap) — missing row → descriptor default.
      const configRow = await manager.getRepository(EngineRuntimeConfigEntity).findOne({
        where: {
          userId: request.userId,
          accountType: request.accountType,
          engine: request.engine,
        },
      });
      const userEnabled = configRow
        ? configRow.enabled
        : ENGINE_DESCRIPTORS[request.engine].defaultEnabled;
      const parsed = parseEngineConfig(request.engine, configRow?.config ?? {});
      const engineConcurrentCap = Math.min(
        parsed.risk.maxConcurrentPositions,
        parsed.batch.requestedConcurrentPositions,
      );

      const ceiling =
        request.accountConcurrentCeiling ??
        (request.accountType === 'LIVE'
          ? // LIVE without a provable ceiling fails closed (never invent authority).
            0
          : ENGINE_DEMO_ACCOUNT_CONCURRENT_CEILING);

      const decision = evaluateEngineConcurrency({
        engine: request.engine,
        accountType: request.accountType,
        userEnabled,
        operatingMode: request.operatingMode,
        hasActiveFullAutoSession: request.hasActiveFullAutoSession,
        instrument: request.instrument,
        openPositionsByEngine,
        accountOpenPositions,
        accountConcurrentCeiling: ceiling,
        engineConcurrentCap,
        nettingInstrumentConflict,
      });

      if (!decision.allowed) {
        return { reservationKey, decision, reused: false };
      }

      const now = new Date();
      await manager.getRepository(EngineSlotReservationEntity).insert({
        reservationKey,
        userId: request.userId,
        logicalAccountKey: request.logicalAccountKey,
        engine: request.engine,
        instrument: request.instrument,
        accountType: request.accountType,
        createdAt: now,
        expiresAt: new Date(now.getTime() + ENGINE_SLOT_RESERVATION_TTL_MS),
      });
      return { reservationKey, decision, reused: false };
    });
  }

  /** Release a reservation when its trade has opened (or its intent died). */
  async releaseSlot(reservationKey: string): Promise<void> {
    await this.reservations.delete({ reservationKey });
  }

  /** TTL sweep — called by the engine runtime loop; unconverted reservations expire. */
  async sweepExpired(now = new Date()): Promise<number> {
    const result = await this.reservations
      .createQueryBuilder()
      .delete()
      .where('expires_at <= :now', { now })
      .execute();
    return result.affected ?? 0;
  }
}
