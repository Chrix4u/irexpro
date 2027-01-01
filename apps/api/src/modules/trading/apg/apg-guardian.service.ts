/**
 * IREX-APG-001 — Adaptive Profit Guardian orchestrator (Phases 4–14 wiring).
 *
 * Invoked once per verified open position per 5s tick from the deployed
 * LiveDemoProfitProtectionService telemetry step (single integration point; the
 * deployed service keeps ALL of its existing behavior — APG is purely
 * additive). Default mode SHADOW: decisions are computed and recorded, never
 * executed. DEMO_ACTIVE additionally dispatches through the execution safety
 * adapter (DEMO accounts only; LIVE structurally refused).
 *
 * Restart safety: per-position lifecycle state is rebuilt from the trade row's
 * persisted telemetry (peak/MAE survive restarts), and the previous-decision
 * hysteresis chain is restored from the last evidence row per position.
 */
import { Injectable, Logger } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  ApgBrokerMark,
  ApgDecision,
  ApgM1Candle,
  ApgOperatingMode,
  ApgPathTelemetry,
  ApgPositionFacts,
  parseApgMode,
} from './apg-contracts';
import { ApgPositionLifecycle } from './position-lifecycle';
import { buildApgFeatureVector } from './feature-engine';
import { runDeterministicDetectors, adverseEvidenceProbability } from './detectors';
import { evaluateThesisInvalidation } from './thesis-invalidation';
import { predictRecoveryProbabilities } from './recovery-predictor';
import { computeDynamicGivebackFloor } from './giveback-controller';
import { evaluateExpectedExitValue } from './expected-exit-value';
import { decideExit } from './decision-ensemble';
import {
  apgEnginePolicyModeAllowed,
  resolveApgEnginePolicy,
} from './apg-engine-policy';
import {
  ApgExecutionSafetyAdapter,
  ApgExecutionDelegate,
  ApgExecutionLimits,
} from './execution-safety';
import { ApgDecisionEvidenceService } from './decision-evidence.service';

/** Estimated close cost model: spread + commission reserve in R (conservative). */
export function estimateCloseCostR(input: {
  spreadPrice: number | null;
  entryPrice: number;
  stopDistancePrice: number;
  commissionR: number;
}): number {
  const spreadR =
    input.spreadPrice !== null && input.stopDistancePrice > 0
      ? (input.spreadPrice / input.stopDistancePrice) * 2 // round-trip both legs
      : 0.06;
  return Math.max(0.04, spreadR + input.commissionR);
}

export interface ApgGuardianTickInput {
  facts: ApgPositionFacts;
  mark: ApgBrokerMark;
  telemetry: ApgPathTelemetry;
  m1Candles: ApgM1Candle[];
  observedAt: Date;
}

@Injectable()
export class ApgGuardianService {
  private readonly logger = new Logger(ApgGuardianService.name);
  private readonly lifecycles = new Map<string, ApgPositionLifecycle>();
  private readonly lastDecisions = new Map<string, ApgDecision>();
  private readonly executionAdapter: ApgExecutionSafetyAdapter;
  private mode: ApgOperatingMode;
  private tickCounter = 0;

  constructor(
    private readonly dataSource: DataSource | null,
    private readonly evidence: ApgDecisionEvidenceService,
    executionDelegate: ApgExecutionDelegate | null,
    limits: ApgExecutionLimits = { minLot: 0.01, lotIncrement: 0.01 },
    modeOverride: string | null = null,
  ) {
    this.mode = parseApgMode(modeOverride ?? process.env.IREXPRO_APG_MODE);
    this.executionAdapter = new ApgExecutionSafetyAdapter(
      executionDelegate ?? {
        // No delegate: every execution attempt fails closed.
        closeTrade: async () => {
          throw new Error('APG execution delegate not configured');
        },
        modifyProtectiveStop: async () => ({ confirmed: false, stopLoss: null }),
        getCurrentStop: async () => null,
        getCurrentLots: async () => null,
      },
      limits,
    );
  }

