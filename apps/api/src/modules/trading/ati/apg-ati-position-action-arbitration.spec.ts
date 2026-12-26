/**
 * IREX-ATI-001 — cross-subsystem position-action arbitration verification.
 *
 * PROVES (the review question "can APG and ATI issue conflicting or duplicate
 * position-management actions?"): they cannot, because
 *
 *   1. SINGLE FUNNEL — both subsystems' ONLY execution paths are delegates
 *      over the SAME downstream services (ExecutionService.closeTrade —
 *      CAS-guarded on trade status, refusing anything not OPEN — and the
 *      shared broker protective-order modification path). Neither APG nor
 *      ATI touches a broker adapter directly (execution-safety.ts;
 *      AtiExecutionDelegate in ati-orchestrator.service.ts). In the composed
 *      application NEITHER delegate is wired (fail-closed construction —
 *      asserted in execution-module-observers.spec.ts); the DEMO_ACTIVE
 *      delegate used here is the only configuration in which either
 *      subsystem can dispatch anything at all.
 *
 *   2. DUPLICATE-CLOSE PREVENTION — the shared CAS boundary (trade status
 *      OPEN→closed in one atomic step) admits exactly ONE close per trade no
 *      matter how many subsystems (or replays) attempt it. Losers receive a
 *      contained refusal, never a second broker close.
 *
 *   3. CONFLICTING TIGHTEN RESOLUTION — every stop modification is validated
 *      against the CURRENT broker stop at dispatch time and may only move
 *      the stop toward the price (never-widen, enforced independently by
 *      ApgExecutionSafetyAdapter, by the AtiOrchestrator's inline check, and
 *      by the broker-side protective-order discipline). Interleaved tighten
 *      proposals from both subsystems therefore converge monotonically; a
 *      proposal that would undo the other subsystem's tighter stop is
 *      refused by every layer.
 *
 *   4. CLOSE WINS — after a position is closed, further management from
 *      EITHER subsystem fails closed (unprovable state / position closed),
 *      with no broker mutation and no unhandled rejection.
 *
 * The "shared CAS broker world" below models the deployed downstream
 * guarantees (atomic close idempotence on trade status; monotonic
 * broker-side stop validation) and is wired simultaneously into the REAL
 * ApgExecutionSafetyAdapter and the REAL AtiOrchestratorService.
 */
import 'reflect-metadata';
import { AtiOrchestratorService, AtiExecutionDelegate } from './ati-orchestrator.service';
import { AtiRuntimeSettings } from './ati-contracts';
import { ApgExecutionSafetyAdapter, ApgExecutionDelegate } from '../apg/execution-safety';
import { ApgDecision, ApgPositionFacts } from '../apg/apg-contracts';
import { facts as apgFacts } from '../apg/apg-test-helpers';
import type { ApgObserveInput } from '../apg/apg-integration.service';

const MIN = 60_000;
const POSITION_ID = 'arb-pos-1';
const TRADE_ID = '00000000-0000-4000-8000-0000000000aa';
const USER_ID = '00000000-0000-4000-8000-0000000000bb';
const CONNECTION_ID = '00000000-0000-4000-8000-0000000000cc';
const MARKET_PRICE = 1.106; // the broker world's live price for stop validation

// ── The shared CAS broker world (one position, both subsystems attached) ──────

interface BrokerWorld {
  closeTrade(
    tradeId: string,
    userId: string,
    reason: string,
    metadata?: Record<string, unknown>,
  ): Promise<unknown>;
  modifyProtectiveStop(input: {
    externalOrderId: string;
    newStopLoss: number;
    direction: 'BUY' | 'SELL';
  }): Promise<{ confirmed: boolean; stopLoss: number | null }>;
  getCurrentStop(externalOrderId: string): Promise<number | null>;
  getCurrentLots(externalOrderId: string): Promise<number | null>;
  state: {
    closed: boolean;
    stop: number;
    closes: Array<{ tradeId: string; reason: string; metadata?: Record<string, unknown> }>;
    modifies: number[];
    tightenRefusals: string[];
  };
}

