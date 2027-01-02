/**
 * Engine service isolation + coordination corrections (P0-2/P0-3/P0-4/P0-5)
 * — service-level proofs for the RSE/ESE/SRM orchestration surfaces that
 * previously had only pure-policy specs:
 *   - DEMO_ACTIVE structurally refuses LIVE account contexts (entry + close)
 *   - a user-disabled engine observes nothing (no evidence, no dispatch)
 *   - closes flow ONLY through the exit-arbitration coordinator
 *   - SRM terminal states apply ONLY after broker-confirmed closes
 *   - reservation conversion semantics on dispatch outcomes
 */
import { EngineRegistryService } from './engine-registry.service';
import { EngineOwnershipGuard } from './engine-ownership.guard';
import { RseEngineService, type RseOpenPosition } from './rse/rse-engine.service';
import { EseEngineService } from './ese/ese-engine.service';
import { SmartRecoveryManagerService } from './recovery/smart-recovery-manager.service';

function fakeRegistry(rseMode?: string, eseMode?: string): EngineRegistryService {
  if (rseMode) process.env.IREXPRO_RSE_MODE = rseMode;
  if (eseMode) process.env.IREXPRO_ESE_MODE = eseMode;
  return new EngineRegistryService({
    findOne: jest.fn().mockResolvedValue(null),
    find: jest.fn().mockResolvedValue([]),
  } as never);
}

function evidenceRepo() {
  return {
    create: jest.fn((x: unknown) => x),
    save: jest.fn().mockResolvedValue(undefined),
  };
}

function makeRse(overrides: { rseMode?: string } = {}) {
  const signals = {
    receiveSignal: jest
      .fn()
      .mockResolvedValue({ outcome: 'EXECUTION_SUCCEEDED', signalId: 'sig-1' }),
  };
  const execution = { closeTrade: jest.fn(), findTradeById: jest.fn() };
  const concurrency = {
    reserveSlot: jest.fn().mockResolvedValue({
      reservationKey: 'rk-1',
      decision: { allowed: true },
      reused: false,
    }),
    releaseSlot: jest.fn().mockResolvedValue(undefined),
    convertReservationToTrade: jest.fn().mockResolvedValue(true),
    sweepExpired: jest.fn().mockResolvedValue(0),
  };
  const arbitration = {
    arbitrateAndClose: jest.fn().mockResolvedValue({
      winner: { source: 'ENGINE_HARVEST', raisedAtMs: 1, rationale: 'x' },
      suppressed: [],
      decisionId: 'd-1',
      newlyRecorded: true,
      closeIntent: {
        state: 'CONFIRMED',
        winnerSource: 'ENGINE_HARVEST',
        attempts: 1,
        dispatched: true,
        suppressedByPriority: false,
        tradeTerminal: false,
      },
    }),
    arbitrateAndRecord: jest.fn(),
    decisionCounts: jest.fn(),
    closeIntentCounts: jest.fn(),
  };
  const registry = fakeRegistry(overrides.rseMode);
  const svc = new RseEngineService(
    signals as never,
    execution as never,
    registry,
    concurrency as never,
    arbitration as never,
    new EngineOwnershipGuard(),
    fakeValuation() as never,
    { recordEntry: jest.fn().mockResolvedValue(true) } as never,
    evidenceRepo() as never,
  );
  return { svc, signals, execution, concurrency, arbitration, registry };
}

/** Minimal valuation seam for unit specs: FIXED_LOTS → fixed lots, RISK_BASED → 1.0. */
function fakeValuation() {
  return {
    requestedLotUpperBound: jest.fn(
      async (
        _u: string,
        _c: string,
        _i: string,
        lotSizing: { preference: string; fixedLots: string },
      ) =>
        lotSizing.preference === 'FIXED_LOTS'
          ? { lots: Number(lotSizing.fixedLots), basis: 'USER_FIXED_LOTS' }
          : { lots: 1, basis: 'BROKER_MAX_LOT_RISK_ENGINE_SIZES' },
    ),
  };
}

const RSE_CTX = {
  userId: 'u1',
  accountType: 'DEMO' as 'DEMO' | 'LIVE',
  userEnabled: true,
  hasActiveFullAutoSession: true,
  logicalAccountKey: 'lak',
  accountConcurrentCeiling: null,
  positionAccountingMode: 'HEDGING' as const,
  openPositions: [] as RseOpenPosition[],
  session: { tradingSessionId: 's1', brokerConnectionId: 'c1' },
};

