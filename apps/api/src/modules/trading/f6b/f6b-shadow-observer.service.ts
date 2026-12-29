import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  evaluateF6b,
  F6B_HORIZON,
  F6B_MARK_MAX_DELAY_MS,
  F6B_MINUTE_MS,
  F6B_VERSION,
  F6bAdmission,
  F6bBar,
  F6bMark,
  F6bPolicy,
  f6bMarkProxy,
  f6bShadowMode,
  firstF6bBucket,
  validF6bAdmission,
} from './f6b-shadow-policy';

export interface F6bObserveInput {
  tradeId: string;
  userId: string;
  brokerConnectionId: string;
  accountType: 'LIVE' | 'DEMO';
  admission: F6bAdmission;
  observedAt: Date;
  mark: F6bMark;
}

type Phase = 'ADMISSION' | F6bPolicy;
interface EvidenceRow {
  phase: Phase;
  payload: Record<string, unknown>;
}
const POLICIES: readonly F6bPolicy[] = ['F6B', 'C15_REF'];
const MAX_CACHE = 2048;
const MAX_IN_FLIGHT = 64;
const ENROLMENT_MAX_AGE_MS = 90_000;

/**
 * Strictly SHADOW (no execution delegate or broker dependency). The 5s loop
 * starts this observer independently and does not await it. Evidence is a
 * unique immutable admission and at most one terminal event per policy.
 * A restart recomputes the earliest decision from the same causal M1 path;
 * it cannot backdate a mark or re-enrol a pre-existing position.
 */
@Injectable()
export class F6bShadowObserverService {
  private readonly logger = new Logger(F6bShadowObserverService.name);
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, { bucket: number; done: boolean }>();

  constructor(private readonly dataSource: DataSource) {}

  get mode() {
    return f6bShadowMode(process.env.IREXPRO_F6B_SHADOW_MODE);
  }