function makeBrokerWorld(initialStop = 1.097): BrokerWorld {
  const state: BrokerWorld['state'] = {
    closed: false,
    stop: initialStop,
    closes: [],
    modifies: [],
    tightenRefusals: [],
  };
  return {
    state,
    /** Atomic close idempotence (models ExecutionService's OPEN-status CAS:
     * one winner; every later attempt gets a status refusal — see
     * execution.service.ts closeTrade's `status !== OPEN` guard). */
    closeTrade: async (tradeId, _userId, reason, metadata) => {
      if (state.closed) {
        throw new Error('TRADE_NOT_OPEN (already closed)');
      }
      state.closed = true; // synchronous check-and-set ⇒ atomic under concurrency
      state.closes.push({ tradeId, reason, metadata });
      return { ok: true };
    },
    /** Broker-side protective-order discipline: monotonic tighten only. */
    modifyProtectiveStop: async ({ externalOrderId, newStopLoss, direction }) => {
      void externalOrderId;
      if (state.closed) throw new Error('POSITION_CLOSED');
      const tighter =
        direction === 'BUY'
          ? newStopLoss > state.stop && newStopLoss < MARKET_PRICE
          : newStopLoss < state.stop && newStopLoss > MARKET_PRICE;
      if (!tighter) {
        state.tightenRefusals.push(`WIDEN_OR_INVALID:${newStopLoss}`);
        throw new Error('STOP_WOULD_WIDEN_OR_INVALID');
      }
      state.stop = newStopLoss;
      state.modifies.push(newStopLoss);
      return { confirmed: true, stopLoss: newStopLoss };
    },
    getCurrentStop: async () => (state.closed ? null : state.stop),
    getCurrentLots: async () => (state.closed ? null : 0.05),
  };
}

/** APG's delegate over the shared world (execution-safety.ts signatures). */
function apgDelegateOver(world: BrokerWorld): ApgExecutionDelegate {
  return {
    closeTrade: (tradeId, userId, reason, metadata) =>
      world.closeTrade(tradeId, userId, reason, metadata),
    modifyProtectiveStop: ({ externalOrderId, newStopLoss, direction }) =>
      world.modifyProtectiveStop({ externalOrderId, newStopLoss, direction }),
    getCurrentStop: ({ externalOrderId }) => world.getCurrentStop(externalOrderId),
    getCurrentLots: ({ externalOrderId }) => world.getCurrentLots(externalOrderId),
  };
}

/** ATI's delegate over the shared world (AtiExecutionDelegate signatures). */
function atiDelegateOver(world: BrokerWorld): AtiExecutionDelegate {
  return {
    closeTrade: (tradeId, userId, reason) => world.closeTrade(tradeId, userId, reason),
    modifyProtectiveStop: (positionId, stopPrice) =>
      world.modifyProtectiveStop({
        externalOrderId: positionId,
        newStopLoss: stopPrice,
        direction: 'BUY',
      }),
    getCurrentStop: (positionId) => world.getCurrentStop(positionId),
  };
}

// ── Fixtures ───────────────────────────────────────────────────────────────────

function arbitrationFacts(overrides: Partial<ApgPositionFacts> = {}): ApgPositionFacts {
  return apgFacts({
    positionId: POSITION_ID,
    tradeId: TRADE_ID,
    userId: USER_ID,
    brokerConnectionId: CONNECTION_ID,
    accountKey: `${USER_ID}:${CONNECTION_ID}:USD`,
    entryPrice: 1.1,
    originalStopLoss: 1.097, // 30 pips risk
    originalTakeProfit: 1.109,
    ...overrides,
  });
}

function apgDecision(overrides: Partial<ApgDecision> = {}): ApgDecision {
  return {
    decisionId: 'apg-arb-dec-1',
    positionId: POSITION_ID,
    tradeId: TRADE_ID,
    tickObservedAt: new Date('2026-12-26T09:00:00Z').toISOString(),
    featureSchemaVersion: 'apg-features-v1',
    mode: 'DEMO_ACTIVE',
    situationClass: 'MOMENTUM_EXHAUSTION',
    detectorConfidence: 0.8,
    recoveryProbabilities: [],
    expectedExitValue: null,
    givebackFloorR: 0.5,
    selectedAction: 'CLOSE_FULL',
    reasonCodes: ['ACTION_CLOSE_MOMENTUM_EXHAUSTION'],
    executionStatus: 'NOT_DISPATCHED_SHADOW',
    hysteresisState: { consecutiveSignalTicks: 2, requiredSignalTicks: 2 },
    ...overrides,
  };
}