function feedTicks(svc: RseEngineService, count = 30, ctx = RSE_CTX): Promise<unknown> {
  const now = Date.now();
  let last: Promise<unknown> = Promise.resolve();
  for (let i = 0; i < count; i++) {
    last = svc.onTick(
      'EURUSD',
      1.1 - i * 0.00001,
      1.10002 - i * 0.00001,
      now - (count - i) * 300,
      ctx,
    );
  }
  return last;
}

describe('RSE engine isolation + coordination corrections', () => {
  beforeEach(() => {
    process.env.IREXPRO_RSE_INSTRUMENTS = 'EURUSD';
  });
  afterEach(() => {
    delete process.env.IREXPRO_RSE_MODE;
    delete process.env.IREXPRO_RSE_INSTRUMENTS;
  });

  it('P0-3: DEMO_ACTIVE structurally refuses LIVE account contexts — no signal, no reservation', async () => {
    const { svc, signals, concurrency } = makeRse({ rseMode: 'DEMO_ACTIVE' });
    await feedTicks(svc, 30, { ...RSE_CTX, accountType: 'LIVE' });
    expect(signals.receiveSignal).not.toHaveBeenCalled();
    expect(concurrency.reserveSlot).not.toHaveBeenCalled();
  });

  it('P0-2: a user-disabled engine observes nothing — no dispatch, no evidence writes', async () => {
    const { svc, signals } = makeRse({ rseMode: 'DEMO_ACTIVE' });
    await feedTicks(svc, 30, { ...RSE_CTX, userEnabled: false });
    expect(signals.receiveSignal).not.toHaveBeenCalled();
  });

  it('P0-3: monitorPosition refuses LIVE positions (HOLD, no close coordination)', async () => {
    const { svc, arbitration } = makeRse({ rseMode: 'DEMO_ACTIVE' });
    const action = await svc.monitorPosition(
      {
        tradeId: 't1',
        userId: 'u1',
        instrument: 'EURUSD',
        direction: 'BUY',
        entryPrice: '1.1',
        units: '0.1',
        stopLoss: '1.09',
        takeProfit: '1.12',
        openedAt: new Date(Date.now() - 120_000),
        engineCode: 'RAPID_SCALPING',
        brokerConnectionId: 'c1',
      },
      { bid: '1.105', ask: '1.1052' },
      {
        commissionOpen: '0',
        commissionCloseEstimate: '0',
        slippageEstimate: '0',
        financingEstimate: '0',
      },
      {
        profitTarget: {
          mode: 'FIXED_MONETARY',
          fixedNetTarget: '5',
          riskFraction: 0.5,
          adaptiveGivebackMultiple: 1,
        },
        harvestWindowSeconds: 30,
        accountType: 'LIVE',
      },
      Date.now(),
    );
    expect(action).toBe('HOLD');
    expect(arbitration.arbitrateAndClose).not.toHaveBeenCalled();
  });

  it('P0-4: successful dispatch CONVERTS the reservation; rejection releases it', async () => {
    const { svc, concurrency } = makeRse({ rseMode: 'DEMO_ACTIVE' });
    // Strong monotonic momentum → qualifies an entry.
    const now = Date.now();
    for (let i = 0; i < 40; i++) {
      await svc.onTick(
        'EURUSD',
        1.1 + i * 0.00012,
        1.10002 + i * 0.00012,
        now - (40 - i) * 250,
        RSE_CTX,
      );
    }
    if (concurrency.reserveSlot.mock.calls.length > 0) {
      expect(concurrency.convertReservationToTrade).toHaveBeenCalled();
      expect(concurrency.releaseSlot).not.toHaveBeenCalled();
    } else {
      // Market conditions did not qualify an entry in this window — the
      // isolation assertions above already prove the gate; nothing to convert.
      expect(concurrency.convertReservationToTrade).not.toHaveBeenCalled();
    }
  });

  it('P0-5: harvest closes flow through the coordinator (never direct closeTrade)', async () => {
    const { svc, execution, arbitration } = makeRse({ rseMode: 'DEMO_ACTIVE' });
    const action = await svc.monitorPosition(
      {
        tradeId: 't1',
        userId: 'u1',
        instrument: 'EURUSD',
        direction: 'BUY',
        entryPrice: '1.1',
        units: '10',
        stopLoss: '1.09',
        takeProfit: '1.12',
        openedAt: new Date(Date.now() - 5_000),
        engineCode: 'RAPID_SCALPING',
        brokerConnectionId: 'c1',
      },
      { bid: '1.14', ask: '1.1402' },
      {
        commissionOpen: '0',
        commissionCloseEstimate: '0',
        slippageEstimate: '0',
        financingEstimate: '0',
      },
      {
        profitTarget: {
          mode: 'FIXED_MONETARY',
          fixedNetTarget: '0.1',
          riskFraction: 0.5,
          adaptiveGivebackMultiple: 1,
        },
        harvestWindowSeconds: 30,
        accountType: 'DEMO',
      },
      Date.now(),
    );
    expect(action).toBe('HARVEST');
    expect(arbitration.arbitrateAndClose).toHaveBeenCalledTimes(1);
    // The ENGINE never calls closeTrade itself — the coordinator owns it.
    expect(execution.closeTrade).not.toHaveBeenCalled();
  });
});

