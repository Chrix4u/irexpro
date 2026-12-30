/**
 * IREX-APG-001 — candle-freshness recovery regression (architect review of
 * PR #1105, P0 finding 4).
 *
 * THE DEFECT THIS FILE FREEZES: isFreshM1Evidence previously required TWO
 * completed bars inside a 90-second close-age window (plus positive quote
 * samples). In the latter half of every minute the previous contiguous bar
 * is 90–120s old, so the gate failed systematically: production evidence
 * showed 3,150 of 6,018 observations rejected with VETO_DATA_UNAVAILABLE —
 * a ~52% observation blackout that tracked the second hand, not the market.
 *
 * THE CORRECTION (pinned here):
 *  - freshness applies to the LATEST closed bar alone (≤ 90s close age —
 *    unchanged constant, now single-bar);
 *  - the predecessor is validated for contiguity and validity, not age;
 *  - the independent broker-mark freshness gate (≤ 10s) is untouched;
 *  - the loader serves broker-native FINALIZED bars only, so provisional
 *    quote-sampled rows cannot enter the decision path;
 *  - no LIVE execution behavior changes: SHADOW stays evidence-only and
 *    LIVE remains structurally refused (decision-level assertions below;
 *    the DEMO_ACTIVE/LIVE refusal is pinned in apg-execution-safety.spec.ts).
 */
import type { DataSource } from 'typeorm';
import { ApgM1Candle } from './apg-contracts';
import {
  buildApgFeatureVector,
  isFreshM1Evidence,
  latestClosedM1IsFresh,
  m1EvidenceIsFresh,
  m1PredecessorIsValid,
} from './feature-engine';
import { decideExit } from './decision-ensemble';
import { ApgIntegrationService } from './apg-integration.service';
import { facts, makeM1Series, mark, telemetry } from './apg-test-helpers';
import { ApgPositionLifecycle } from './position-lifecycle';

const T0 = new Date('2026-12-29T12:30:00.000Z');
const M1 = 60_000;

/**
 * Series whose newest buckets are [T0, T0-1min, T0-2min, ...] (newest-first).
 * At observedAt = T0 + s (0 ≤ s < 60) the latest COMPLETED bar is the bucket
 * T0-1min (it closes exactly at T0), so its close age is `s` seconds and the
 * predecessor closes at T0-1min.
 */
const SERIES = () =>
  makeM1Series({
    from: new Date(T0.getTime() - 30 * M1),
    bars: 31,
    start: 1.1,
    drift: 0.00002,
    noise: 0.00005,
  });