function atiSettings(overrides: Partial<AtiRuntimeSettings> = {}): AtiRuntimeSettings {
  return {
    orchestrator: 'DEMO_ACTIVE',
    orchestratorLive: 'DISABLED',
    mhpe: 'DISABLED', // deterministic PARAMETRIC path; ISS defaults to ATH
    counterEngine: 'SHADOW',
    counterEngineLive: 'DISABLED',
    families: {
      mph: {
        minNetHarvestR: 0.05,
        targetCostMultiple: 1.6,
        maxTargetR: 0.35,
        earlyCutAdverseR: 0.55,
        earlyWindowMin: 5,
        trailActivationR: 0.08,
        trailAtrFraction: 0.9,
      },
      ath: {
        baseTrailK: 1.5,
        confirmationBars: 3,
        momentumTrailK: 2.5,
        continuationWidenThreshold: 0.55,
        pullbackAtrFraction: 1.0,
        peakRetentionFloor: 0.6,
        partialHarvestFraction: 0.5,
        partialHarvestReversalThreshold: 0.45,
      },
      pst: {
        htfWindowBars: 8,
        htfTrendThreshold: 0.5,
        reversalExitThreshold: 0.6,
        protectionActivationR: 0.3,
        alignedTrailK: 3.0,
      },
    },
    counterGuards: {
      reversalCooldownMin: 20,
      maxReversalsPerDay: 4,
      maxReentriesPerDay: 3,
      minSequenceEvR: 0.05,
      minCounterEdgeAtr: 0.25,
    },
    mhpeArtifactDir: null,
    ...overrides,
  };
}

/**
 * Raw SQL rows in the deployed query's NEWEST-FIRST contract. `rising` is a
 * 40-bar BUY uptrend (1.1000 → ~1.1048): the ATH 1.5×ATR15 trail forms at
 * ~1.1046 — above the original 1.097 stop and below the 1.106 live price —
 * the deterministic TIGHTEN_STOP fixture. `breakdown` peaks at ~1.1058 and
 * then prints four closes well below the trail — the deterministic
 * 3-bar-confirmed CLOSE_FULL fixture.
 */
function trendRows(
  kind: 'rising' | 'breakdown',
  from = new Date('2026-12-26T08:00:00Z'),
): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  const push = (i: number, open: number, high: number, low: number, close: number) =>
    rows.push({
      bucket_time: new Date(from.getTime() + i * MIN),
      open,
      high,
      low,
      close,
      spread_close: 0.00008,
      sample_count: 12,
      positive_quote_sample_count: 12,
      last_quote_sample_at: new Date(from.getTime() + i * MIN + 30_000),
      source: 'ctrader-broker-native',
    });
  if (kind === 'rising') {
    let price = 1.1;
    for (let i = 0; i < 40; i++) {
      push(i, price, price + 0.00015, price - 0.00003, price + 0.00012);
      price += 0.00012;
    }
  } else {
    let price = 1.1;
    for (let i = 0; i < 20; i++) {
      push(i, price, price + 0.00042, price - 0.00012, price + 0.0003);
      price += 0.0003;
    }
    let close = 1.1057;
    for (let j = 0; j < 4; j++) {
      const nextClose = close - 0.001;
      push(20 + j, close, close + 0.0001, nextClose - 0.0001, nextClose);
      close = nextClose;
    }
  }
  return rows.reverse(); // newest first (the deployed ORDER BY bucket_time DESC)
}

/** Sequencing DataSource: each loadM1Candles call takes the next row set
 * (the last set repeats) — one row set per observed bucket, exactly like
 * the deployed loop re-querying as new M1 buckets close. */
function atiDataSource(rowSets: Array<Array<Record<string, unknown>>>) {
  let call = 0;
  return {
    query: async () => {
      const rows = rowSets[Math.min(call, rowSets.length - 1)] ?? [];
      call += 1;
      return rows;
    },
  } as never;
}

function atiInput(overrides: Partial<ApgObserveInput> = {}): ApgObserveInput {
  return {
    tradeId: TRADE_ID,
    userId: USER_ID,
    brokerConnectionId: CONNECTION_ID,
    accountType: 'DEMO',
    accountCurrency: 'USD',
    brokerId: 'pepperstone-ctrader',
    instrument: 'EURUSD',
    direction: 'BUY',
    lotSize: 0.05,
    entryPrice: 1.1,
    originalStopLoss: 1.097,
    originalTakeProfit: 1.109,
    openedAt: new Date('2026-12-26T08:00:00Z'),
    initialRiskPnl: 15,
    strategyRoute: 'TREND_CONTINUATION',
    isM1Strategy: true,
    positionId: POSITION_ID,
    mark: {
      observedAt: new Date('2026-12-26T08:41:00Z'),
      netPnl: 10,
      currentPrice: MARKET_PRICE,
      stopLoss: 1.097,
      takeProfit: 1.109,
      markIsStale: false,
      markObservedAt: new Date('2026-12-26T08:41:00Z'),
      commission: 0.03,
      swap: 0,
    },
    telemetry: {
      maxFavorablePnl: 10,
      maxAdversePnl: -1,
      profitGiveback: 0.5,
      observationCount: 10,
      peakObservedAt: new Date('2026-12-26T08:40:00Z'),
      lastObservedAt: new Date('2026-12-26T08:41:00Z'),
    },
    observedAt: new Date('2026-12-26T08:41:00Z'),
    ...overrides,
  };
}

