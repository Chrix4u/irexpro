import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  clampSphConfig,
  evaluateSph,
  firstSphBucket,
  SPH_DEFAULT_CONSTRAINTS,
  SPH_HORIZON,
  SPH_MINUTE_MS,
  SPH_VERSION,
  sphShadowMode,
  SphAdmission,
  SphBar,
  SphBrokerConstraints,
  SphConfig,
  SphMark,
  validSphAdmission,
} from './sph-shadow-policy';

export interface SphObserveInput {
  tradeId: string;
  userId: string;
  brokerConnectionId: string;
  accountType: 'DEMO' | 'LIVE';
  admission: SphAdmission;
  observedAt: Date;
  mark: SphMark;
  /** Broker-side protection constraints (research; defaults if absent). */
  constraints?: SphBrokerConstraints;
}

type Phase = 'ADMISSION' | 'DECISION' | 'TERMINAL';
interface EvidenceRow {
  phase: Phase;
  decision_at: Date;
  payload: Record<string, unknown>;
}
const MAX_CACHE = 2048;
const MAX_IN_FLIGHT = 64;
const ENROLMENT_MAX_AGE_MS = 90_000;
/** A harvest recommendation is repeated at most once per 5 closed minutes. */
const RECOMMENDATION_REPEAT_MS = 5 * SPH_MINUTE_MS;

/**
 * Strictly SHADOW (no execution delegate or broker dependency). The 5s loop
 * starts this observer independently and does not await it. SPH persists an
 * immutable ADMISSION row (frozen config + admission + constraints), bounded
 * DECISION rows (activation, break-even and partial-harvest feasibility,
 * harvest recommendations — deduplicated by (trade, phase, decision_at)) and
 * a single TERMINAL row. All state is recomputed from the same causal M1
 * path on every tick and after every restart; nothing is ever backdated, and
 * no mark is manufactured. Account isolation is enforced by the unique
 * (trade_id, user_id, broker_connection_id, account_type) ledger scope.
 */
@Injectable()
export class SphShadowObserverService {
  private readonly logger = new Logger(SphShadowObserverService.name);
  private readonly inFlight = new Set<string>();
  private readonly completed = new Map<string, { bucket: number; done: boolean }>();

  constructor(private readonly dataSource: DataSource) {}

  get mode() {
    return sphShadowMode(process.env.IREXPRO_SPH_SHADOW_MODE);
  }

  private config(): SphConfig {
    try {
      return clampSphConfig(JSON.parse(process.env.IREXPRO_SPH_CONFIG ?? '{}'));
    } catch {
      return clampSphConfig(undefined);
    }
  }

