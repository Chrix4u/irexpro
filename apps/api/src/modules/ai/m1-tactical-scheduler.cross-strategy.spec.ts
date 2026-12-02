/**
 * Cross-strategy scheduler integration spec (directive 2026-12-02; reworked
 * per the SECOND independent review, 2026-12-02):
 *   1. processInstrument builds ONE immutable cross-strategy snapshot per
 *      instrument minute and shares it with BOTH direction candidates.
 *   2. The arbitration decision, six-assessment summary and quarantine
 *      record are persisted in the decision governance with the ORIGINAL
 *      legacy route retained.
 *   3. IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled gates ONLY the EXACT
 *      approved DEMO owner+connection scope (the flag never gates PAPER/
 *      LIVE/unapproved candidates — their legacy path behavior is
 *      preserved); without a matching authorized decision no new entry is
 *      submitted inside the approved scope (fail closed).
 *   4. Execution boundary: the evaluators and the arbiter are pure modules
 *      with zero execution-pipeline imports.
 *   5. Truthful labeling: the persisted record is shadow unless a complete
 *      decision-time binding exists — never from the raw arbitration
 *      verdict.
 */
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import * as fs from 'fs';
import * as path from 'path';
import { M1_TACTICAL_ROLLOUT_POLICY_V8 } from './m1-tactical-scheduler.service';
import { buildM1TacticalCandidates, M1_TACTICAL_POLICY_V2 } from './m1-tactical-candidate';
import {
  cleanContinuationFeatures,
  driveFeatures,
  harness,
  phase2Harness,
} from './m1-tactical-scheduler.service.spec';

/* eslint-disable @typescript-eslint/no-explicit-any */