/** A real AtiOrchestratorService in DEMO_ACTIVE over the shared world. */
function makeAti(
  world: BrokerWorld,
  rowSets: Array<Array<Record<string, unknown>>>,
): AtiOrchestratorService {
  return new AtiOrchestratorService(
    atiDataSource(rowSets),
    atiDelegateOver(world),
    null,
    atiSettings(),
  );
}

// ── The arbitration matrix ─────────────────────────────────────────────────────

describe('IREX-ATI-001 — APG × ATI position-action arbitration (single CAS funnel)', () => {
  it('fixture sanity: ATI in DEMO_ACTIVE alone dispatches exactly one close (breakdown fixture)', async () => {
    const world = makeBrokerWorld();
    const ati = makeAti(world, [trendRows('breakdown')]);
    await ati.observePosition(atiInput());
    expect(world.state.closes).toHaveLength(1);
    expect(world.state.closes[0].tradeId).toBe(TRADE_ID);
    expect(world.state.closes[0].reason).toMatch(/^ATI_/);
  });

  it('duplicate close (sequential): APG closes, ATI recommends the same close — exactly ONE broker close', async () => {
    const world = makeBrokerWorld();
    const ati = makeAti(world, [trendRows('breakdown')]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    const apgOutcome = await apg.execute(apgDecision(), arbitrationFacts(), null);
    expect(apgOutcome.status).toBe('DISPATCHED');
    await ati.observePosition(atiInput()); // ATI's CLOSE_FULL arrives second

    expect(world.state.closes).toHaveLength(1); // the CAS boundary admitted ONE
    expect(world.state.closes[0].reason).toBe('APG_PROTECTIVE_CLOSE');
    expect(world.state.modifies).toHaveLength(0);
  });

  it('duplicate close (concurrent): both subsystems race — still exactly ONE close', async () => {
    const world = makeBrokerWorld();
    const ati = makeAti(world, [trendRows('breakdown')]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    await Promise.all([
      apg.execute(apgDecision({ decisionId: 'apg-race-a' }), arbitrationFacts(), null),
      ati.observePosition(atiInput()),
    ]);

    expect(world.state.closes).toHaveLength(1);
    expect(world.state.closed).toBe(true);
  });

  it('replay idempotency: a replayed APG decisionId and a same-bucket ATI re-tick add NOTHING', async () => {
    const world = makeBrokerWorld();
    const ati = makeAti(world, [trendRows('breakdown')]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    const first = await apg.execute(
      apgDecision({ decisionId: 'apg-replay-1' }),
      arbitrationFacts(),
      null,
    );
    expect(first.status).toBe('DISPATCHED');
    const replay = await apg.execute(
      apgDecision({ decisionId: 'apg-replay-1' }),
      arbitrationFacts(),
      null,
    );
    expect(replay.status).toBe('REFUSED');
    if (replay.status === 'REFUSED') expect(replay.code).toBe('REFUSED_IDEMPOTENT_DUPLICATE');

    await ati.observePosition(atiInput()); // first bucket ⇒ one decision (close absorbed by CAS)
    expect(ati.stats.decisions).toBe(1);
    await ati.observePosition(atiInput()); // identical input ⇒ same closed bucket ⇒ idempotent skip
    expect(ati.stats.decisions).toBe(1);
    expect(ati.stats.idempotentSkips).toBe(1);

    expect(world.state.closes).toHaveLength(1); // one close in total, from APG
  });

  it('conflicting TIGHTEN proposals converge monotonically; neither subsystem can widen the other’s stop', async () => {
    const world = makeBrokerWorld(1.097);
    // 41 rising bars for tick 2 (one NEW closed bucket ⇒ a fresh decision).
    const ati = makeAti(world, [
      trendRows('rising'),
      trendRows('rising', new Date('2026-12-26T08:01:00Z')),
    ]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    // 1) ATI trails first: its 40-bar trail (≈1.1046) is tighter than the
    //    original 1.097 stop and below the live price ⇒ dispatched.
    await ati.observePosition(atiInput());
    expect(world.state.modifies).toHaveLength(1);
    const atiTrail = world.state.modifies[0];
    expect(atiTrail).toBeGreaterThan(1.097);
    expect(atiTrail).toBeLessThan(MARKET_PRICE);

    // 2) APG proposes an even tighter stop (ATI trail + 4 pips) ⇒ confirmed.
    const tighter = Number((atiTrail + 0.0004).toFixed(5));
    const ok = await apg.execute(
      apgDecision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'apg-tighten-1' }),
      arbitrationFacts(),
      tighter,
    );
    expect(ok.status).toBe('CONFIRMED');
    expect(world.state.modifies).toEqual([atiTrail, tighter]);

    // 3) APG now proposes a WIDER stop (below the current broker stop) ⇒
    //    refused by the adapter's never-widen invariant, no broker call.
    const wider = Number((atiTrail - 0.0002).toFixed(5));
    const refused = await apg.execute(
      apgDecision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'apg-tighten-2' }),
      arbitrationFacts(),
      wider,
    );
    expect(refused.status).toBe('REFUSED');
    if (refused.status === 'REFUSED') expect(refused.code).toBe('REFUSED_STOP_WOULD_WIDEN');

    // 4) ATI re-decides on the NEXT bucket (41-bar series, one bar later):
    //    its recomputed trail is still below the broker's now-tighter stop ⇒
    //    the orchestrator's inline never-widen check holds it — no modify,
    //    no widening of APG's stop, no broker-side refusal.
    await ati.observePosition(atiInput({ observedAt: new Date('2026-12-26T08:42:00Z') }));
    expect(world.state.modifies).toEqual([atiTrail, tighter]);
    expect(world.state.stop).toBe(tighter);
    expect(world.state.tightenRefusals).toHaveLength(0);
  });

  it('close wins: after the position is closed, NEITHER subsystem can manage it further', async () => {
    const world = makeBrokerWorld();
    // Tick 1: rising rows (ATI would tighten); tick 2: breakdown rows on a
    // later bucket family (ATI would close) — both arrive AFTER APG's close.
    const ati = makeAti(world, [
      trendRows('rising'),
      trendRows('breakdown', new Date('2026-12-26T09:00:00Z')),
    ]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    // APG closes the position…
    const closed = await apg.execute(
      apgDecision({ decisionId: 'apg-close-1' }),
      arbitrationFacts(),
      null,
    );
    expect(closed.status).toBe('DISPATCHED');

    // …APG then attempts a tighten: its own close marked the position
    // terminal ⇒ REFUSED_TERMINAL, no broker call.
    const tighten = await apg.execute(
      apgDecision({ selectedAction: 'TIGHTEN_STOP', decisionId: 'apg-tighten-after-close' }),
      arbitrationFacts(),
      1.1005,
    );
    expect(tighten.status).toBe('REFUSED');
    if (tighten.status === 'REFUSED') expect(tighten.code).toBe('REFUSED_TERMINAL');

    // …ATI attempts a tighten on its first bucket: the broker refuses the
    // modification (position closed) ⇒ contained DISPATCH_ERROR, no throw.
    await expect(ati.observePosition(atiInput())).resolves.toBeUndefined();
    expect(world.state.modifies).toHaveLength(0);

    // …and ATI's later CLOSE recommendation is absorbed by the CAS boundary.
    await expect(
      ati.observePosition(atiInput({ observedAt: new Date('2026-12-26T09:30:00Z') })),
    ).resolves.toBeUndefined();

    expect(world.state.closes).toHaveLength(1);
    expect(world.state.modifies).toHaveLength(0);
  });

  it('LIVE positions are structurally refused by BOTH subsystems (zero broker calls)', async () => {
    const world = makeBrokerWorld();
    const ati = makeAti(world, [trendRows('breakdown')]);
    const apg = new ApgExecutionSafetyAdapter(apgDelegateOver(world));

    const apgOutcome = await apg.execute(
      apgDecision({ decisionId: 'apg-live-1' }),
      arbitrationFacts({ accountType: 'LIVE' }),
      null,
    );
    expect(apgOutcome.status).toBe('REFUSED');
    if (apgOutcome.status === 'REFUSED') expect(apgOutcome.code).toBe('REFUSED_ACCOUNT_TYPE');

    await ati.observePosition(atiInput({ accountType: 'LIVE' }));

    expect(world.state.closes).toHaveLength(0);
    expect(world.state.modifies).toHaveLength(0);
    expect(world.state.closed).toBe(false);
  });
});
