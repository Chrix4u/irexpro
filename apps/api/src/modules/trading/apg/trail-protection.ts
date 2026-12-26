/**
 * IREX-APG-004 §5 — C15 trail protection: the runtime exit-policy candidate.
 *
 * The replay-qualified C15 policy (1.5×ATR trailing stop over post-entry M1
 * buckets, active from the 15th closed bar) as a PRODUCTION protective-stop
 * modifier — the first APG mechanism prepared for operational integration.
 *
 * Design invariants (mirroring the qualified replay semantics exactly):
 *  - DECISION-TIME DATA ONLY: the trail is computed from CLOSED post-entry M1
 *    buckets (bucket_time + 60s <= observedAt) and the broker's current stop.
 *  - STATELESS RESTART RECOVERY: nothing is persisted by this service. After
 *    any restart the trail is recomputed from the immutable candle store +
 *    broker stop — the broker's protective stop IS the persisted state.
 *  - NEVER-WIDEN: a proposal only ever moves the stop toward the price; the
 *    broker stop is the authority (reconciliation each tick).
 *  - IDEMPOTENT: one decisionId per (position, M1 bucket) — the 5s loop
 *    re-evaluates the same bucket idempotently; the execution safety adapter
 *    deduplicates and serializes per position.
 *  - FAIL-CLOSED: unknown config, missing broker stop, unprovable state ⇒ no
 *    stop modification (evidence row with the refusal reason).
 *  - DEMO/LIVE INDEPENDENT SETTINGS: DEMO defaults to SHADOW, LIVE defaults
 *    to DISABLED; LIVE execution is STRUCTURALLY refused (the live mode space
 *    has no executing value, and the safety adapter independently refuses
 *    non-DEMO accounts). LIVE activation requires the owner-reviewed release
 *    process (see docs/research/apg/09 — deployment & rollback).
 *  - The E-family predictive models stay SHADOW (unchanged registry r3); this
 *    module is deliberately model-free — C15 is a mathematical policy.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  ApgBrokerMark,
  ApgDecision,
  ApgM1Candle,
  ApgPathTelemetry,
  ApgPositionFacts,
} from './apg-contracts';
import { ApgPositionLifecycle, ApgLifecycleState } from './position-lifecycle';
import { buildApgFeatureVector } from './feature-engine';
import {
  ApgExecutionDelegate,
  ApgExecutionLimits,
  ApgExecutionOutcome,
  ApgExecutionSafetyAdapter,
} from './execution-safety';
import { ApgDecisionEvidenceService } from './decision-evidence.service';

/** Per-account-type trail modes. LIVE has NO executing value — by design. */
export type ApgTrailDemoMode = 'DISABLED' | 'SHADOW' | 'DEMO_ACTIVE';
export type ApgTrailLiveMode = 'DISABLED' | 'SHADOW';

export interface ApgTrailProtectionSettings {
  demoMode: ApgTrailDemoMode;
  liveMode: ApgTrailLiveMode;
  /** ATR multiple (the qualified C15 value is 1.5). */
  k: number;
  /** M1 buckets averaged for the ATR (replay semantics: 15). */
  atrBars: number;
  /** First post-entry bar index that may propose a tighten (replay: 14). */
  activationBar: number;
}

export const APG_TRAIL_FEATURE_SCHEMA_VERSION = 'apg-trail-v1';

function parseDemoMode(value: unknown): ApgTrailDemoMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === 'DISABLED' || upper === 'SHADOW' || upper === 'DEMO_ACTIVE') return upper;
  }
  // Fail-closed: unknown demo config ⇒ SHADOW evidence only, never execute.
  return 'SHADOW';
}

function parseLiveMode(value: unknown): ApgTrailLiveMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === 'DISABLED' || upper === 'SHADOW') return upper;
  }
  // Fail-closed: anything unrecognized (including attempted executing
  // values) ⇒ DISABLED. LIVE execution does not exist in this module.
  return 'DISABLED';
}

function parsePositiveNumber(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n) || n < min || n > max) return fallback;
  return n;
}