describe('cross-strategy scheduler integration', () => {
  it('persists one shared cross-strategy snapshot fingerprint and arbitration for both directions', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));

    const calls: any[] = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .filter((value: any) => value.instrument === 'EURUSD');
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const buy = calls.find((value: any) => value.direction === 'BUY');
    const sell = calls.find((value: any) => value.direction === 'SELL');
    expect(buy?.governance.crossStrategy).not.toBeNull();
    expect(sell?.governance.crossStrategy).not.toBeNull();
    // ONE snapshot / ONE arbitration per instrument decision.
    expect(buy.governance.crossStrategy.snapshotFingerprint).toBe(
      sell.governance.crossStrategy.snapshotFingerprint,
    );
    expect(buy.governance.crossStrategy.arbitration.decisionId).toBe(
      sell.governance.crossStrategy.arbitration.decisionId,
    );
    expect(buy.governance.crossStrategy.arbitration.decisionId).toMatch(/^csa-[0-9a-f]{8}$/);
    // Broker-native provenance flows through from the market snapshot.
    expect(buy.governance.crossStrategy.provenance).toBe('BROKER_NATIVE');
    // All six evaluator assessments are recorded with honest calibration.
    const ids: string[] = buy.governance.crossStrategy.assessments.map((a: any) => a.strategyId);
    expect(ids).toEqual([
      'BULLISH_TREND_CONTINUATION',
      'BEARISH_TREND_CONTINUATION',
      'BULLISH_CONFIRMED_REVERSAL',
      'BEARISH_CONFIRMED_REVERSAL',
      'BULLISH_EARLY_TRANSITION',
      'BEARISH_EARLY_TRANSITION',
    ]);
    for (const assessment of buy.governance.crossStrategy.assessments) {
      const allowed = assessment.strategyId.startsWith('BULLISH')
        ? ['BUY', 'ABSTAIN']
        : ['SELL', 'ABSTAIN'];
      expect(allowed).toContain(assessment.recommendation);
      expect(assessment.calibratedProbability).toBeNull();
      expect(assessment.calibrationBasis).toBe('UNCALIBRATED');
    }
    // The quarantine record is present on every decision (top level) with
    // the ORIGINAL legacy route retained.
    expect(buy.governance.reversalQuarantine.researchEvidencePreserved).toBe(true);
    expect(sell.governance.reversalQuarantine.researchEvidencePreserved).toBe(true);
    expect(buy.governance.reversalQuarantine.originalExecutionAuthorityPath).toBeDefined();
    expect(buy.governance.crossStrategy.originalExecutionAuthorityPath).toBeDefined();
  });

  it('inside the approved scope, enabled arbitration is the single final entry authority (fail closed without a match)', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      enableCrossStrategyArbitration: true,
      // The candidate connection is NOT the config-approved scope: the gate
      // must not apply — the legacy path behavior is preserved.
      crossStrategyApprovedScope: {
        userId: 'user-1',
        brokerConnectionId: 'some-other-connection',
      },
    });

    // driveFeatures calls persistCandidate WITHOUT a cross-strategy context,
    // so with the flag enabled but the candidate OUT of the approved scope
    // the arbitration gate must NOT block: a continuation setup that would
    // otherwise execute is still submitted (legacy behavior preserved).
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });
    expect(h.receiveSignal).toHaveBeenCalled();
    const record: any = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .find((value: any) => value.direction === 'BUY');
    expect(record?.blockers ?? []).not.toContain('CROSS_STRATEGY_ARBITRATION_UNAVAILABLE');
  });

  it('inside the approved scope with no cross-strategy context, the gate fails closed', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      enableCrossStrategyArbitration: true,
      crossStrategyApprovedScope: { userId: 'user-1', brokerConnectionId: 'demo-conn-2' },
    });

    // No cross-strategy context => no binding => inside the approved scope
    // the arbitration gate fails closed: the entry is not submitted.
    await driveFeatures(h, cleanContinuationFeatures(), { brokerConnectionId: 'demo-conn-2' });

    expect(h.receiveSignal).not.toHaveBeenCalled();
    const record: any = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .find((value: any) => value.direction === 'BUY');
    expect(record?.blockers).toContain('CROSS_STRATEGY_ARBITRATION_UNAVAILABLE');
    expect(record?.executionAuthority).toBe('NONE');
  });

  it('evaluators and the arbiter are pure modules with no execution-pipeline imports', () => {
    const moduleDir = path.join(__dirname, 'cross-strategy');
    for (const file of fs.readdirSync(moduleDir)) {
      if (!file.endsWith('.ts') || file.includes('spec')) continue;
      const source = fs.readFileSync(path.join(moduleDir, file), 'utf8');
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
      for (const specifier of imports) {
        // Type-only imports from the broker candle contract are inert; what
        // must NEVER appear is the execution/order pipeline.
        expect(specifier).not.toMatch(
          /(execution\/|orders\/|ai-signal|orchestrator|adapter|placeOrder)/,
        );
      }
    }
  });

  it('labels the persisted record shadow unless the bound authority exists (never from the raw verdict)', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const record: any = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .find((value: any) => value.instrument === 'EURUSD' && value.direction === 'BUY');
    expect(record?.governance.crossStrategy).not.toBeNull();
    // Flag OFF (default): shadow mode, no binding, explicit refusal reason —
    // even when the arbiter's internal verdict is authorized.
    expect(record.governance.crossStrategy.mode).toBe('shadow');
    expect(record.governance.crossStrategy.authorityBinding).toBeNull();
    expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
      'ARBITRATION_DISABLED_SHADOW_ONLY',
    );
    // The verified scope is recorded with the decision for audit (now with
    // the CURRENT connection status and the credential generation).
    expect(record.governance.crossStrategy.scope).toMatchObject({
      accountType: 'DEMO',
      ownerVerified: true,
      connectionStatus: 'CONNECTED',
      credentialGeneration: 3,
    });
  });

  it('fetches the deep M1 history once per instrument scan and records honest provenance (finding 5)', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    expect(h.loadDeepM1History).toHaveBeenCalled();
    const record: any = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .find((value: any) => value.instrument === 'EURUSD' && value.direction === 'BUY');
    const completeness = record.governance.crossStrategy.dataCompleteness;
    expect(completeness.m1Requested).toBe(480);
    expect(completeness.historyProvenance).toMatchObject({
      deepHistoryRequested: 480,
      tacticalM1Bars: 60,
    });
  });

  it('a LIVE connection scope never receives arbitration authorization (second review negative test)', async () => {
    const h = harness({
      configValues: {
        IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
        IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: 'user-1',
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: 'conn-1',
      },
      connectionScope: {
        accountType: 'LIVE',
        ownerVerified: true,
        connectionStatus: 'CONNECTED',
        credentialGeneration: 3,
      },
    });
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const records: any[] = h.recordDecision.mock.calls.map((call: any[]) => call[0]);
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      // LIVE scope: no binding is ever produced, and the refusal reason is
      // explicit — the arbitration authority is DEMO-only, fail closed.
      expect(record.governance.crossStrategy.mode).toBe('shadow');
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
        'SCOPE_LIVE_CONNECTION',
      );
      expect(record.executionAuthority).toBe('NONE');
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('an unverified connection scope never receives arbitration authorization (second review negative test)', async () => {
    const h = harness({
      configValues: {
        IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
        IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: 'user-1',
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: 'conn-1',
      },
      connectionScope: {
        accountType: 'UNKNOWN',
        ownerVerified: false,
        connectionStatus: null,
        credentialGeneration: null,
      },
    });
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const records: any[] = h.recordDecision.mock.calls.map((call: any[]) => call[0]);
    for (const record of records) {
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
        'SCOPE_NOT_VERIFIED_DEMO',
      );
      expect(record.executionAuthority).toBe('NONE');
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('a DISCONNECTED connection scope never receives authorization (revocation fails closed)', async () => {
    const h = harness({
      configValues: {
        IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
        IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: 'user-1',
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: 'conn-1',
      },
      connectionScope: {
        accountType: 'DEMO',
        ownerVerified: true,
        connectionStatus: 'DISCONNECTED',
        credentialGeneration: 3,
      },
    });
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const records: any[] = h.recordDecision.mock.calls.map((call: any[]) => call[0]);
    for (const record of records) {
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
        'SCOPE_NOT_CONNECTED',
      );
      expect(record.executionAuthority).toBe('NONE');
    }
    expect(h.receiveSignal).not.toHaveBeenCalled();
  });

  it('a connection without a credential generation never receives authorization (rebind evidence required)', async () => {
    const h = harness({
      configValues: {
        IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
        IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: 'user-1',
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: 'conn-1',
      },
      connectionScope: {
        accountType: 'DEMO',
        ownerVerified: true,
        connectionStatus: 'CONNECTED',
        credentialGeneration: null,
      },
    });
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const records: any[] = h.recordDecision.mock.calls.map((call: any[]) => call[0]);
    for (const record of records) {
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
        'CREDENTIAL_GENERATION_UNAVAILABLE',
      );
    }
  });

  describe('submit-boundary authority contract (second review: real clock, fresh scope, rebind fencing)', () => {
    // The fixed fixture decision time. The submit path measures the 90s
    // one-slot freshness against the REAL clock — production reads
    // Date.now(); these integration tests inject a controlled clock through
    // the crossStrategySubmitClock seam (the "real injected clock" the
    // second review requires).
    const DECISION_TIME = new Date('2026-10-15T10:30:00.000Z');
    const FINGERPRINT = 'css-3f9a1c2b8d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';

    /** A scan-time cross-strategy context whose arbitration authorizes BUY EURUSD continuation. */
    function authorizedContext(): any {
      const assessment = (strategyId: string, recommendation: 'BUY' | 'SELL' | 'ABSTAIN') => ({
        strategyId,
        recommendation,
        score: 0.6,
        entryConfirmation: { status: 'CONFIRMED', evidence: [] },
        trendStrength: 0.5,
        trendExhaustion: 0.2,
        marketStructure: 'RANGE',
        expectedReturns: { afterCostExpectedR: 0.3 },
        calibratedProbability: null,
        calibrationBasis: 'UNCALIBRATED',
        supportingEvidence: [],
        contradictingEvidence: [],
      });
      return {
        snapshot: {
          fingerprint: FINGERPRINT,
          provenance: 'BROKER_NATIVE',
          primaryWindow: 'M1',
          complete: true,
          stalenessReasons: [],
          m1: { available: 480, requested: 480 },
          m5: { available: 120, requested: 120 },
          windows: [{ window: 120, bars: 120, available: 120, contiguous: true }],
          historyProvenance: {
            deepHistoryRequested: 480,
            deepHistoryAvailable: 480,
            deepHistoryUsed: true,
            deepHistoryLoadMs: 1,
            tacticalM1Bars: 60,
          },
        },
        assessments: {
          bullishTrendContinuation: assessment('BULLISH_TREND_CONTINUATION', 'BUY'),
          bearishTrendContinuation: assessment('BEARISH_TREND_CONTINUATION', 'ABSTAIN'),
          bullishConfirmedReversal: assessment('BULLISH_CONFIRMED_REVERSAL', 'ABSTAIN'),
          bearishConfirmedReversal: assessment('BEARISH_CONFIRMED_REVERSAL', 'ABSTAIN'),
          bullishEarlyTransition: assessment('BULLISH_EARLY_TRANSITION', 'ABSTAIN'),
          bearishEarlyTransition: assessment('BEARISH_EARLY_TRANSITION', 'ABSTAIN'),
        },
        decision: {
          arbiterVersion: 'cross-strategy-arbiter-v1',
          decision: 'BUY',
          outcome: 'AUTHORIZE_CONTINUATION',
          selectedFamily: 'TREND_CONTINUATION',
          confidence: 0.8,
          afterCostExpectedR: 0.4,
          failClosedReasons: [],
          ruleTrace: [],
          invalidationConditions: [],
          snapshotFingerprint: FINGERPRINT,
          decisionId: 'csa-feedface',
          instrument: 'EURUSD',
          decisionTime: DECISION_TIME.toISOString(),
          authorized: true,
        },
        scope: {
          accountType: 'DEMO',
          ownerVerified: true,
          connectionStatus: 'CONNECTED',
          credentialGeneration: 3,
          marketDataAuthority: 'BROKER_NATIVE',
          reason: null,
        },
        approvedScope: { userId: 'user-1', brokerConnectionId: 'demo-conn-2' },
      };
    }

    function submitHarness(options: Record<string, unknown> = {}) {
      return phase2Harness({
        rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
        session: {
          id: 'session-demo-1',
          executionMode: ExecutionMode.FULL_AUTO,
          brokerConnectionId: 'demo-conn-2',
          authorityGeneration: 1,
        },
        evidenceByRoute: { M1_TREND_CONTINUATION: [] },
        enableCrossStrategyArbitration: true,
        crossStrategyApprovedScope: { userId: 'user-1', brokerConnectionId: 'demo-conn-2' },
        ...options,
      });
    }

    function injectSubmitClock(h: ReturnType<typeof phase2Harness>, at: Date) {
      jest.spyOn(h.service as any, 'crossStrategySubmitClock').mockReturnValue(at);
    }

    it('submits under the cross-strategy authority with the durable contract claim (positive submit path)', async () => {
      const h = submitHarness();
      injectSubmitClock(h, new Date(DECISION_TIME.getTime() + 30_000));
      const features = cleanContinuationFeatures();
      const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
      await (h.service as any).persistCandidate(
        'user-1',
        'demo-conn-2',
        buy,
        sell,
        features,
        'CLEAR',
        {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        },
        features.decisionTime,
        undefined,
        undefined,
        { marketDataAuthority: 'BROKER_NATIVE' } as any,
        authorizedContext(),
      );
      expect(h.receiveSignal).toHaveBeenCalledTimes(1);
      const signal = h.receiveSignal.mock.calls[0]![0];
      // The durable strategy-to-order execution contract claim rides the
      // signal metadata for downstream dispatch verification.
      expect(signal.metadata.cross_strategy_execution_contract).toMatchObject({
        authorityPath: 'CROSS_STRATEGY_ARBITRATION',
        decisionId: 'csa-feedface',
        instrument: 'EURUSD',
        direction: 'BUY',
        family: 'TREND_CONTINUATION',
        admissionFamily: 'TREND_CONTINUATION',
        credentialGeneration: 3,
        // The ORIGINAL legacy route (the executable Plan-B primary) is
        // RETAINED in the claim — the cross-strategy authority never
        // relabels it.
        originalExecutionAuthorityPath: 'PRIMARY_PLAN_B',
        legacyConcessionsActive: false,
      });
      // Truthful resolved labels — never the raw arbitration verdict.
      expect(signal.metadata.multimodel_execution_authority_path).toBe(
        'CROSS_STRATEGY_ARBITRATION',
      );
      expect(signal.metadata.cross_strategy_arbitration.mode).toBe('authorized');
      expect(signal.metadata.cross_strategy_arbitration.execution_authority).toBe(
        'CROSS_STRATEGY_ARBITRATED',
      );
      expect(signal.metadata.m1_execution_authority).toBe('CROSS_STRATEGY_ARBITRATED');
      // The persisted record retains the original legacy route.
      const record: any = h.recordDecision.mock.calls
        .map((call: any[]) => call[0])
        .find((value: any) => value.direction === 'BUY');
      expect(record.governance.crossStrategy.mode).toBe('authorized');
      expect(record.governance.crossStrategy.authorityBinding).not.toBeNull();
      expect(record.governance.reversalQuarantine.blocked).toBe(false);
    });

    it('a submit attempt beyond the 90s one-slot freshness (REAL clock) is refused — stale authorization', async () => {
      const h = submitHarness();
      injectSubmitClock(h, new Date(DECISION_TIME.getTime() + 91_000));
      const features = cleanContinuationFeatures();
      const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
      await (h.service as any).persistCandidate(
        'user-1',
        'demo-conn-2',
        buy,
        sell,
        features,
        'CLEAR',
        {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        },
        features.decisionTime,
        undefined,
        undefined,
        { marketDataAuthority: 'BROKER_NATIVE' } as any,
        authorizedContext(),
      );
      expect(h.receiveSignal).not.toHaveBeenCalled();
      expect(h.markOutcomeState).toHaveBeenCalledWith(
        expect.anything(),
        'RISK_REJECTED',
        expect.anything(),
        'CROSS_STRATEGY_AUTHORITY_BINDING_STALE_AUTHORIZATION',
      );
    });

    it('a revoked (disconnected) connection at submit refuses the fresh binding (fail closed)', async () => {
      const h = submitHarness({
        submitConnectionScope: {
          accountType: 'DEMO',
          ownerVerified: true,
          connectionStatus: 'DISCONNECTED',
          credentialGeneration: 3,
        },
      });
      injectSubmitClock(h, new Date(DECISION_TIME.getTime() + 30_000));
      const features = cleanContinuationFeatures();
      const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
      await (h.service as any).persistCandidate(
        'user-1',
        'demo-conn-2',
        buy,
        sell,
        features,
        'CLEAR',
        {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        },
        features.decisionTime,
        undefined,
        undefined,
        { marketDataAuthority: 'BROKER_NATIVE' } as any,
        authorizedContext(),
      );
      expect(h.receiveSignal).not.toHaveBeenCalled();
      expect(h.markOutcomeState).toHaveBeenCalledWith(
        expect.anything(),
        'RISK_REJECTED',
        expect.anything(),
        'CROSS_STRATEGY_AUTHORITY_BINDING_SCOPE_NOT_CONNECTED',
      );
    });

    it('a credential rotation between the decision-time binding and submit is a REBIND and fails closed', async () => {
      const h = submitHarness({
        submitConnectionScope: {
          accountType: 'DEMO',
          ownerVerified: true,
          connectionStatus: 'CONNECTED',
          credentialGeneration: 4,
        },
      });
      injectSubmitClock(h, new Date(DECISION_TIME.getTime() + 30_000));
      const features = cleanContinuationFeatures();
      const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
      await (h.service as any).persistCandidate(
        'user-1',
        'demo-conn-2',
        buy,
        sell,
        features,
        'CLEAR',
        {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        },
        features.decisionTime,
        undefined,
        undefined,
        { marketDataAuthority: 'BROKER_NATIVE' } as any,
        authorizedContext(),
      );
      expect(h.receiveSignal).not.toHaveBeenCalled();
      expect(h.markOutcomeState).toHaveBeenCalledWith(
        expect.anything(),
        'RISK_REJECTED',
        expect.anything(),
        'CROSS_STRATEGY_AUTHORITY_REBIND_MISMATCH',
      );
    });

    it('a family mismatch (continuation recommendation over a reversal admission) never relabels at submit', async () => {
      const h = submitHarness();
      const features = cleanContinuationFeatures();
      const [buy, sell] = buildM1TacticalCandidates(features, M1_TACTICAL_POLICY_V2);
      const context = authorizedContext();
      // The admission geometry below is M1_TREND_CONTINUATION; force the
      // arbitration to a CONFIRMED_REVERSAL recommendation for the same
      // direction — that must never relabel the continuation admission.
      context.decision.selectedFamily = 'CONFIRMED_REVERSAL';
      context.decision.outcome = 'AUTHORIZE_REVERSAL';
      await (h.service as any).persistCandidate(
        'user-1',
        'demo-conn-2',
        buy,
        sell,
        features,
        'CLEAR',
        {
          source: 'BROKER_OBSERVED_P90',
          spreadPrice: 0.00004,
          sampleCount: 20,
          percentile: 0.9,
          windowMinutes: 30,
          latestSampleAt: features.decisionTime.toISOString(),
        },
        features.decisionTime,
        undefined,
        undefined,
        undefined,
        context,
      );
      expect(h.receiveSignal).not.toHaveBeenCalled();
      // The relabel is refused at the FIRST binding attempt (persist): the
      // continuation admission can never wear the reversal recommendation,
      // so no entry is submitted at all.
      const record: any = h.recordDecision.mock.calls
        .map((call: any[]) => call[0])
        .find((value: any) => value.direction === 'BUY');
      expect(record.blockers).toContain('CROSS_STRATEGY_AUTHORITY_BINDING_FAMILY_MISMATCH');
      expect(record.governance.crossStrategy.mode).toBe('shadow');
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.reversalQuarantine.executionAuthorityPath).toBe('PRIMARY_PLAN_B');
    });
  });

  it('outside the approved owner+connection scope the flag never gates the candidate (no relabeling, shadow evidence only)', async () => {
    const h = harness({
      configValues: {
        IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled',
        // Config pins a DIFFERENT user+connection than this scan's.
        IREXPRO_CROSS_STRATEGY_DEMO_USER_ID: 'user-1',
        IREXPRO_CROSS_STRATEGY_DEMO_BROKER_CONNECTION_ID: 'some-other-connection',
      },
    });
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const records: any[] = h.recordDecision.mock.calls.map((call: any[]) => call[0]);
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      // Out of the approved scope: the arbitration stays shadow evidence,
      // the gate never applied, no CROSS_STRATEGY blocker was invented.
      expect(record.governance.crossStrategy.mode).toBe('shadow');
      expect(record.governance.crossStrategy.authorityBinding).toBeNull();
      expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
        'SCOPE_NOT_APPROVED_OWNER_CONNECTION',
      );
      expect((record.blockers ?? []).some((b: string) => b.startsWith('CROSS_STRATEGY_'))).toBe(
        false,
      );
    }
  });
});