describe('APG candle-freshness recovery — latest-bar freshness + predecessor continuity', () => {
  it('the full-minute sweep: fresh at EVERY second :00–:59 with a contiguous finalized series', () => {
    const candles = SERIES();
    for (let second = 0; second < 60; second += 1) {
      const observedAt = new Date(T0.getTime() + second * 1_000);
      expect(m1EvidenceIsFresh(candles, observedAt)).toBe(true);
    }
  });

  it('documents the OLD defect: the two-fresh-bars rule failed for :31–:59 (the 3,150/6,018 blackout)', () => {
    // Reproduce the retired rule explicitly so the fix can never be quietly
    // reverted to it: TWO completed bars within 90s of close, both with
    // positive quote samples.
    const oldRule = (candles: ApgM1Candle[], observedAt: Date) => {
      const completed = candles.filter(
        (c) =>
          c.bucketTime.getTime() + M1 <= observedAt.getTime() &&
          c.sampleCount > 0 &&
          c.source === 'ctrader-broker-native',
      );
      return (
        completed.filter((c) => {
          const age = observedAt.getTime() - (c.bucketTime.getTime() + M1);
          return age >= 0 && age <= 90_000 && (c.positiveQuoteSampleCount ?? 0) > 0;
        }).length >= 2
      );
    };
    const candles = SERIES();
    // At :30 the predecessor's close is exactly 90s old (still passes); at :31
    // it is 91s — the systematic veto begins and lasts the rest of the minute.
    expect(oldRule(candles, new Date(T0.getTime() + 30_000))).toBe(true);
    expect(oldRule(candles, new Date(T0.getTime() + 31_000))).toBe(false);
    expect(oldRule(candles, new Date(T0.getTime() + 59_000))).toBe(false);
    // 29 of 60 seconds were blacked out by construction (plus jitter on the
    // boundary), matching the 52.3% production rejection rate; the corrected
    // rule recovers every one of them (previous test).
  });

  it('minute-boundary semantics: fresh at :29, :30 and :59 (the architect-pinned seconds)', () => {
    const candles = SERIES();
    for (const second of [29, 30, 59]) {
      expect(m1EvidenceIsFresh(candles, new Date(T0.getTime() + second * 1_000))).toBe(true);
    }
  });

  it('stale latest bar fails closed: the 90s cap on the LATEST closed bar is unchanged', () => {
    const candles = SERIES();
    const latestCompleted = candles[1]!; // bucket T0-1min, closes exactly at T0
    expect(latestClosedM1IsFresh(latestCompleted, new Date(T0.getTime() + 89_999))).toBe(true);
    expect(latestClosedM1IsFresh(latestCompleted, new Date(T0.getTime() + 90_001))).toBe(false);
    // A feed that stopped 10 minutes ago is still vetoed end-to-end.
    expect(m1EvidenceIsFresh(candles, new Date(T0.getTime() + 10 * M1))).toBe(false);
  });

  it('a missing predecessor (one-bucket gap inside the completed series) fails closed', () => {
    const candles = SERIES();
    const observedAt = new Date(T0.getTime() + 30_000);
    // Drop candles[2] (bucket T0-2min): the completed latest is still
    // candles[1], but its contiguous predecessor is gone.
    const gapped = [candles[0]!, candles[1]!, ...candles.slice(3)];
    expect(m1PredecessorIsValid(candles[1]!, candles[2]!, observedAt)).toBe(true);
    expect(m1PredecessorIsValid(gapped[1]!, gapped[2]!, observedAt)).toBe(false);
    expect(m1EvidenceIsFresh(gapped, observedAt)).toBe(false);
  });

  it('an invalid predecessor (zero samples or non-native source) fails closed', () => {
    const candles = SERIES();
    const observedAt = new Date(T0.getTime() + 30_000);
    expect(m1PredecessorIsValid(candles[1]!, { ...candles[2]!, sampleCount: 0 }, observedAt)).toBe(
      false,
    );
    expect(
      m1PredecessorIsValid(
        candles[1]!,
        { ...candles[2]!, source: 'metaapi-rpc-sampled' },
        observedAt,
      ),
    ).toBe(false);
    // An invalid LATEST completed bar also fails the composite gate: the
    // filter drops it, and the fallback bar (one minute older) is beyond the
    // 90s freshness cap at :31.
    const invalidLatest = [candles[0]!, { ...candles[1]!, sampleCount: 0 }, ...candles.slice(2)];
    expect(m1EvidenceIsFresh(invalidLatest, new Date(T0.getTime() + 31_000))).toBe(false);
  });

  it('single-bar freshness no longer depends on quote-sample counts (finalized native bars qualify)', () => {
    // A broker-native FINALIZED bar from the minute-aligned pass on a
    // connection without the 1s quote sampler carries zero positive quote
    // samples — it is still valid, fresh decision evidence.
    const candles = SERIES().map((c) => ({ ...c, positiveQuoteSampleCount: 0 }));
    const observedAt = new Date(T0.getTime() + 45_000); // latter half of the minute
    expect(m1EvidenceIsFresh(candles, observedAt)).toBe(true);
    expect(isFreshM1Evidence(candles[1]!, observedAt)).toBe(true);
  });

  it('feature vector + ensemble: the systematic VETO_DATA_UNAVAILABLE is gone; genuine staleness still vetoes', () => {
    const f = facts();
    const observedAt = new Date(T0.getTime() + 45_000); // previously blacked-out half
    const candles = SERIES();
    const life = new ApgPositionLifecycle(f);
    const markNow = mark({ netPnl: 1.4, observedAt, markObservedAt: observedAt }, observedAt);
    const snapshot = life.tick(markNow, f.initialRiskPnl, observedAt);
    const features = buildApgFeatureVector({
      facts: f,
      mark: markNow,
      lifecycle: snapshot,
      telemetry: telemetry({
        maxFavorablePnl: 1.6,
        maxAdversePnl: -0.2,
        profitGiveback: 0.2,
        observationCount: 20,
        peakObservedAt: snapshot.peakObservedAt,
        lastObservedAt: observedAt,
      }),
      m1Candles: candles,
      observedAt,
    });
    expect(features.availability.m1Fresh).toBe(true);
    const decision = decideExit({
      facts: f,
      features,
      detector: { situationClass: 'NORMAL_VOLATILITY', uncertainty: 0.2 } as never,
      thesis: { invalid: false } as never,
      givebackFloor: { floorR: null } as never,
      recovery: [],
      expectedExitValue: { marginOverHoldR: null } as never,
      mode: 'SHADOW',
      observedAt,
      tickIndex: 1,
      previousDecision: null,
      decisionId: 'freshness-recovery-1',
    });
    expect(decision.reasonCodes).not.toContain('VETO_DATA_UNAVAILABLE');
    expect(decision.executionStatus).toBe('NOT_DISPATCHED_SHADOW');

    // Same feed read 10 minutes later (stale latest close) still vetoes.
    const staleObservedAt = new Date(T0.getTime() + 10 * M1);
    const staleMark = mark(
      { netPnl: 1.4, observedAt: staleObservedAt, markObservedAt: staleObservedAt },
      staleObservedAt,
    );
    const staleFeatures = buildApgFeatureVector({
      facts: f,
      mark: staleMark,
      lifecycle: life.tick(staleMark, f.initialRiskPnl, staleObservedAt),
      telemetry: telemetry({
        maxFavorablePnl: 1.6,
        maxAdversePnl: -0.2,
        profitGiveback: 0.2,
        observationCount: 20,
        peakObservedAt: snapshot.peakObservedAt,
        lastObservedAt: staleObservedAt,
      }),
      m1Candles: candles,
      observedAt: staleObservedAt,
    });
    expect(staleFeatures.availability.m1Fresh).toBe(false);
  });

  it('LIVE execution authority is unchanged by the correction', () => {
    const f = { ...facts(), accountType: 'LIVE' as const };
    const observedAt = new Date(T0.getTime() + 45_000);
    const candles = SERIES();
    const life = new ApgPositionLifecycle(f);
    const markNow = mark({ netPnl: 1.4, observedAt, markObservedAt: observedAt }, observedAt);
    const snapshot = life.tick(markNow, f.initialRiskPnl, observedAt);
    const features = buildApgFeatureVector({
      facts: f,
      mark: markNow,
      lifecycle: snapshot,
      telemetry: telemetry({
        maxFavorablePnl: 1.6,
        maxAdversePnl: -0.2,
        profitGiveback: 0.2,
        observationCount: 20,
        peakObservedAt: snapshot.peakObservedAt,
        lastObservedAt: observedAt,
      }),
      m1Candles: candles,
      observedAt,
    });
    // Fresh evidence on a LIVE account in SHADOW mode: decision computed,
    // never dispatched. (DEMO_ACTIVE on LIVE is refused by the execution
    // safety adapter — apg-execution-safety.spec.ts.)
    expect(features.availability.m1Fresh).toBe(true);
    const decision = decideExit({
      facts: f,
      features,
      detector: { situationClass: 'MOMENTUM_EXHAUSTION', uncertainty: 0.2 } as never,
      thesis: { invalid: false } as never,
      givebackFloor: { floorR: 0.5 } as never,
      recovery: [],
      expectedExitValue: { marginOverHoldR: 0.5 } as never,
      mode: 'SHADOW',
      observedAt,
      tickIndex: 1,
      previousDecision: null,
      decisionId: 'live-authority-shadow',
    });
    expect(decision.executionStatus).toBe('NOT_DISPATCHED_SHADOW');
  });
});