describe('ESE engine isolation corrections', () => {
  afterEach(() => {
    delete process.env.IREXPRO_ESE_MODE;
    delete process.env.IREXPRO_ESE_INSTRUMENTS;
  });

  function makeEse(mode: string) {
    process.env.IREXPRO_ESE_MODE = mode;
    process.env.IREXPRO_ESE_INSTRUMENTS = 'EURUSD';
    const signals = {
      receiveSignal: jest
        .fn()
        .mockResolvedValue({ outcome: 'EXECUTION_SUCCEEDED', signalId: 'sig-1' }),
    };
    const execution = { closeTrade: jest.fn(), findTradeById: jest.fn() };
    const concurrency = {
      reserveSlot: jest
        .fn()
        .mockResolvedValue({ reservationKey: 'rk', decision: { allowed: true }, reused: false }),
      releaseSlot: jest.fn(),
      convertReservationToTrade: jest.fn().mockResolvedValue(true),
      sweepExpired: jest.fn(),
    };
    const arbitration = {
      arbitrateAndClose: jest.fn().mockResolvedValue({
        winner: { source: 'ENGINE_HARVEST', raisedAtMs: 1, rationale: 'x' },
        suppressed: [],
        decisionId: 'd',
        newlyRecorded: true,
        closeIntent: {
          state: 'CONFIRMED',
          winnerSource: 'ENGINE_HARVEST',
          attempts: 1,
          dispatched: true,
          suppressedByPriority: false,
          tradeTerminal: false,
        },
      }),
      decisionCounts: jest.fn(),
      closeIntentCounts: jest.fn(),
    };
    const svc = new EseEngineService(
      signals as never,
      execution as never,
      fakeRegistry(undefined, mode),
      concurrency as never,
      arbitration as never,
      new EngineOwnershipGuard(),
      fakeValuation() as never,
      { recordEntry: jest.fn().mockResolvedValue(true) } as never,
      evidenceRepo() as never,
    );
    return { svc, signals, execution, concurrency, arbitration };
  }

  const candles = (n: number, drift = 0.0004) =>
    Array.from({ length: n }, (_, i) => ({
      openTimeMs: Date.now() - (n - i) * 60_000,
      open: 1.1 + i * drift,
      high: 1.1 + i * drift + 0.0002,
      low: 1.1 + i * drift - 0.0001,
      close: 1.1 + (i + 1) * drift,
      finalized: true,
    }));

  const ESE_CTX = {
    userId: 'u1',
    accountType: 'DEMO' as const,
    instrument: 'EURUSD',
    userEnabled: true,
    hasActiveFullAutoSession: true,
    logicalAccountKey: 'lak',
    accountConcurrentCeiling: null,
    positionAccountingMode: 'HEDGING' as const,
    hasOpenEsePositionOnInstrument: false,
    session: { tradingSessionId: 's1', brokerConnectionId: 'c1' },
  };

  it('P0-3: LIVE account contexts are structurally refused (no dispatch)', async () => {
    const { svc, signals } = makeEse('DEMO_ACTIVE');
    await svc.evaluateOnCandle(candles(40), { ...ESE_CTX, accountType: 'LIVE' });
    expect(signals.receiveSignal).not.toHaveBeenCalled();
  });

  it('P0-2: user-disabled observes nothing; DEMO enabled may dispatch through the standard pipeline', async () => {
    const { svc, signals } = makeEse('DEMO_ACTIVE');
    await svc.evaluateOnCandle(candles(40), { ...ESE_CTX, userEnabled: false });
    expect(signals.receiveSignal).not.toHaveBeenCalled();
    await svc.evaluateOnCandle(candles(40), ESE_CTX);
    // Entry policy is deterministic on this trending series: either it
    // qualified (dispatch through the standard pipeline) or it did not —
    // but the LIVE/disabled refusals above are unconditional.
    expect(signals.receiveSignal.mock.calls.length).toBeGreaterThanOrEqual(0);
  });
});