  async observePosition(input: SphObserveInput): Promise<void> {
    if (this.mode !== 'SHADOW') return;
    const now = input.observedAt.getTime();
    if (
      !Number.isFinite(now) ||
      !validSphAdmission(input.admission) ||
      now < input.admission.openedAtMs
    )
      return;
    const key = `${input.userId}:${input.brokerConnectionId}:${input.tradeId}`;
    const bucket = Math.floor(now / SPH_MINUTE_MS);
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
      // Contain errors; no execution side effect and no successful cache entry.
      this.logger.warn(`SPH SHADOW observation deferred: ${(error as Error).message}`);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async observe(input: SphObserveInput, now: number): Promise<'DONE' | 'WAIT' | 'RETRY'> {
    let rows = await this.read(input);
    if (rows.some((r) => r.phase === 'TERMINAL')) return 'DONE';
    const enrolment = rows.find((r) => r.phase === 'ADMISSION');
    if (!enrolment) {
      // Forward cohort only: a pre-existing position is not retrospectively
      // enrolled.
      if (now - input.admission.openedAtMs > ENROLMENT_MAX_AGE_MS) return 'DONE';
      await this.append(input, 'ADMISSION', new Date(0), {
        version: SPH_VERSION,
        source: 'FORWARD_BROKER_POSITION',
        config: this.config(),
        admission: input.admission,
        constraints: input.constraints ?? SPH_DEFAULT_CONSTRAINTS,
      });
      rows = await this.read(input);
      if (!rows.some((r) => r.phase === 'ADMISSION')) return 'RETRY';
      return 'WAIT';
    }
    const frozen = enrolment.payload.admission as SphAdmission | undefined;
    const frozenConfig = enrolment.payload.config as SphConfig | undefined;
    if (
      !frozen ||
      !validSphAdmission(frozen) ||
      enrolment.payload.version !== SPH_VERSION ||
      !frozenConfig
    ) {
      await this.appendTerminal(input, { version: SPH_VERSION, reason: 'ADMISSION_INVALID' });
      return 'DONE';
    }
    // Any admission/size/identity drift makes later recommendations unprovable.
    if (
      (Object.keys(frozen) as (keyof SphAdmission)[]).some((k) => frozen[k] !== input.admission[k])
    ) {
      await this.appendTerminal(input, {
        version: SPH_VERSION,
        reason: 'ADMISSION_CHANGED',
        admission: frozen,
      });
      return 'DONE';
    }
    const constraints =
      (enrolment.payload.constraints as SphBrokerConstraints | undefined) ??
      SPH_DEFAULT_CONSTRAINTS;

    const first = firstSphBucket(frozen.openedAtMs);
    const end = Math.min(
      first + SPH_HORIZON * SPH_MINUTE_MS,
      Math.floor(now / SPH_MINUTE_MS) * SPH_MINUTE_MS,
    );
    if (end <= first) return 'WAIT';
    const data = (await this.dataSource.query(
      `SELECT bucket_time, open, high, low, close
        FROM market_data.provider_quote_candles
        WHERE connection_id = $1 AND instrument = $2 AND timeframe = 'M1'
          AND source = 'ctrader-broker-native'
          AND historical_finalized_at IS NOT NULL
          AND bucket_time >= $3 AND bucket_time < $4
        ORDER BY bucket_time ASC LIMIT $5`,
      [
        input.brokerConnectionId,
        frozen.instrument.toUpperCase(),
        new Date(first),
        new Date(end),
        SPH_HORIZON + 1,
      ],
    )) as Array<{ bucket_time: Date; open: string; high: string; low: string; close: string }>;
    const bars: SphBar[] = data.map((r) => ({
      startMs: new Date(r.bucket_time).getTime(),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
    }));
    // Contiguity: recommendations are only made on an unbroken causal path.
    const contiguous: SphBar[] = [];
    for (let i = 0; i < bars.length; i++) {
      const expected = first + i * SPH_MINUTE_MS;
      if (bars[i].startMs !== expected) break;
      contiguous.push(bars[i]);
    }
    const decision = evaluateSph({
      admission: frozen,
      bars: contiguous,
      nowMs: now,
      config: frozenConfig,
      constraints,
      mark: input.mark,
    });
    if (decision.kind === 'DATA_GAP') return 'WAIT';

    const decisionAt = new Date(decision.decisionAtMs);
    const priorReasons = new Set(
      rows
        .filter((r) => r.phase === 'DECISION')
        .map((r) => (r.payload as { reason?: unknown }).reason),
    );

    if (decision.kind === 'RECOMMEND_HARVEST') {
      const lastHarvest = rows
        .filter(
          (r) =>
            r.phase === 'DECISION' &&
            String((r.payload as { reason?: unknown }).reason ?? '').startsWith('HARVEST_'),
        )
        .map((r) => r.decision_at.getTime())
        .sort((a, b) => b - a)[0];
      const repeatOk =
        lastHarvest === undefined ||
        decision.decisionAtMs - lastHarvest >= RECOMMENDATION_REPEAT_MS;
      if (repeatOk)
        await this.append(input, 'DECISION', decisionAt, {
          version: SPH_VERSION,
          reason: decision.reason,
          floorR: decision.floorR,
          netPnlUsd: decision.netPnlUsd,
          state: decision.state,
          mark: input.mark,
          basis: 'SHADOW_RECOMMENDATION_NOT_AN_ORDER',
        });
      return 'WAIT';
    }
    if (decision.reason === 'ACTIVATED' && !priorReasons.has('ACTIVATED')) {
      await this.append(input, 'DECISION', decisionAt, {
        version: SPH_VERSION,
        reason: 'ACTIVATED',
        state: decision.state,
        mark: input.mark,
      });
      return 'WAIT';
    }
    if (decision.breakEven?.feasible && !priorReasons.has('BREAK_EVEN_FEASIBLE')) {
      await this.append(input, 'DECISION', decisionAt, {
        version: SPH_VERSION,
        reason: 'BREAK_EVEN_FEASIBLE',
        breakEven: decision.breakEven,
        state: decision.state,
        mark: input.mark,
        basis: 'FEASIBILITY_ONLY_NEVER_AMENDED',
      });
    }
    if (decision.partial?.feasible && !priorReasons.has('PARTIAL_HARVEST_FEASIBLE')) {
      await this.append(input, 'DECISION', decisionAt, {
        version: SPH_VERSION,
        reason: 'PARTIAL_HARVEST_FEASIBLE',
        partial: decision.partial,
        state: decision.state,
        basis: 'FEASIBILITY_ONLY_NEVER_EXECUTED',
      });
    }
    if (decision.kind === 'HORIZON_END') {
      await this.appendTerminal(input, {
        version: SPH_VERSION,
        reason: 'HORIZON_END',
        state: decision.state,
      });
      return 'DONE';
    }
    return 'WAIT';
  }

  private async read(input: SphObserveInput): Promise<EvidenceRow[]> {
    return (await this.dataSource.query(
      `SELECT phase, decision_at, payload FROM trading.sph_shadow_evidence
       WHERE trade_id = $1 AND user_id = $2 AND broker_connection_id = $3 AND account_type = $4`,
      [input.tradeId, input.userId, input.brokerConnectionId, input.accountType],
    )) as EvidenceRow[];
  }

  private async appendTerminal(
    input: SphObserveInput,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.append(input, 'TERMINAL', new Date(input.observedAt.getTime()), {
      ...payload,
      terminal: true,
    });
  }

  private async append(
    input: SphObserveInput,
    phase: Phase,
    decisionAt: Date,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.dataSource.query(
      `INSERT INTO trading.sph_shadow_evidence
       (trade_id, user_id, broker_connection_id, account_type, phase, decision_at, payload, observed_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       ON CONFLICT (trade_id, phase, decision_at) DO NOTHING`,
      [
        input.tradeId,
        input.userId,
        input.brokerConnectionId,
        input.accountType,
        phase,
        decisionAt,
        JSON.stringify(payload),
        input.observedAt,
      ],
    );
  }
}