describe('APG candle loader — finalized broker-native bars only', () => {
  it('the M1 load query requires durable historical finalization (provisional rows excluded)', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const guardian = { tick: jest.fn(async () => ({})), operatingMode: 'SHADOW' } as never;
    const service = new ApgIntegrationService(
      { query } as unknown as DataSource,
      guardian,
      undefined,
    );
    await service.observePosition({
      tradeId: 't1',
      userId: 'u1',
      brokerConnectionId: 'c1',
      accountType: 'LIVE',
      accountCurrency: 'USD',
      brokerId: 'pepperstone-ctrader',
      instrument: 'AUDUSD',
      direction: 'BUY',
      lotSize: 0.01,
      entryPrice: 0.65,
      originalStopLoss: 0.645,
      originalTakeProfit: 0.66,
      openedAt: new Date(T0.getTime() - 30 * M1),
      initialRiskPnl: 1.5,
      strategyRoute: 'TREND_CONTINUATION',
      isM1Strategy: true,
      positionId: 'p1',
      mark: {
        observedAt: T0,
        netPnl: 0.2,
        currentPrice: 0.652,
        stopLoss: 0.645,
        takeProfit: 0.66,
        markIsStale: false,
        markObservedAt: T0,
        commission: 0.05,
        swap: 0,
      },
      telemetry: {
        maxFavorablePnl: 0.3,
        maxAdversePnl: -0.1,
        profitGiveback: 0.1,
        observationCount: 5,
        peakObservedAt: T0,
        lastObservedAt: T0,
      },
      observedAt: T0,
    });
    const candleQuery = query.mock.calls
      .map(([sql]) => String(sql))
      .find((sql) => sql.includes('FROM market_data.provider_quote_candles'));
    expect(candleQuery).toBeDefined();
    expect(candleQuery).toContain("source = 'ctrader-broker-native'");
    expect(candleQuery).toContain('historical_finalized_at IS NOT NULL');
  });
});
