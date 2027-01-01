import { EngineRegistryService, type EngineSessionFacts } from './engine-registry.service';
import type { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import type { EngineCode } from './engine-contracts';

function fakeRepo(rows: EngineRuntimeConfigEntity[]) {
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
      rows.filter((r) =>
        Object.entries(where).every(([k, v]) => (r as unknown as Record<string, string>)[k] === v),
      ),
    ),
  } as never;
}

function configRow(
  engine: EngineCode,
  enabled: boolean,
  config: Record<string, unknown> = {},
): EngineRuntimeConfigEntity {
  return {
    id: 'id-' + engine,
    userId: 'u1',
    accountType: 'DEMO',
    engine,
    enabled,
    config,
    revision: 3,
    updatedAt: new Date(),
  } as EngineRuntimeConfigEntity;
}

const SESSION_OK: EngineSessionFacts = {
  hasActiveFullAutoSession: true,
  hasBrokerConnection: true,
};

describe('engine registry (effective status + drain semantics)', () => {
  beforeEach(() => {
    delete process.env.IREXPRO_RSE_MODE;
    delete process.env.IREXPRO_ESE_MODE;
  });

  it('defaults: STANDARD_AI enabled (existing behaviour preserved), new engines disabled', () => {
    const svc = new EngineRegistryService(fakeRepo([]));
    const states = svc.resolveOne('STANDARD_AI', 'DEMO', null, SESSION_OK, 2);
    expect(states.userEnabled).toBe(true);
    expect(states.effectiveStatus).toBe('ACTIVE');
    const rse = svc.resolveOne('RAPID_SCALPING', 'DEMO', null, SESSION_OK, 0);
    expect(rse.userEnabled).toBe(false);
    expect(rse.effectiveStatus).toBe('INACTIVE');
    expect(rse.inactivityReasons).toContain('ENGINE_DISABLED_BY_USER');
    expect(rse.inactivityReasons).toContain('OPERATING_MODE_DISABLED');
  });

  it('a disabled engine with open positions DRAINS (no new entries, positions still managed)', () => {
    const svc = new EngineRegistryService(fakeRepo([configRow('RAPID_SCALPING', false)]));
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    const state = svc.resolveOne(
      'RAPID_SCALPING',
      'DEMO',
      configRow('RAPID_SCALPING', false),
      SESSION_OK,
      4,
    );
    expect(state.effectiveStatus).toBe('DRAINING');
    expect(state.inactivityReasons).toEqual(['ENGINE_DISABLED_BY_USER']);
    expect(svc.newEntriesAllowed(state)).toBe(false);
  });

  it('SHADOW mode reports SHADOW (evidence, no execution) when user-enabled', () => {
    const svc = new EngineRegistryService(fakeRepo([configRow('EXTENDED_SCALPING', true)]));
    process.env.IREXPRO_ESE_MODE = 'SHADOW';
    const state = svc.resolveOne(
      'EXTENDED_SCALPING',
      'DEMO',
      configRow('EXTENDED_SCALPING', true),
      SESSION_OK,
      0,
    );
    expect(state.effectiveStatus).toBe('SHADOW');
    expect(state.inactivityReasons).toContain('OPERATING_MODE_SHADOW');
    expect(svc.newEntriesAllowed(state)).toBe(false);
  });

  it('new engines require DEMO_ACTIVE + user enable + session for ACTIVE', () => {
    const svc = new EngineRegistryService(fakeRepo([configRow('RAPID_SCALPING', true)]));
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    const state = svc.resolveOne(
      'RAPID_SCALPING',
      'DEMO',
      configRow('RAPID_SCALPING', true),
      SESSION_OK,
      0,
    );
    expect(state.effectiveStatus).toBe('ACTIVE');
    expect(svc.newEntriesAllowed(state)).toBe(true);
  });

  it('no FULL_AUTO session blocks new entries (preference is never authority)', () => {
    const svc = new EngineRegistryService(fakeRepo([configRow('RAPID_SCALPING', true)]));
    process.env.IREXPRO_RSE_MODE = 'DEMO_ACTIVE';
    const state = svc.resolveOne(
      'RAPID_SCALPING',
      'DEMO',
      configRow('RAPID_SCALPING', true),
      {
        hasActiveFullAutoSession: false,
        hasBrokerConnection: true,
      },
      0,
    );
    expect(state.effectiveStatus).toBe('INACTIVE');
    expect(state.inactivityReasons).toContain('NO_ACTIVE_FULL_AUTO_SESSION');
  });

  it('STANDARD_AI operating mode is INHERITED (existing M1 authority pipeline untouched)', () => {
    const svc = new EngineRegistryService(fakeRepo([]));
    expect(svc.operatingMode('STANDARD_AI')).toBe('INHERITED');
    // Even with no env vars anywhere, STANDARD_AI stays ACTIVE with a session.
    const state = svc.resolveOne('STANDARD_AI', 'DEMO', null, SESSION_OK, 0);
    expect(state.effectiveStatus).toBe('ACTIVE');
  });

  it('missing-row account handling: the requested account type is echoed, never defaulted (P1-1)', () => {
    const svc = new EngineRegistryService(fakeRepo([]));
    const live = svc.resolveOne('STANDARD_AI', 'LIVE', null, SESSION_OK, 0);
    expect(live.accountType).toBe('LIVE');
    expect(live.effectiveStatus).toBe('ACTIVE');
  });

  it('operating modes are fail-closed for garbage env values', () => {
    const svc = new EngineRegistryService(fakeRepo([]));
    process.env.IREXPRO_RSE_MODE = 'LIVE';
    expect(svc.operatingMode('RAPID_SCALPING')).toBe('DISABLED');
  });

  it('resolveEngines returns all three engines with independent states', async () => {
    const svc = new EngineRegistryService(
      fakeRepo([configRow('STANDARD_AI', true), configRow('EXTENDED_SCALPING', true)]),
    );
    process.env.IREXPRO_ESE_MODE = 'DEMO_ACTIVE';
    const states = await svc.resolveEngines('u1', 'DEMO', SESSION_OK, {
      STANDARD_AI: 2,
      EXTENDED_SCALPING: 1,
    });
    expect(states.map((s) => s.engine)).toEqual([
      'STANDARD_AI',
      'RAPID_SCALPING',
      'EXTENDED_SCALPING',
    ]);
    expect(states[0].effectiveStatus).toBe('ACTIVE');
    expect(states[1].effectiveStatus).toBe('INACTIVE');
    expect(states[2].effectiveStatus).toBe('ACTIVE');
    expect(states[2].activePositions).toBe(1);
  });
});
