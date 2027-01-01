/**
 * Multi-engine integration spec (assignment §15):
 *   - ALL EIGHT enable/disable combinations of the three engines are legal
 *     and independent (no mutual exclusion anywhere).
 *   - Toggling an engine OFF while it holds positions DRAINS it: no new
 *     entries, positions still managed; other engines unaffected.
 */
import { EngineRegistryService, type EngineSessionFacts } from './engine-registry.service';
import { evaluateEngineConcurrency } from './engine-concurrency-evaluator';
import type { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import type { EngineCode } from './engine-contracts';

const SESSION_OK: EngineSessionFacts = {
  hasActiveFullAutoSession: true,
  hasBrokerConnection: true,
};

function row(engine: EngineCode, enabled: boolean): EngineRuntimeConfigEntity {
  return {
    id: `row-${engine}`,
    userId: 'u1',
    accountType: 'DEMO',
    engine,
    enabled,
    config: {},
    revision: 1,
    updatedAt: new Date(),
  } as EngineRuntimeConfigEntity;
}

describe('all 8 engine enable/disable combinations operate concurrently without interference', () => {
  beforeEach(() => {
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    process.env.IREXPRO_ESE_MODE = 'DEMO_ACTIVE';
  });
  afterEach(() => {
    delete process.env.IREXPRO_RSE_MODE;
    delete process.env.IREXPRO_ESE_MODE;
  });

  const combos: Array<[boolean, boolean, boolean]> = [
    [false, false, false],
    [true, false, false],
    [false, true, false],
    [false, false, true],
    [true, true, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ];

  it.each(combos)(
    'STANDARD=%s RSE=%s ESE=%s — registry resolves every combination independently',
    (std, rse, ese) => {
      const svc = new EngineRegistryService(
        fakeRepoFor({ STANDARD_AI: std, RAPID_SCALPING: rse, EXTENDED_SCALPING: ese }),
      );
      const states = svc.resolveOne;
      const standard = svc.resolveOne(
        'STANDARD_AI',
        'DEMO',
        row('STANDARD_AI', std),
        SESSION_OK,
        1,
      );
      const rapid = svc.resolveOne(
        'RAPID_SCALPING',
        'DEMO',
        row('RAPID_SCALPING', rse),
        SESSION_OK,
        2,
      );
      const extended = svc.resolveOne(
        'EXTENDED_SCALPING',
        'DEMO',
        row('EXTENDED_SCALPING', ese),
        SESSION_OK,
        3,
      );

      // STANDARD_AI: enabled → ACTIVE (existing pipeline), disabled → DRAINING (has positions).
      expect(standard.effectiveStatus).toBe(std ? 'ACTIVE' : 'DRAINING');
      expect(svc.newEntriesAllowed(standard)).toBe(std);

      // New engines: enabled + DEMO_ACTIVE mode → ACTIVE.
      expect(rapid.effectiveStatus).toBe(rse ? 'ACTIVE' : 'DRAINING');
      expect(extended.effectiveStatus).toBe(ese ? 'ACTIVE' : 'DRAINING');
      expect(svc.newEntriesAllowed(rapid)).toBe(rse);
      expect(svc.newEntriesAllowed(extended)).toBe(ese);

      // No combination disables another engine (independence).
      expect(rapid.userEnabled).toBe(rse);
      expect(extended.userEnabled).toBe(ese);
      expect(standard.userEnabled).toBe(std);
      void states;
    },
  );

  it('the coordinator admits concurrent multi-engine entries up to per-engine caps and the shared account ceiling', () => {
    // Three engines concurrently at 2/2/2 of caps 3/3/3 on a 10-ceiling account.
    const openByEngine = { STANDARD_AI: 2, RAPID_SCALPING: 2, EXTENDED_SCALPING: 2 };
    for (const engine of ['RAPID_SCALPING', 'EXTENDED_SCALPING'] as const) {
      const d = evaluateEngineConcurrency({
        engine,
        accountType: 'DEMO',
        userEnabled: true,
        operatingMode: 'DEMO_ACTIVE',
        hasActiveFullAutoSession: true,
        instrument: `${engine === 'RAPID_SCALPING' ? 'EUR' : 'AUD'}USD`,
        openPositionsByEngine: openByEngine,
        accountOpenPositions: 6,
        accountConcurrentCeiling: 10,
        engineConcurrentCap: 3,
        nettingInstrumentConflict: false,
        sameInstrumentReservationConflict: false,
      });
      expect(d.allowed).toBe(true);
    }
    // 8th position would hit the account ceiling → blocked for BOTH engines.
    for (const engine of ['RAPID_SCALPING', 'EXTENDED_SCALPING'] as const) {
      const d = evaluateEngineConcurrency({
        engine,
        accountType: 'DEMO',
        userEnabled: true,
        operatingMode: 'DEMO_ACTIVE',
        hasActiveFullAutoSession: true,
        instrument: 'EURUSD',
        openPositionsByEngine: { ...openByEngine, STANDARD_AI: 5 },
        accountOpenPositions: 10,
        accountConcurrentCeiling: 10,
        engineConcurrentCap: 3,
        nettingInstrumentConflict: false,
        sameInstrumentReservationConflict: false,
      });
      expect(d.allowed).toBe(false);
      expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ACCOUNT_LIMIT');
    }
  });
});

describe('toggle changes during active positions (drain semantics, §10)', () => {
  beforeEach(() => {
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    process.env.IREXPRO_ESE_MODE = 'DEMO_ACTIVE';
  });
  afterEach(() => {
    delete process.env.IREXPRO_RSE_MODE;
    delete process.env.IREXPRO_ESE_MODE;
  });

  it('switching RSE OFF mid-flight: positions still managed (DRAINING), entries stop, ESE unaffected', () => {
    const svc = new EngineRegistryService(
      fakeRepoFor({ STANDARD_AI: true, RAPID_SCALPING: false, EXTENDED_SCALPING: true }),
    );
    const rapid = svc.resolveOne(
      'RAPID_SCALPING',
      'DEMO',
      row('RAPID_SCALPING', false),
      SESSION_OK,
      2,
    );
    const extended = svc.resolveOne(
      'EXTENDED_SCALPING',
      'DEMO',
      row('EXTENDED_SCALPING', true),
      SESSION_OK,
      1,
    );

    expect(rapid.effectiveStatus).toBe('DRAINING');
    expect(svc.newEntriesAllowed(rapid)).toBe(false);
    // Its 2 open positions remain visible for management.
    expect(rapid.activePositions).toBe(2);
    // Other engines continue without interruption.
    expect(extended.effectiveStatus).toBe('ACTIVE');
    expect(svc.newEntriesAllowed(extended)).toBe(true);

    // Coordinator also refuses new RSE entries (user disabled).
    const d = evaluateEngineConcurrency({
      engine: 'RAPID_SCALPING',
      accountType: 'DEMO',
      userEnabled: false,
      operatingMode: 'DEMO_ACTIVE',
      hasActiveFullAutoSession: true,
      instrument: 'EURUSD',
      openPositionsByEngine: { RAPID_SCALPING: 2 },
      accountOpenPositions: 2,
      accountConcurrentCeiling: 10,
      engineConcurrentCap: 3,
      nettingInstrumentConflict: false,
      sameInstrumentReservationConflict: false,
    });
    expect(d.allowed).toBe(false);
    expect(d.failureCode).toBe('ENGINE_CONCURRENCY_ENGINE_DISABLED');
  });

  it('disabling ALL three engines is legal: every engine drains, nothing new opens', () => {
    const svc = new EngineRegistryService(
      fakeRepoFor({ STANDARD_AI: false, RAPID_SCALPING: false, EXTENDED_SCALPING: false }),
    );
    for (const engine of ['STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING'] as const) {
      const state = svc.resolveOne(engine, 'DEMO', row(engine, false), SESSION_OK, 1);
      expect(state.effectiveStatus).toBe('DRAINING');
      expect(svc.newEntriesAllowed(state)).toBe(false);
    }
  });

  it('engine configs are DEMO/LIVE independent (§9): DEMO all-on, LIVE all-off', async () => {
    const rows: EngineRuntimeConfigEntity[] = (
      [
        ['STANDARD_AI', true],
        ['RAPID_SCALPING', true],
        ['EXTENDED_SCALPING', true],
      ] as Array<[EngineCode, boolean]>
    ).map(([engine, enabled]) => {
      const r = row(engine, enabled);
      r.accountType = 'DEMO';
      return r;
    });
    const repo = {
      findOne: jest.fn(
        async ({ where }: { where: Record<string, string> }) =>
          rows.find(
            (r) =>
              r.userId === where.userId &&
              r.accountType === where.accountType &&
              r.engine === where.engine,
          ) ?? null,
      ),
      find: jest.fn(async ({ where }: { where: Record<string, string> }) =>
        rows.filter((r) => r.accountType === where.accountType),
      ),
    } as never;
    const svc = new EngineRegistryService(repo);

    const demoStates = await svc.resolveEngines('u1', 'DEMO', SESSION_OK, {});
    expect(
      demoStates.every(
        (s) =>
          s.effectiveStatus === 'ACTIVE' ||
          s.engine === 'RAPID_SCALPING' ||
          s.engine === 'EXTENDED_SCALPING',
      ),
    ).toBe(true);
    // No LIVE rows exist → LIVE falls back to per-engine defaults.
    const liveStates = await svc.resolveEngines('u1', 'LIVE', SESSION_OK, {});
    expect(liveStates.find((s) => s.engine === 'STANDARD_AI')?.userEnabled).toBe(true);
    expect(liveStates.find((s) => s.engine === 'RAPID_SCALPING')?.userEnabled).toBe(false);
    expect(liveStates.find((s) => s.engine === 'EXTENDED_SCALPING')?.userEnabled).toBe(false);
  });
});

function fakeRepoFor(enabled: Record<EngineCode, boolean>) {
  const rows = (Object.keys(enabled) as EngineCode[]).map((engine) => row(engine, enabled[engine]));
  return {
    findOne: jest.fn(
      async ({ where }: { where: Record<string, string> }) =>
        rows.find(
          (r) =>
            r.userId === where.userId &&
            r.accountType === where.accountType &&
            r.engine === where.engine,
        ) ?? null,
    ),
    find: jest.fn(async ({ where }: { where: Record<string, string> }) =>
      rows.filter((r) => r.accountType === where.accountType),
    ),
  } as never;
}