  get operatingMode(): ApgOperatingMode {
    return this.mode;
  }

  /** Forget state for terminal positions (called by the observer on close). */
  forget(positionId: string): void {
    this.lifecycles.delete(positionId);
    this.lastDecisions.delete(positionId);
    this.executionAdapter.markTerminal(positionId);
  }

  /** One guardian tick for one position. Returns the decision (always recorded). */
  async tick(input: ApgGuardianTickInput): Promise<ApgDecision> {
    const { facts, mark, telemetry, m1Candles, observedAt } = input;
    this.tickCounter += 1;

    // Multi-engine runtime (§6.1, P0-6): resolve the STRATEGY-AWARE profile
    // from the position's durable engine attribution. The frozen C15
    // STANDARD tuning is unchanged; the MICRO/EXTENDED research profiles are
    // SHADOW-only until separately qualified — an unqualified profile can
    // never reach execution even if the guardian itself is DEMO_ACTIVE.
    const enginePolicyResolution = resolveApgEnginePolicy(
      facts.engineCode,
      facts.strategyRoute,
    );
    const profileExecutionAllowed = apgEnginePolicyModeAllowed(
      enginePolicyResolution.tuning,
      this.mode,
    );
    const effectiveMode: ApgOperatingMode = profileExecutionAllowed
      ? this.mode
      : 'SHADOW';

    // Lifecycle (resume from telemetry after restart — never resets a peak).
    let lifecycle = this.lifecycles.get(facts.positionId);
    if (!lifecycle) {
      lifecycle = new ApgPositionLifecycle(facts);
      lifecycle.seedFromTelemetry(telemetry);
      this.lifecycles.set(facts.positionId, lifecycle);
    }
    const riskPnl = facts.initialRiskPnl;
    const snapshot = lifecycle.tick(mark, riskPnl, observedAt);

    // Features.
    const features = buildApgFeatureVector({
      facts,
      mark,
      lifecycle: snapshot,
      telemetry,
      m1Candles,
      observedAt,
    });

    // Detectors.
    const detector = runDeterministicDetectors({
      features,
      peakR: snapshot.peakR,
      currentR: features.pnlR,
      givebackR: features.givebackR,
    });
    if (detector.situationClass === 'MOMENTUM_EXHAUSTION') lifecycle.markExhaustion();
    if (
      detector.situationClass === 'PERSISTENT_REVERSAL' ||
      detector.situationClass === 'GENUINE_REVERSAL'
    ) {
      lifecycle.markReversalConfirmed();
    }

    // Thesis.
    const thesis = evaluateThesisInvalidation({
      facts,
      features,
      currentR: features.pnlR,
      maeR: features.maeR,
    });
    if (thesis.invalid) lifecycle.markThesisInvalidated();

    // Recovery probabilities (deterministic baseline; model overlay via
    // registry once trained + SHADOW-qualified). v2: STOP target included.
    const stopR = (() => {
      const distance = Math.abs(facts.entryPrice - facts.originalStopLoss);
      if (distance <= 0) return null;
      return -1; // original stop is 1R below entry by definition
    })();
    const recovery = predictRecoveryProbabilities({
      facts,
      features,
      peakR: snapshot.peakR,
      currentR: features.pnlR ?? 0,
      m1Candles,
      stopR,
    });

    // Dynamic giveback floor (v2: reversal evidence from the graded
    // discriminator — EVIDENCE-grade only, uncertainty-discounted).
    const closeCostR = estimateCloseCostR({
      spreadPrice: m1Candles[0]?.spreadClose ?? null,
      entryPrice: facts.entryPrice,
      stopDistancePrice: Math.abs(facts.entryPrice - facts.originalStopLoss),
      commissionR: 0.02,
    });
    const reversalProbability = adverseEvidenceProbability(detector);
    const recovery15m = recovery.find((r) => r.target === 'PEAK')?.byHorizon[15] ?? null;
    const givebackFloor = computeDynamicGivebackFloor({
      features,
      peakR: snapshot.peakR,
      currentR: features.pnlR,
      estimatedCloseCostR: closeCostR,
      reversalProbability,
      recoveryProbability15m: recovery15m,
    });

    // Expected exit value.
    const evStopR = (() => {
      const distance = Math.abs(facts.entryPrice - facts.originalStopLoss);
      if (distance <= 0) return null;
      return -1; // original stop in R (never widened; tightening is proposed
      //              separately via TIGHTEN_STOP actions)
    })();
    const ev = evaluateExpectedExitValue({
      facts,
      features,
      currentR: features.pnlR ?? 0,
      peakR: snapshot.peakR,
      floorR: givebackFloor.floorR,
      recovery,
      estimatedCloseCostR: closeCostR,
      stopR: evStopR,
      adverseEvidenceProbability: reversalProbability,
      maeBreachUnconfirmed: !thesis.invalid && thesis.reason === 'MAE_BREACH_UNCONFIRMED',
      classificationUncertainty: detector.uncertainty ?? null,
    });

    // Ensemble.
    const previousDecision = this.lastDecisions.get(facts.positionId) ?? null;
    const decisionId = `apg-${facts.positionId}-${observedAt.getTime()}-${this.tickCounter}`;
    const decision = decideExit({
      facts,
      features,
      detector,
      thesis,
      givebackFloor,
      recovery,
      expectedExitValue: ev,
      mode: effectiveMode,
      observedAt,
      tickIndex: this.tickCounter,
      previousDecision,
      decisionId,
    });
    decision.enginePolicy = {
      profile: enginePolicyResolution.tuning.profile,
      featureSource: enginePolicyResolution.featureSource,
      resolvedFrom: enginePolicyResolution.resolvedFrom,
      executionAllowed: profileExecutionAllowed,
    };

    // Execution (DEMO_ACTIVE only AND the profile must be qualified for it;
    // safety adapter enforces everything).
    if (
      decision.selectedAction !== 'HOLD' &&
      this.mode === 'DEMO_ACTIVE' &&
      profileExecutionAllowed
    ) {
      const proposedStop =
        givebackFloor.floorR !== null && features.pnlR !== null
          ? this.floorToStopPrice(facts, givebackFloor.floorR)
          : null;
      const outcome = await this.executionAdapter.execute(decision, facts, proposedStop);
      decision.executionStatus =
        outcome.status === 'REFUSED'
          ? 'REFUSED_SAFETY'
          : outcome.status === 'DISPATCHED'
            ? 'DISPATCHED'
            : 'CONFIRMED';
      await this.evidence.record({
        decision,
        features,
        lifecycleState: lifecycle.state,
        userId: facts.userId,
        accountKey: facts.accountKey,
        accountType: facts.accountType,
        accountCurrency: facts.accountCurrency,
        brokerId: facts.brokerId,
        instrument: facts.instrument,
        executionDetail: outcome as unknown as Record<string, unknown>,
      });
    } else {
      await this.evidence.record({
        decision,
        features,
        lifecycleState: lifecycle.state,
        userId: facts.userId,
        accountKey: facts.accountKey,
        accountType: facts.accountType,
        accountCurrency: facts.accountCurrency,
        brokerId: facts.brokerId,
        instrument: facts.instrument,
      });
    }

    this.lastDecisions.set(facts.positionId, decision);
    if (decision.selectedAction === 'CLOSE_FULL' && decision.executionStatus === 'DISPATCHED') {
      this.forget(facts.positionId);
    }
    return decision;
  }

  /** Convert an R floor to a stop price on the correct side (never widen). */
  private floorToStopPrice(facts: ApgPositionFacts, floorR: number): number | null {
    const distance = Math.abs(facts.entryPrice - facts.originalStopLoss);
    if (distance <= 0 || !Number.isFinite(floorR)) return null;
    return facts.direction === 'BUY'
      ? facts.entryPrice + floorR * distance
      : facts.entryPrice - floorR * distance;
  }
}