  async observePosition(input: F6bObserveInput): Promise<void> {
    if (this.mode !== 'SHADOW') return;
    const now = input.observedAt.getTime();
    if (
      !Number.isFinite(now) ||
      !validF6bAdmission(input.admission) ||
      now < input.admission.openedAtMs
    )
      return;
    const key = `${input.userId}:${input.brokerConnectionId}:${input.tradeId}`;
    const bucket = Math.floor(now / F6B_MINUTE_MS);
    const previous = this.completed.get(key);
    if (
      previous?.done ||
      (previous && previous.bucket >= bucket) ||
      this.inFlight.has(key) ||
      this.inFlight.size >= MAX_IN_FLIGHT
    )
      return;
    this.inFlight.add(key);
    try {
      const result = await this.observe(input, now);
      if (result !== 'RETRY') {
        if (this.completed.size >= MAX_CACHE && !this.completed.has(key)) {
          const oldest = this.completed.keys().next().value;
          if (oldest !== undefined) this.completed.delete(oldest);
        }
        this.completed.set(key, { bucket, done: result === 'DONE' });
      }
    } catch (error) {
      // Contain errors; no execution side effect and no successful cache entry on failure.
      this.logger.warn(`F6B SHADOW observation deferred: ${(error as Error).message}`);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async observe(input: F6bObserveInput, now: number): Promise<'DONE' | 'WAIT' | 'RETRY'> {
    let rows = await this.read(input);
    let enrolment = rows.find((r) => r.phase === 'ADMISSION');
    if (!enrolment) {
      // Forward cohort only: a pre-existing position is not retrospectively enrolled.
      if (now - input.admission.openedAtMs > ENROLMENT_MAX_AGE_MS) return 'DONE';
      await this.append(input, 'ADMISSION', {
        version: F6B_VERSION,
        source: 'FORWARD_BROKER_POSITION',
        admission: input.admission,
      });
      rows = await this.read(input);
      enrolment = rows.find((r) => r.phase === 'ADMISSION');
      if (!enrolment) return 'RETRY';
    }
    const frozen = enrolment.payload.admission as F6bAdmission | undefined;
    if (!frozen || !validF6bAdmission(frozen) || enrolment.payload.version !== F6B_VERSION)
      return 'DONE';
    const pending = POLICIES.filter((policy) => !rows.some((r) => r.phase === policy));
    if (!pending.length) return 'DONE';
    // Any admission/size/identity drift makes future paired marks unprovable.
    if (
      (Object.keys(frozen) as (keyof F6bAdmission)[]).some((k) => frozen[k] !== input.admission[k])
    ) {
      for (const policy of pending)
        await this.append(input, policy, {
          version: F6B_VERSION,
          reason: 'ADMISSION_CHANGED',
          mark: null,
        });
      return 'DONE';
    }
    const first = firstF6bBucket(frozen.openedAtMs);
    const end = Math.min(
      first + F6B_HORIZON * F6B_MINUTE_MS,
      Math.floor(now / F6B_MINUTE_MS) * F6B_MINUTE_MS,
    );
    if (end <= first) return 'WAIT';
    const data = (await this.dataSource.query(
      `SELECT bucket_time, open, high, low, close
        FROM market_data.provider_quote_candles
        WHERE connection_id = $1 AND instrument = $2 AND timeframe = 'M1'
          AND source = 'ctrader-broker-native' AND bucket_time >= $3 AND bucket_time < $4
        ORDER BY bucket_time ASC LIMIT $5`,
      [
        input.brokerConnectionId,
        frozen.instrument,
        new Date(first),
        new Date(end),
        F6B_HORIZON + 1,
      ],
    )) as Array<{ bucket_time: Date; open: string; high: string; low: string; close: string }>;
    const bars: F6bBar[] = data.map((r) => ({
      startMs: new Date(r.bucket_time).getTime(),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
    }));
    let retry = false;
    let remaining = 0;
    for (const policy of pending) {
      const result = evaluateF6b(frozen, bars, now, policy);
      if (result.kind === 'WAIT') {
        remaining++;
        continue;
      }
      if (
        result.kind === 'DATA_GAP' &&
        now < first + F6B_HORIZON * F6B_MINUTE_MS + F6B_MARK_MAX_DELAY_MS
      ) {
        retry = true;
        remaining++;
        continue;
      }
      if (result.kind === 'SIGNAL') {
        const mark = f6bMarkProxy(frozen, result, input.mark, now);
        // If a confirmed trail has no new broker mark yet, allow the next 5s tick
        // to obtain one within the fixed decision-time window. Never backfill.
        if (
          !mark &&
          result.reason.startsWith('ATR_TRAIL_CONF_') &&
          now - result.signalAtMs < F6B_MARK_MAX_DELAY_MS
        ) {
          retry = true;
          remaining++;
          continue;
        }
        await this.append(input, policy, {
          version: F6B_VERSION,
          reason: result.reason,
          signal: result,
          mark,
        });
      } else {
        await this.append(input, policy, { version: F6B_VERSION, reason: result.kind, mark: null });
      }
    }
    return retry ? 'RETRY' : remaining ? 'WAIT' : 'DONE';
  }

  private async read(input: F6bObserveInput): Promise<EvidenceRow[]> {
    return (await this.dataSource.query(
      `SELECT phase, payload FROM trading.f6b_shadow_evidence
       WHERE trade_id = $1 AND user_id = $2 AND broker_connection_id = $3 AND account_type = $4`,
      [input.tradeId, input.userId, input.brokerConnectionId, input.accountType],
    )) as EvidenceRow[];
  }

  private async append(
    input: F6bObserveInput,
    phase: Phase,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO trading.f6b_shadow_evidence
       (trade_id, user_id, broker_connection_id, account_type, phase, payload, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (trade_id, phase) DO NOTHING`,
      [
        input.tradeId,
        input.userId,
        input.brokerConnectionId,
        input.accountType,
        phase,
        JSON.stringify(payload),
        input.observedAt,
      ],
    );
  }
}
