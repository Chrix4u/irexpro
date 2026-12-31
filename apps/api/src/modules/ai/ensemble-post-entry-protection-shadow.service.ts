import { Optional, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { ManagedResearchFence } from '../execution/runtime-handover/managed-research-fence';
import {
  AiEngineClient,
  PlanBV85BrokerCheckpointResponse,
} from '../ai-engine-client/ai-engine-client.service';
import {
  PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
  PLAN_B_ENSEMBLE_ARTIFACT,
} from './plan-b-multimodel-shadow';
import { PLAN_B_V85_ARTIFACT, dueV85Checkpoints } from './post-entry-protection-shadow.service';
import { RejectedEdgeCanaryEvidence } from './rejected-edge-paper-canary';

const ACTIVE_ENGINE_CODE = 'irexpro-multimodel-ensemble-v1';
export const POST_ENTRY_EVIDENCE_MIN_DISTINCT_DECISIONS = 100;
export const POST_ENTRY_EVIDENCE_MIN_ELIGIBLE_PROFIT_DECISIONS = 30;
export const REJECTED_EDGE_OUTCOME_SHADOW_ARTIFACT = 'plan-b-rejected-edge-outcome-shadow-v1';
export const REJECTED_EDGE_MIN_NET_EXPECTED_R = 0.08;
export const REJECTED_EDGE_EPISODE_GAP_MINUTES = 15;
export const POST_ENTRY_SCORING_RETRY_MAX_ATTEMPTS = 3;
export const POST_ENTRY_SCORING_RETRY_COOLDOWN_MS = 5 * 60_000;

interface ShadowDecisionRow {
  shadow_decision_id: string;
  user_id: string;
  /** Exact, owner-verified DEMO broker associated with this immutable decision. */
  broker_connection_id: string;
  instrument: string;
  direction: 'BUY' | 'SELL';
  evaluated_at: string | Date;
  entry_price: string | number;
  confidence: string | number;
  components: Record<string, unknown> | null;
  observation_artifact?: string;
}

interface ExistingObservation {
  checkpoint_minutes: number;
  state: string;
  reason?: string | null;
  evaluated_at?: string | Date | null;
  response?: { researchRetryAttempts?: number } | null;
}

/** Only transient scoring failures can be retried. Read-only, bounded,
 *  and never re-evaluates a finished READY or NOT_YET_ELIGIBLE score. */
export function v85RetryAttempts(observation: ExistingObservation): number {
  const raw = observation.response?.researchRetryAttempts;
  return Number.isInteger(raw) && raw! >= 1
    ? Math.min(raw!, POST_ENTRY_SCORING_RETRY_MAX_ATTEMPTS)
    : 1;
}

export function v85ObservationTerminal(observation: ExistingObservation, now: Date): boolean {
  if (observation.state === 'READY' || observation.state === 'NOT_YET_ELIGIBLE') return true;
  if (
    observation.state === 'WAITING_FOR_BROKER_DATA' &&
    observation.reason === 'HISTORICAL_SPREAD_UNOBSERVABLE'
  )
    return true;
  if (observation.state !== 'ERROR') return false;
  if (observation.reason !== 'POST_ENTRY_SCORING_FAILED') return true;
  if (v85RetryAttempts(observation) >= POST_ENTRY_SCORING_RETRY_MAX_ATTEMPTS) return true;
  const last = observation.evaluated_at ? new Date(observation.evaluated_at).getTime() : NaN;
  if (!Number.isFinite(last) || !Number.isFinite(now.getTime())) return true;
  return last + POST_ENTRY_SCORING_RETRY_COOLDOWN_MS > now.getTime();
}

interface ParsedShadowEntryFeatures {
  stopLoss: number;
  candidateScore: number;
  extensionAtr: number;
  volatilityScore: number;
  emaSeparation: number;
  mtfStrength: number;
  rsi14: number;
  outcomeResolvedAt: Date | null;
}

function finite(value: unknown): number | null {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseV85ShadowDecisionFeatures(
  components: Record<string, unknown> | null,
): ParsedShadowEntryFeatures | null {
  if (!components) return null;
  const outcome =
    components.outcome && typeof components.outcome === 'object'
      ? (components.outcome as Record<string, unknown>)
      : null;
  const outcomeResolvedAt =
    typeof outcome?.resolvedAt === 'string' ? new Date(outcome.resolvedAt) : null;

  const values = {
    stopLoss: finite(components.stopLoss),
    candidateScore: finite(components.candidateScore),
    extensionAtr: finite(components.extensionAtr),
    volatilityScore: finite(components.volatilityScore),
    emaSeparation: finite(components.emaSeparation),
    mtfStrength: finite(components.mtfStrength),
    rsi14: finite(components.rsi14),
  };

  if (Object.values(values).some((value) => value == null)) return null;
  if (outcomeResolvedAt && !Number.isFinite(outcomeResolvedAt.getTime())) {
    return null;
  }

  return {
    ...(values as Omit<ParsedShadowEntryFeatures, 'outcomeResolvedAt'>),
    outcomeResolvedAt,
  };
}

@Injectable()
export class EnsemblePostEntryProtectionShadowService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EnsemblePostEntryProtectionShadowService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private artifactReady = false;
  private lastRunAt: Date | null = null;
  private lastError: string | null = null;
  private lastScored = 0;
  private lastCandidates = 0;
  private observedCheckpoints = 0;

  constructor(
    private readonly config: ConfigService,
    private readonly dataSource: DataSource,
    private readonly aiEngineClient: AiEngineClient,
    @Optional() private readonly managedResearch?: ManagedResearchFence,
  ) {}

  async getRejectedEdgeCanaryEvidence(
    userId: string,
    instrument: string,
    direction: 'BUY' | 'SELL',
  ): Promise<RejectedEdgeCanaryEvidence> {
    const rows = (await this.dataSource.query(
      `
        WITH rejected AS (
          SELECT decision.instrument, decision.direction, observation.current_r
          FROM trading.ensemble_post_entry_shadow_observations AS observation
          INNER JOIN trading.ensemble_shadow_decisions AS decision
            ON decision.id = observation.ensemble_shadow_decision_id
          WHERE decision.engine_code = $1
            AND decision.model_version = $2
            AND decision.user_id = $3
            AND observation.artifact = $6
            AND observation.checkpoint_minutes = 30
            AND observation.current_r IS NOT NULL
        )
        SELECT
          COUNT(*)::int AS global_samples,
          COUNT(*) FILTER (WHERE current_r > 0)::int AS global_positive,
          COALESCE(AVG(current_r), 0)::numeric AS global_avg_r,
          COALESCE(MIN(current_r), 0)::numeric AS global_min_r,
          COALESCE(MAX(current_r), 0)::numeric AS global_max_r,
          COUNT(*) FILTER (WHERE instrument = $4 AND direction = $5)::int AS pair_samples,
          COUNT(*) FILTER (WHERE instrument = $4 AND direction = $5 AND current_r > 0)::int AS pair_positive,
          COALESCE(AVG(current_r) FILTER (WHERE instrument = $4 AND direction = $5), 0)::numeric AS pair_avg_r,
          COALESCE(MIN(current_r) FILTER (WHERE instrument = $4 AND direction = $5), 0)::numeric AS pair_min_r,
          COALESCE(MAX(current_r) FILTER (WHERE instrument = $4 AND direction = $5), 0)::numeric AS pair_max_r
        FROM rejected
      `,
      [
        ACTIVE_ENGINE_CODE,
        PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
        userId,
        instrument,
        direction,
        REJECTED_EDGE_OUTCOME_SHADOW_ARTIFACT,
      ],
    )) as Array<Record<string, unknown>>;
    const row = rows[0] ?? {};
    const metric = (name: string): number => {
      const value = Number(row[name] ?? 0);
      return Number.isFinite(value) ? value : 0;
    };
    return {
      global30m: {
        samples: metric('global_samples'),
        positive: metric('global_positive'),
        avgR: metric('global_avg_r'),
        minR: metric('global_min_r'),
        maxR: metric('global_max_r'),
      },
      pairSide30m: {
        samples: metric('pair_samples'),
        positive: metric('pair_positive'),
        avgR: metric('pair_avg_r'),
        minR: metric('pair_min_r'),
        maxR: metric('pair_max_r'),
      },
    };
  }

  private managedArtifactGeneration?: number;

  private async initializeArtifact(): Promise<boolean> {
    this.artifactReady = false;
    try {
      const status = await this.aiEngineClient.getPlanBV85PostEntryStatus();
      this.artifactReady = status.loaded && status.execution_authority === 'NONE';
      if (!this.artifactReady) {
        this.logger.warn(
          `v8.5 virtual post-entry shadow watcher disabled: artifact not ready (${status.load_error ?? 'unknown'})`,
        );
        return false;
      }
    } catch (error) {
      this.lastError = (error as Error).message;
      this.logger.warn(`v8.5 virtual post-entry shadow watcher disabled: ${this.lastError}`);
      return false;
    }

    return true;
  }

  async onModuleInit(): Promise<void> {
    if (this.managedResearch || !(await this.initializeArtifact())) return;
    this.logger.log(
      'v8.5 virtual post-entry shadow watcher enabled cadence=60s cohort=ensemble_shadow_decisions authority=NONE modifiesExecution=false',
    );
    this.timer = setInterval(() => void this.runOnce(), 60_000);
    this.timer.unref?.();
    setTimeout(() => void this.runOnce(), 12_000).unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  getStatus() {
    return {
      artifact: PLAN_B_V85_ARTIFACT,
      enabled: this.artifactReady,
      cohort: 'ENSEMBLE_SHADOW_DECISIONS' as const,
      sourceArtifact: PLAN_B_ENSEMBLE_ARTIFACT,
      sourcePolicyVersion: PLAN_B_ACTIVE_MODEL_POLICY_VERSION,
      executionAuthority: 'NONE' as const,
      modifiesExecution: false,
      cadenceSeconds: 60,
      checkpointsMinutes: [5, 10, 15, 30, 60, 120, 240],
      brokerSourceConfigured: true,
      brokerSourceMode: 'DECISION_TIME_DEMO_SESSION' as const,
      lastRunAt: this.lastRunAt?.toISOString() ?? null,
      lastScored: this.lastScored,
      lastCandidates: this.lastCandidates,
      observedCheckpoints: this.observedCheckpoints,
      distinctDecisionsObserved: 0,
      eligibleProfitDecisions: 0,
      protectRecommendations: 0,
      observeRecommendations: 0,
      evidenceMinimums: {
        distinctDecisions: POST_ENTRY_EVIDENCE_MIN_DISTINCT_DECISIONS,
        eligibleProfitDecisions: POST_ENTRY_EVIDENCE_MIN_ELIGIBLE_PROFIT_DECISIONS,
      },
      sampleMinimumSatisfied: false,
      evidenceState: 'COLLECTING_PROSPECTIVE_EVIDENCE' as
        | 'COLLECTING_PROSPECTIVE_EVIDENCE'
        | 'SAMPLE_FLOOR_MET_REVIEW_REQUIRED',
      paperPromotionEligible: false as const,
      promotionBlocker: 'MINIMUM_PROSPECTIVE_SAMPLE_NOT_MET' as
        | 'MINIMUM_PROSPECTIVE_SAMPLE_NOT_MET'
        | 'OUTCOME_QUALITY_REVIEW_REQUIRED',
      lastError: this.lastError,
    };
  }

  async getUserStatus(userId: string) {
    const status = this.getStatus();
    if (!userId) return status;
    const rows = (await this.dataSource.query(
      `
        SELECT
          count(*) FILTER (
            WHERE observation.state IN ('READY', 'NOT_YET_ELIGIBLE')
          )::int AS observed_checkpoints,
          count(DISTINCT observation.ensemble_shadow_decision_id) FILTER (
            WHERE observation.state IN ('READY', 'NOT_YET_ELIGIBLE')
          )::int AS distinct_decisions_observed,
          count(DISTINCT observation.ensemble_shadow_decision_id) FILTER (
            WHERE observation.state = 'READY' AND observation.eligible_profit_state IS TRUE
          )::int AS eligible_profit_decisions,
          count(*) FILTER (
            WHERE observation.state = 'READY' AND observation.action = 'PROTECT_SHADOW'
          )::int AS protect_recommendations,
          count(*) FILTER (
            WHERE observation.state = 'READY' AND observation.action = 'OBSERVE'
          )::int AS observe_recommendations
        FROM trading.ensemble_post_entry_shadow_observations AS observation
        INNER JOIN trading.ensemble_shadow_decisions AS decision
          ON decision.id = observation.ensemble_shadow_decision_id
        WHERE observation.user_id = $1
          AND observation.artifact = $2
          AND decision.engine_code = $3
          AND decision.model_version = $4
      `,
      [userId, PLAN_B_V85_ARTIFACT, ACTIVE_ENGINE_CODE, PLAN_B_ACTIVE_MODEL_POLICY_VERSION],
    )) as Array<{
      observed_checkpoints: number | string;
      distinct_decisions_observed: number | string;
      eligible_profit_decisions: number | string;
      protect_recommendations: number | string;
      observe_recommendations: number | string;
    }>;
    const observedCheckpoints = Number(rows[0]?.observed_checkpoints ?? 0);
    const distinctDecisionsObserved = Number(rows[0]?.distinct_decisions_observed ?? 0);
    const eligibleProfitDecisions = Number(rows[0]?.eligible_profit_decisions ?? 0);
    const protectRecommendations = Number(rows[0]?.protect_recommendations ?? 0);
    const observeRecommendations = Number(rows[0]?.observe_recommendations ?? 0);
    const sampleMinimumSatisfied =
      distinctDecisionsObserved >= POST_ENTRY_EVIDENCE_MIN_DISTINCT_DECISIONS &&
      eligibleProfitDecisions >= POST_ENTRY_EVIDENCE_MIN_ELIGIBLE_PROFIT_DECISIONS;

    return {
      ...status,
      observedCheckpoints,
      distinctDecisionsObserved,
      eligibleProfitDecisions,
      protectRecommendations,
      observeRecommendations,
      sampleMinimumSatisfied,
      evidenceState: sampleMinimumSatisfied
        ? ('SAMPLE_FLOOR_MET_REVIEW_REQUIRED' as const)
        : ('COLLECTING_PROSPECTIVE_EVIDENCE' as const),
      paperPromotionEligible: false as const,
      promotionBlocker: sampleMinimumSatisfied
        ? ('OUTCOME_QUALITY_REVIEW_REQUIRED' as const)
        : ('MINIMUM_PROSPECTIVE_SAMPLE_NOT_MET' as const),
    };
  }

  private writeEvidence(sql: string, params: unknown[]): Promise<unknown> {
    return this.managedResearch
      ? this.managedResearch.write(
          this.dataSource,
          'ensemble-post-entry-protection-shadow',
          sql,
          params,
        )
      : this.dataSource.query(sql, params);
  }

  async runOnce(now = new Date()): Promise<void> {
    if (this.managedResearch) {
      const generation = this.managedResearch.generation('ensemble-post-entry-protection-shadow');
      if (generation === undefined) return;
      if (this.running) return;
      if (this.managedArtifactGeneration !== generation) {
        this.managedArtifactGeneration = generation;
        await this.initializeArtifact();
      }
    }
    if (!this.artifactReady || this.running) return;
    this.running = true;
    this.lastScored = 0;
    this.lastCandidates = 0;

    try {
      const scannerUserId = this.scannerUserId();
      if (!scannerUserId) {
        this.lastError = 'SCANNER_USER_NOT_CONFIGURED';
        return;
      }
      const rows = await this.loadCandidates(scannerUserId, now);
      this.lastCandidates = rows.length;
      for (const row of rows) {
        await this.processDecision(row, now);
      }
      await this.refreshObservationCount();
      this.lastRunAt = now;
      this.lastError = null;
    } catch (error) {
      this.lastError = (error as Error).message;
      this.logger.warn(`v8.5 virtual post-entry shadow watcher failed: ${this.lastError}`);
    } finally {
      this.running = false;
    }
  }

  private async loadCandidates(userId: string, now: Date): Promise<ShadowDecisionRow[]> {
    return (await this.dataSource.query(
      `
        SELECT
          decision.id AS shadow_decision_id,
          decision.user_id,
          COALESCE(session_source.broker_connection_id, original_broker.id) AS broker_connection_id,
          decision.instrument,
          decision.direction,
          decision.evaluated_at,
          decision.entry_price,
          decision.confidence,
          decision.components,
          CASE
            WHEN admitted = true OR components ->> 'paperAdmitted' = 'true'
              THEN '${PLAN_B_V85_ARTIFACT}'
            ELSE '${REJECTED_EDGE_OUTCOME_SHADOW_ARTIFACT}'
          END AS observation_artifact
        FROM trading.ensemble_shadow_decisions AS decision
        -- The ensemble's source may be an internal paper-broker identity.
        -- The real broker-native DEMO session at decision time is authoritative.
        LEFT JOIN LATERAL (
          SELECT session.broker_connection_id
          FROM trading.trading_sessions AS session
          JOIN broker.broker_connections AS native
            ON native.id = session.broker_connection_id
           AND native.user_id = decision.user_id
           AND native.account_type = 'DEMO'
           AND native.broker_id IN ('ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader')
          WHERE session.user_id = decision.user_id
            AND session.execution_mode = 'FULL_AUTO'
            AND session.started_at <= decision.evaluated_at
            AND (session.ended_at IS NULL OR session.ended_at >= decision.evaluated_at)
          ORDER BY session.started_at DESC LIMIT 1
        ) AS session_source ON true
        LEFT JOIN broker.broker_connections AS original_broker
          ON original_broker.id = decision.broker_connection_id
         AND original_broker.user_id = decision.user_id
         AND original_broker.account_type = 'DEMO'
         AND original_broker.broker_id IN ('ctrader', 'pepperstone-ctrader', 'icmarkets-ctrader')
        WHERE decision.engine_code = $1
          AND decision.model_version = $2
          AND decision.user_id = $3
          AND (
            admitted = true
            OR components ->> 'paperAdmitted' = 'true'
            OR (
              COALESCE(NULLIF(components -> 'governance' ->> 'netExpectedR', '')::numeric, -999) >= ${REJECTED_EDGE_MIN_NET_EXPECTED_R}
              AND COALESCE(NULLIF(components -> 'governance' ->> 'executionSpreadEvidenceValid', '')::boolean, false)
              AND NOT EXISTS (
                SELECT 1
                FROM trading.ensemble_shadow_decisions AS prior
                WHERE prior.engine_code = decision.engine_code
                  AND prior.model_version = decision.model_version
                  AND prior.user_id = decision.user_id
                  AND prior.instrument = decision.instrument
                  AND prior.direction = decision.direction
                  AND (
                    prior.evaluated_at < decision.evaluated_at
                    OR (
                      prior.evaluated_at = decision.evaluated_at
                      AND prior.id < decision.id
                    )
                  )
                  AND prior.evaluated_at >= decision.evaluated_at - interval '${REJECTED_EDGE_EPISODE_GAP_MINUTES} minutes'
                  AND COALESCE(NULLIF(prior.components ->> 'paperAdmitted', '')::boolean, false) = false
                  AND COALESCE(NULLIF(prior.components -> 'governance' ->> 'netExpectedR', '')::numeric, -999) >= ${REJECTED_EDGE_MIN_NET_EXPECTED_R}
                  AND COALESCE(NULLIF(prior.components -> 'governance' ->> 'executionSpreadEvidenceValid', '')::boolean, false)
              )
            )
          )
          AND evaluated_at >= $4::timestamptz - interval '8 hours'
        ORDER BY evaluated_at ASC
      `,
      [ACTIVE_ENGINE_CODE, PLAN_B_ACTIVE_MODEL_POLICY_VERSION, userId, now.toISOString()],
    )) as ShadowDecisionRow[];
  }

  private async processDecision(row: ShadowDecisionRow, now: Date): Promise<void> {
    const openedAt = new Date(row.evaluated_at);
    const features = parseV85ShadowDecisionFeatures(row.components);
    if (!features || !Number.isFinite(openedAt.getTime())) {
      this.logger.warn(
        `v8.5 virtual shadow decision=${row.shadow_decision_id} skipped: immutable entry features are incomplete`,
      );
      return;
    }

    const observationEnd =
      features.outcomeResolvedAt && features.outcomeResolvedAt < now
        ? features.outcomeResolvedAt
        : now;

    const observationArtifact =
      row.observation_artifact === REJECTED_EDGE_OUTCOME_SHADOW_ARTIFACT
        ? REJECTED_EDGE_OUTCOME_SHADOW_ARTIFACT
        : PLAN_B_V85_ARTIFACT;

    const existing = (await this.dataSource.query(
      `
        SELECT checkpoint_minutes, state, reason, evaluated_at, response
        FROM trading.ensemble_post_entry_shadow_observations
        WHERE ensemble_shadow_decision_id = $1
          AND artifact = $2
      `,
      [row.shadow_decision_id, observationArtifact],
    )) as ExistingObservation[];

    const terminal = new Set(
      existing
        .filter((item) => v85ObservationTerminal(item, now))
        .map((item) => Number(item.checkpoint_minutes)),
    );

    const due = dueV85Checkpoints(openedAt, observationEnd, terminal);
    // Global static configuration may point to an old DEMO account. The
    // candidate query resolves an owner-bound broker-native DEMO source from
    // the session active AT THE DECISION TIME (or exact original DEMO source).
    // Missing source remains WAITING; it cannot be guessed or cross-account.
    const marketDataConnectionId = row.broker_connection_id || '';

    for (const checkpointMinutes of due) {
      const checkpointAt = new Date(openedAt.getTime() + checkpointMinutes * 60_000);
      let response: PlanBV85BrokerCheckpointResponse;

      if (!marketDataConnectionId) {
        response = {
          state: 'WAITING_FOR_BROKER_DATA',
          reason: 'BROKER_SOURCE_NOT_CONFIGURED',
          status: null,
          checkpoint_at: checkpointAt.toISOString(),
          score: null,
        };
      } else {
        response = await this.aiEngineClient.scorePlanBV85PostEntryBrokerCheckpoint({
          userId: row.user_id,
          brokerConnectionId: marketDataConnectionId,
          instrument: row.instrument,
          direction: row.direction,
          entryPrice: Number(row.entry_price),
          stopLoss: features.stopLoss,
          openedAt,
          checkpointMinutes,
          confidence: Number(row.confidence),
          candidateScore: features.candidateScore,
          extensionAtr: features.extensionAtr,
          volatilityScore: features.volatilityScore,
          emaSeparation: features.emaSeparation,
          mtfStrength: features.mtfStrength,
          rsi14: features.rsi14,
        });
      }

      // The score API has no broker-write authority. Persist attempts within
      // the existing JSON response for bounded recovery after transient errors.
      const previous = existing.find(
        (item) => Number(item.checkpoint_minutes) === checkpointMinutes,
      );
      const retryAttempts = previous ? v85RetryAttempts(previous) + 1 : 1;
      const responseWithRetry =
        response.state === 'ERROR' && response.reason === 'POST_ENTRY_SCORING_FAILED'
          ? { ...response, researchRetryAttempts: retryAttempts }
          : response;
      await this.persistObservation(
        row,
        observationArtifact,
        checkpointMinutes,
        checkpointAt,
        marketDataConnectionId || null,
        responseWithRetry,
      );

      if (response.state === 'READY') {
        this.lastScored += 1;
        this.logger.log(
          `v8.5 virtual shadow decision=${row.shadow_decision_id} ${row.instrument} checkpoint=${checkpointMinutes}m ` +
            `artifact=${observationArtifact} action=${response.score?.action ?? 'UNKNOWN'} ` +
            `probability=${response.score?.probability ?? 'n/a'} authority=NONE`,
        );
      }
    }
  }

  private async persistObservation(
    row: ShadowDecisionRow,
    observationArtifact: string,
    checkpointMinutes: number,
    checkpointAt: Date,
    marketDataConnectionId: string | null,
    response: PlanBV85BrokerCheckpointResponse,
  ): Promise<void> {
    const score = response.score ?? null;

    await this.writeEvidence(
      `
        INSERT INTO trading.ensemble_post_entry_shadow_observations (
          user_id,
          ensemble_shadow_decision_id,
          market_data_connection_id,
          artifact,
          checkpoint_minutes,
          checkpoint_at,
          evaluated_at,
          state,
          reason,
          probability,
          threshold,
          current_r,
          eligible_profit_state,
          action,
          market_data_sources,
          response,
          execution_authority,
          modifies_execution,
          updated_at
        )
        VALUES (
          $1,$2,$3,$4,$5,$6,now(),$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15::jsonb,'NONE',false,now()
        )
        ON CONFLICT (ensemble_shadow_decision_id, artifact, checkpoint_minutes)
        DO UPDATE SET
          market_data_connection_id = EXCLUDED.market_data_connection_id,
          evaluated_at = now(),
          state = EXCLUDED.state,
          reason = EXCLUDED.reason,
          probability = EXCLUDED.probability,
          threshold = EXCLUDED.threshold,
          current_r = EXCLUDED.current_r,
          eligible_profit_state = EXCLUDED.eligible_profit_state,
          action = EXCLUDED.action,
          market_data_sources = EXCLUDED.market_data_sources,
          response = EXCLUDED.response,
          execution_authority = 'NONE',
          modifies_execution = false,
          updated_at = now()
      `,
      [
        row.user_id,
        row.shadow_decision_id,
        marketDataConnectionId,
        observationArtifact,
        checkpointMinutes,
        checkpointAt.toISOString(),
        response.state,
        response.reason ?? null,
        score?.probability ?? null,
        score?.threshold ?? null,
        score?.current_r ?? null,
        score?.eligible_profit_state ?? null,
        score?.action ?? null,
        JSON.stringify(response.market_data_sources ?? null),
        JSON.stringify(response),
      ],
    );
  }

  private async refreshObservationCount(): Promise<void> {
    const rows = (await this.dataSource.query(
      `
        SELECT count(*)::int AS count
        FROM trading.ensemble_post_entry_shadow_observations AS observation
        INNER JOIN trading.ensemble_shadow_decisions AS decision
          ON decision.id = observation.ensemble_shadow_decision_id
        WHERE observation.artifact = $1
          AND decision.engine_code = $2
          AND decision.model_version = $3
          AND observation.state IN ('READY', 'NOT_YET_ELIGIBLE')
      `,
      [PLAN_B_V85_ARTIFACT, ACTIVE_ENGINE_CODE, PLAN_B_ACTIVE_MODEL_POLICY_VERSION],
    )) as Array<{ count: number | string }>;
    this.observedCheckpoints = Number(rows[0]?.count ?? 0);
  }

  private scannerUserId(): string {
    return this.config.get<string>('vpsForexScanner.userId', '').trim();
  }
}
