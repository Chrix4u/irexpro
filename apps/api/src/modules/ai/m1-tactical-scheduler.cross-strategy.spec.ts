/**
 * Cross-strategy scheduler integration spec (directive 2026-12-02):
 *   1. processInstrument builds ONE immutable cross-strategy snapshot per
 *      instrument minute and shares it with BOTH direction candidates.
 *   2. The arbitration decision, six-assessment summary and quarantine
 *      record are persisted in the decision governance.
 *   3. IREXPRO_CROSS_STRATEGY_ARBITRATION=enabled makes the arbitration the
 *      single final entry authority: without a matching authorized decision
 *      no new entry is submitted (fail closed).
 *   4. Execution boundary: the evaluators and the arbiter are pure modules
 *      with zero execution-pipeline imports.
 */
import { ExecutionMode } from '../execution/interfaces/execution-authority';
import * as fs from 'fs';
import * as path from 'path';
import { M1_TACTICAL_ROLLOUT_POLICY_V8 } from './m1-tactical-scheduler.service';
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
    // The quarantine record is present on every decision (top level).
    expect(buy.governance.reversalQuarantine.researchEvidencePreserved).toBe(true);
    expect(sell.governance.reversalQuarantine.researchEvidencePreserved).toBe(true);
  });

  it('enabled arbitration becomes the single final entry authority (fail closed without a match)', async () => {
    const h = phase2Harness({
      rollout: M1_TACTICAL_ROLLOUT_POLICY_V8,
      session: {
        id: 'session-demo-1',
        executionMode: ExecutionMode.FULL_AUTO,
        brokerConnectionId: 'demo-conn-2',
      },
      evidenceByRoute: { M1_TREND_CONTINUATION: [] },
      enableCrossStrategyArbitration: true,
    });

    // driveFeatures calls persistCandidate WITHOUT a cross-strategy context,
    // so with the flag enabled the arbitration gate must fail closed: a
    // continuation setup that would otherwise execute is not submitted.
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

  it('labels the persisted record shadow unless the bound authority exists (finding 4)', async () => {
    const h = harness();
    await h.service.runOnce(new Date('2026-10-15T10:30:00.000Z'));
    const record: any = h.recordDecision.mock.calls
      .map((call: any[]) => call[0])
      .find((value: any) => value.instrument === 'EURUSD' && value.direction === 'BUY');
    expect(record?.governance.crossStrategy).not.toBeNull();
    // Flag OFF (default): shadow mode, no binding, explicit refusal reason.
    expect(record.governance.crossStrategy.mode).toBe('shadow');
    expect(record.governance.crossStrategy.authorityBinding).toBeNull();
    expect(record.governance.crossStrategy.authorityBindingRefusalReason).toBe(
      'ARBITRATION_DISABLED_SHADOW_ONLY',
    );
    // The verified scope is recorded with the decision for audit.
    expect(record.governance.crossStrategy.scope).toMatchObject({
      accountType: 'DEMO',
      ownerVerified: true,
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

  it('a LIVE connection scope never receives arbitration authorization (finding 4 negative test)', async () => {
    const h = harness({
      configValues: { IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled' },
      connectionScope: {
        accountType: 'LIVE',
        ownerVerified: true,
        connectionStatus: 'CONNECTED',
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

  it('an unverified connection scope never receives arbitration authorization (finding 4 negative test)', async () => {
    const h = harness({
      configValues: { IREXPRO_CROSS_STRATEGY_ARBITRATION: 'enabled' },
      connectionScope: {
        accountType: 'UNKNOWN',
        ownerVerified: false,
        connectionStatus: null,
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
});