export function parseApgTrailSettings(
  env: NodeJS.ProcessEnv = process.env,
): ApgTrailProtectionSettings {
  return {
    demoMode: parseDemoMode(env.IREXPRO_APG_TRAIL_DEMO_MODE),
    liveMode: parseLiveMode(env.IREXPRO_APG_TRAIL_LIVE_MODE),
    k: parsePositiveNumber(env.IREXPRO_APG_TRAIL_K, 1.5, 0.5, 5),
    atrBars: Math.round(parsePositiveNumber(env.IREXPRO_APG_TRAIL_ATR_BARS, 15, 5, 60)),
    activationBar: Math.round(parsePositiveNumber(env.IREXPRO_APG_TRAIL_ACTIVATION_BAR, 14, 0, 60)),
  };
}

/** The pure C15 trail computation — identical semantics to the replay engine. */
export function computeApgTrailStop(input: {
  facts: Pick<ApgPositionFacts, 'direction' | 'entryPrice' | 'originalStopLoss' | 'openedAt'>;
  /** M1 candles, ANY order; only closed post-entry buckets are used. */
  m1Candles: ApgM1Candle[];
  observedAt: Date;
  settings: Pick<ApgTrailProtectionSettings, 'k' | 'atrBars' | 'activationBar'>;
}): {
  ready: boolean;
  trailStop: number | null;
  atr: number | null;
  peakPrice: number | null;
  barsSinceEntry: number;
} {
  const { facts, m1Candles, observedAt, settings } = input;
  const closedAfterEntry = m1Candles
    .filter((c) => {
      const closedAt = new Date(c.bucketTime.getTime() + 60_000);
      return (
        closedAt.getTime() <= observedAt.getTime() &&
        c.bucketTime.getTime() > facts.openedAt.getTime()
      );
    })
    .sort((a, b) => a.bucketTime.getTime() - b.bucketTime.getTime());
  const bars = closedAfterEntry.length;
  if (bars < settings.activationBar + 1) {
    return { ready: false, trailStop: null, atr: null, peakPrice: null, barsSinceEntry: bars };
  }
  const window = closedAfterEntry.slice(-settings.atrBars);
  const atr = window.reduce((a, c) => a + (c.high - c.low), 0) / window.length;
  if (!(atr > 0)) {
    return { ready: false, trailStop: null, atr: null, peakPrice: null, barsSinceEntry: bars };
  }
  const peakPrice =
    facts.direction === 'BUY'
      ? Math.max(...closedAfterEntry.map((c) => c.high))
      : Math.min(...closedAfterEntry.map((c) => c.low));
  const trailStop =
    facts.direction === 'BUY' ? peakPrice - settings.k * atr : peakPrice + settings.k * atr;
  return { ready: true, trailStop, atr, peakPrice, barsSinceEntry: bars };
}

export interface ApgTrailObserveInput {
  facts: ApgPositionFacts;
  mark: ApgBrokerMark;
  telemetry: ApgPathTelemetry;
  m1Candles: ApgM1Candle[];
  observedAt: Date;
  /** The M1 bucket this observation belongs to (decisionId idempotency). */
  decisionBucketTime?: Date | null;
}

@Injectable()
export class ApgTrailProtectionService {
  private readonly logger = new Logger(ApgTrailProtectionService.name);
  private readonly settings: ApgTrailProtectionSettings;
  private readonly executionAdapter: ApgExecutionSafetyAdapter;
  private readonly delegate: ApgExecutionDelegate;
  private readonly lifecycles = new Map<string, ApgPositionLifecycle>();
  private tickCounter = 0;

  constructor(
    private readonly evidence: ApgDecisionEvidenceService,
    @Optional() executionDelegate: ApgExecutionDelegate | null,
    limits: ApgExecutionLimits = { minLot: 0.01, lotIncrement: 0.01 },
    settings: ApgTrailProtectionSettings = parseApgTrailSettings(),
  ) {
    this.settings = settings;
    this.delegate = executionDelegate ?? {
      // No delegate: every execution attempt fails closed (same
      // construction discipline as the guardian).
      closeTrade: async () => {
        throw new Error('APG trail execution delegate not configured');
      },
      modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
      getCurrentStop: async () => null,
      getCurrentLots: async () => null,
    };
    this.executionAdapter = new ApgExecutionSafetyAdapter(this.delegate, limits);
  }

  get configuration(): ApgTrailProtectionSettings {
    return { ...this.settings };
  }