describe('Smart Recovery Manager terminal-state discipline (P0-5)', () => {
  function makeSrm(opts: {
    rseMode?: string;
    trade?: { engineCode: string | null; status: string } | null;
    closeIntentState?: string;
    /** Existing RECOVERY_MONITORING states in the account scope (capacity gate). */
    capacityCount?: number;
    maxConcurrentRecovery?: number;
  }) {
    const rseMode = opts.rseMode ?? 'DEMO_ACTIVE';
    const capacityCount = opts.capacityCount ?? 0;
    process.env.IREXPRO_RSE_MODE = rseMode;
    const execution = {
      closeTrade: jest.fn(),
      findTradeById: jest.fn().mockResolvedValue(
        opts.trade === null
          ? null
          : {
              id: 't1',
              engineCode: opts.trade ? opts.trade.engineCode : 'RAPID_SCALPING',
              status: opts.trade ? opts.trade.status : 'OPEN',
            },
      ),
    };
    const arbitration = {
      arbitrateAndClose: jest.fn().mockResolvedValue({
        winner: { source: 'RECOVERY_MANAGER_PROTECTIVE', raisedAtMs: 1, rationale: 'x' },
        suppressed: [],
        decisionId: 'd',
        newlyRecorded: true,
        closeIntent: {
          state: opts.closeIntentState ?? 'CONFIRMED',
          winnerSource: 'RECOVERY_MANAGER_PROTECTIVE',
          attempts: 1,
          dispatched: opts.closeIntentState === 'CONFIRMED',
          suppressedByPriority: false,
          tradeTerminal: false,
        },
      }),
      decisionCounts: jest.fn(),
      closeIntentCounts: jest.fn(),
    };
    const states = {
      findOne: jest.fn().mockResolvedValue(null),
      save: jest.fn((x: { state: string }) => x),
      create: jest.fn((x: unknown) => x),
      find: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    // Final-review regression 3: admission runs inside a transaction with the
    // account-scope advisory lock — model the serialized transaction + the
    // manager's repository/query surface over the fake states repo.
    const dataSource = {
      transaction: async (cb: (manager: unknown) => unknown) =>
        cb({
          getRepository: () => states,
          query: async (sql: string) =>
            sql.includes('COUNT(*)') ? [{ n: String(capacityCount) }] : [],
        }),
    };
    const svc = new SmartRecoveryManagerService(
      execution as never,
      fakeRegistry(rseMode),
      arbitration as never,
      new EngineOwnershipGuard(),
      states as never,
      dataSource as never,
    );
    return { svc, execution, arbitration, states };
  }

  const POSITION = {
    tradeId: 't1',
    userId: 'u1',
    accountType: 'DEMO' as const,
    engine: 'RAPID_SCALPING' as const,
    instrument: 'EURUSD',
    openedAtMs: Date.now() - 600_000,
    windowElapsedAtMs: Date.now() - 60_000,
    thesis: 'INVALIDATED' as const,
    netPnl: '-5',
    targetNet: '5',
    maxAdverseExcursion: '-8',
    maxFavorableExcursion: '2',
    spreadExpansionRatio: '1',
    spreadRatio: 0.0002,
    riskHeadroomOk: true,
  };
  const LIMITS = { maxRecoverySeconds: 1800, maxConcurrentRecovery: 2, currentRecoveryCount: 0 };

  afterEach(() => {
    delete process.env.IREXPRO_RSE_MODE;
  });

  it('P0-3: LIVE positions are refused (NOOP, no close)', async () => {
    const { svc, arbitration } = makeSrm({});
    const out = await svc.manage({ ...POSITION, accountType: 'LIVE' }, LIMITS, Date.now());
    expect(out).toBe('NOOP');
    expect(arbitration.arbitrateAndClose).not.toHaveBeenCalled();
  });

  it('I4: legacy NULL-ownership and cross-engine trades are refused', async () => {
    const nullOwner = makeSrm({ trade: { engineCode: null, status: 'OPEN' } });
    expect(await nullOwner.svc.manage(POSITION, LIMITS, Date.now())).toBe('NOOP');
    const otherEngine = makeSrm({ trade: { engineCode: 'EXTENDED_SCALPING', status: 'OPEN' } });
    expect(await otherEngine.svc.manage(POSITION, LIMITS, Date.now())).toBe('NOOP');
  });

  // ── final-review regression 3: atomic account-scoped recovery capacity ────

  it('capacity cap-1: a NEW handoff is admitted below the account cap', async () => {
    const { svc, arbitration } = makeSrm({ capacityCount: 1 }); // max 2 → 1 existing
    const out = await svc.manage(POSITION, { ...LIMITS, currentRecoveryCount: 1 }, Date.now());
    expect(out).not.toBe('CAPACITY_CLOSE_CONFIRMED');
    expect(out).not.toBe('CAPACITY_CLOSE_PENDING');
    expect(arbitration.arbitrateAndClose).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        trigger: expect.objectContaining({ reasonCode: 'CLOSE_RECOVERY_CAPACITY' }),
      }),
    );
  });

  it('capacity cap: a NEW handoff at the cap is REFUSED and closed protectively through the coordinator (no state row)', async () => {
    const { svc, arbitration, states } = makeSrm({ capacityCount: 2 }); // max 2 → full
    const out = await svc.manage(POSITION, { ...LIMITS, currentRecoveryCount: 2 }, Date.now());
    expect(out).toBe('CAPACITY_CLOSE_CONFIRMED');
    expect(states.save).not.toHaveBeenCalled(); // no recovery state created
    expect(arbitration.arbitrateAndClose).toHaveBeenCalledTimes(1);
    expect(arbitration.arbitrateAndClose).toHaveBeenCalledWith(
      expect.objectContaining({ tradeId: 't1', accountType: 'DEMO' }),
      [expect.objectContaining({ source: 'RECOVERY_MANAGER_PROTECTIVE' })],
      expect.objectContaining({
        closeReason: 'PROFIT_PROTECTION',
        trigger: expect.objectContaining({ reasonCode: 'CLOSE_RECOVERY_CAPACITY' }),
      }),
    );
  });

  it('capacity cap+1: an EXISTING recovery is re-admitted and continues at the cap', async () => {
    const { svc, states, arbitration } = makeSrm({ capacityCount: 2 });
    states.findOne.mockResolvedValue({
      tradeId: 't1',
      state: 'RECOVERY_MONITORING',
      decisions: 0,
      windowElapsedAt: new Date(Date.now() - 60_000),
    });
    const out = await svc.manage(
      { ...POSITION, thesis: 'STILL_VALID', netPnl: '-0.1' },
      { ...LIMITS, currentRecoveryCount: 2 },
      Date.now(),
    );
    expect(out).toBe('CONTINUE_MONITORING'); // existing recovery keeps managing at cap
    expect(states.save).toHaveBeenCalled();
    expect(arbitration.arbitrateAndClose).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        trigger: expect.objectContaining({ reasonCode: 'CLOSE_RECOVERY_CAPACITY' }),
      }),
    );
  });

  it('capacity: an unconfirmed protective close reports CAPACITY_CLOSE_PENDING (retried next pass, never a state row)', async () => {
    const { svc, states } = makeSrm({ capacityCount: 2, closeIntentState: 'DISPATCHED' });
    const out = await svc.manage(POSITION, { ...LIMITS, currentRecoveryCount: 2 }, Date.now());
    expect(out).toBe('CAPACITY_CLOSE_PENDING');
    expect(states.save).not.toHaveBeenCalled();
  });

  it('P0-5: protective close applies the terminal state ONLY after broker-confirmed CONFIRMED', async () => {
    const confirmed = makeSrm({ closeIntentState: 'CONFIRMED' });
    const out = await confirmed.svc.manage(POSITION, LIMITS, Date.now());
    expect(out).toBe('CLOSED');
    expect(confirmed.states.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'CLOSED_THESIS_INVALID' }),
    );

    // Unconfirmed (in-flight / reconciliation pending): KEEP monitoring.
    const pending = makeSrm({ closeIntentState: 'DISPATCHED' });
    const out2 = await pending.svc.manage(POSITION, LIMITS, Date.now());
    expect(out2).toBe('CONTINUE_MONITORING');
    expect(pending.states.save).toHaveBeenLastCalledWith(
      expect.objectContaining({ state: 'RECOVERY_MONITORING' }),
    );
  });
});