  /** Effective mode for an account type (LIVE can never execute here). */
  effectiveMode(accountType: string): ApgTrailDemoMode | ApgTrailLiveMode {
    if (accountType === 'LIVE') return this.settings.liveMode;
    return this.settings.demoMode;
  }

  forget(positionId: string): void {
    this.lifecycles.delete(positionId);
    this.executionAdapter.markTerminal(positionId);
  }

  /**
   * One trail observation for one position. Never throws (containment is the
   * caller's, this returns a refusal outcome instead of rethrowing broker
   * errors — the safety adapter already fail-closes them).
   */
  async observe(input: ApgTrailObserveInput): Promise<ApgTrailObserveResult> {
    const { facts, mark, telemetry, m1Candles, observedAt } = input;
    this.tickCounter += 1;
    const mode = this.effectiveMode(facts.accountType);
    if (mode === 'DISABLED') {
      return { action: 'NOOP', reason: 'TRAIL_DISABLED', mode };
    }

    // Restart-safe lifecycle for the evidence row (peak/MAE from persisted
    // telemetry; identical seeding discipline to the guardian).
    let lifecycle = this.lifecycles.get(facts.positionId);
    if (!lifecycle) {
      lifecycle = new ApgPositionLifecycle(facts);
      lifecycle.seedFromTelemetry(telemetry);
      this.lifecycles.set(facts.positionId, lifecycle);
    }
    const snapshot = lifecycle.tick(mark, facts.initialRiskPnl, observedAt);
    const lifecycleState = lifecycle.state;
    const features = buildApgFeatureVector({
      facts,
      mark,
      lifecycle: snapshot,
      telemetry,
      m1Candles,
      observedAt,
    });

    const trail = computeApgTrailStop({ facts, m1Candles, observedAt, settings: this.settings });
    const lastBucket = trail.peakPrice === null ? null : latestClosedBucket(m1Candles, observedAt);
    const decisionId = `apg4-trail-${facts.positionId}-${lastBucket ? lastBucket.getTime() : observedAt.getTime()}`;

    const baseDecision: ApgDecision = {
      decisionId,
      positionId: facts.positionId,
      tradeId: facts.tradeId,
      tickObservedAt: observedAt.toISOString(),
      featureSchemaVersion: APG_TRAIL_FEATURE_SCHEMA_VERSION,
      mode: mode === 'DEMO_ACTIVE' ? 'DEMO_ACTIVE' : 'SHADOW',
      situationClass: 'INDETERMINATE',
      detectorConfidence: 0,
      recoveryProbabilities: [],
      expectedExitValue: null,
      givebackFloorR: null,
      selectedAction: 'HOLD',
      reasonCodes: ['APG4_C15_TRAIL'],
      executionStatus: 'NOT_DISPATCHED_SHADOW',
      hysteresisState: {
        consecutiveSignalTicks: 0,
        requiredSignalTicks: 1,
        candidateAction: 'HOLD',
      },
    };

    if (!trail.ready) {
      await this.recordEvidence(baseDecision, facts, features, lifecycleState, {
        trailReady: false,
        barsSinceEntry: trail.barsSinceEntry,
      });
      return { action: 'NOOP', reason: 'TRAIL_WARMUP', mode, trail };
    }

    // Broker reconciliation: the broker's current stop is the authority the
    // proposal is compared against (never-widen + below-mark feasibility).
    let brokerStop: number | null = null;
    try {
      brokerStop = await this.delegate.getCurrentStop({
        brokerConnectionId: facts.brokerConnectionId,
        userId: facts.userId,
        externalOrderId: facts.positionId,
      });
    } catch (error) {
      await this.recordEvidence(baseDecision, facts, features, lifecycleState, {
        trailReady: true,
        error: (error as Error).message,
      });
      return { action: 'REFUSED', reason: 'REFUSED_UNPROVABLE_STATE', mode, trail };
    }
    if (brokerStop === null || !Number.isFinite(brokerStop) || brokerStop <= 0) {
      await this.recordEvidence(baseDecision, facts, features, lifecycleState, {
        trailReady: true,
        brokerStop,
        reason: 'NO_BROKER_STOP',
      });
      return { action: 'REFUSED', reason: 'REFUSED_UNPROVABLE_STATE', mode, trail };
    }

    const proposed = trail.trailStop as number;
    const tightens =
      facts.direction === 'BUY'
        ? proposed > brokerStop && proposed < mark.currentPrice
        : proposed < brokerStop && proposed > mark.currentPrice;
    if (!tightens) {
      const decision: ApgDecision = {
        ...baseDecision,
        reasonCodes: proposedWouldWiden(facts, proposed, brokerStop)
          ? ['APG4_C15_TRAIL', 'NEVER_WIDEN_HELD']
          : ['APG4_C15_TRAIL', 'TRAIL_BELOW_BROKER_STOP'],
      };
      await this.recordEvidence(decision, facts, features, lifecycleState, {
        trailReady: true,
        brokerStop,
        proposed,
        held: true,
      });
      return { action: 'HOLD', reason: 'NEVER_WIDEN_OR_INFEASIBLE', mode, trail };
    }

    if (mode !== 'DEMO_ACTIVE') {
      const decision: ApgDecision = {
        ...baseDecision,
        reasonCodes: ['APG4_C15_TRAIL', 'SHADOW_PROPOSAL', `K_${this.settings.k}`],
      };
      await this.recordEvidence(decision, facts, features, lifecycleState, {
        trailReady: true,
        brokerStop,
        proposed,
        shadowProposal: true,
      });
      return { action: 'SHADOW_PROPOSAL', reason: 'SHADOW', mode, trail, proposedStop: proposed };
    }

    const decision: ApgDecision = {
      ...baseDecision,
      selectedAction: 'TIGHTEN_STOP',
      reasonCodes: ['APG4_C15_TRAIL', `K_${this.settings.k}`, 'QUALIFIED_C15_CANDIDATE'],
      givebackFloorR: null,
    };
    const outcome = await this.executionAdapter.execute(decision, facts, proposed);
    const executed: ApgDecision = {
      ...decision,
      executionStatus:
        outcome.status === 'REFUSED'
          ? 'REFUSED_SAFETY'
          : outcome.status === 'DISPATCHED'
            ? 'DISPATCHED'
            : 'CONFIRMED',
    };
    await this.recordEvidence(executed, facts, features, lifecycleState, {
      trailReady: true,
      brokerStop,
      proposed,
      outcome,
    });
    return {
      action: 'TIGHTEN_STOP',
      reason: outcome.status,
      mode,
      trail,
      proposedStop: proposed,
      outcome,
    };
  }

  private async recordEvidence(
    decision: ApgDecision,
    facts: ApgPositionFacts,
    features: ReturnType<typeof buildApgFeatureVector>,
    lifecycleState: ApgLifecycleState,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.evidence.record({
        decision,
        features,
        lifecycleState,
        userId: facts.userId,
        accountKey: facts.accountKey,
        accountType: facts.accountType,
        accountCurrency: facts.accountCurrency,
        brokerId: facts.brokerId,
        instrument: facts.instrument,
        executionDetail: detail,
      });
    } catch (error) {
      // Evidence failure must never break the deployed loop; the gap is
      // logged (visible), matching the integration containment discipline.
      this.logger.warn(
        `APG trail evidence deferred for position=${facts.positionId}: ${(error as Error).message}`,
      );
    }
  }
}

function proposedWouldWiden(
  facts: Pick<ApgPositionFacts, 'direction'>,
  proposed: number,
  brokerStop: number,
): boolean {
  return facts.direction === 'BUY' ? proposed <= brokerStop : proposed >= brokerStop;
}

function latestClosedBucket(candles: ApgM1Candle[], observedAt: Date): Date | null {
  let latest: Date | null = null;
  for (const c of candles) {
    const closedAt = c.bucketTime.getTime() + 60_000;
    if (
      closedAt <= observedAt.getTime() &&
      (latest === null || c.bucketTime.getTime() > latest.getTime())
    ) {
      latest = c.bucketTime;
    }
  }
  return latest;
}

export interface ApgTrailObserveResult {
  action: 'NOOP' | 'HOLD' | 'SHADOW_PROPOSAL' | 'TIGHTEN_STOP' | 'REFUSED';
  reason: string;
  mode: ApgTrailDemoMode | ApgTrailLiveMode;
  trail?: ReturnType<typeof computeApgTrailStop>;
  proposedStop?: number;
  outcome?: ApgExecutionOutcome;
}
