/**
 * Engine runtime controller (P1-1) — atomic toggle writes that PRESERVE
 * settings, revision-conflict rejection, and status resolution from
 * AUTHORITATIVE broker/session/position facts (no placeholders, no
 * hardcoded liveExecutionPossible).
 */
import { ConflictException } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Test } from '@nestjs/testing';
import { EngineRuntimeController } from './engine-runtime.controller';
import { EngineRegistryService } from './engine-registry.service';
import { ExitArbitrationService } from './exit-arbitration.service';
import { EnginePerformanceReportService } from './engine-performance-report.service';
import { EngineRuntimeConfigEntity } from './entities/engine-runtime-config.entity';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';

const PRINCIPAL: AuthenticatedPrincipal = { userId: 'user-1' } as AuthenticatedPrincipal;

function makeConfigRow(
  overrides: Partial<EngineRuntimeConfigEntity> = {},
): EngineRuntimeConfigEntity {
  return {
    id: 'row-1',
    userId: 'user-1',
    accountType: 'DEMO',
    engine: 'STANDARD_AI',
    enabled: true,
    config: { window: { keep: 'user-settings' } } as never,
    revision: 4,
    updatedAt: new Date(),
    ...overrides,
  } as EngineRuntimeConfigEntity;
}

function makeConfigsRepo(rows: EngineRuntimeConfigEntity[]) {
  const store = () => rows;
  return {
    find: jest.fn(async ({ where }: { where: Record<string, string> }) =>
      rows.filter((r) =>
        Object.entries(where).every(
          ([k, v]) => (r as unknown as Record<string, string>)[k] === v,
        ),
      ),
    ),
    findOne: jest.fn(async ({ where }: { where: Record<string, string> }) => {
      const hit = rows.find(
        (r) =>
          Object.entries(where).every(
            ([k, v]) => (r as unknown as Record<string, string>)[k] === v,
          ),
      );
      // Detached copy: the guarded UPDATE must not alias the read snapshot.
      return hit ? ({ ...hit } as EngineRuntimeConfigEntity) : null;
    }),
    create: jest.fn((x: Partial<EngineRuntimeConfigEntity>) => x),
    save: jest.fn(async (x: Partial<EngineRuntimeConfigEntity>) => {
      if (!x.id) {
        const dupe = rows.some(
          (r) =>
            r.userId === x.userId &&
            r.accountType === x.accountType &&
            r.engine === x.engine,
        );
        if (dupe) {
          const err = new Error('duplicate key') as Error & { code?: string };
          err.code = '23505';
          throw err;
        }
        const created = { id: 'row-new', revision: 0, ...x } as EngineRuntimeConfigEntity;
        rows.push(created);
        return created;
      }
      const i = rows.findIndex((r) => r.id === x.id);
      if (i >= 0) rows[i] = { ...rows[i], ...x } as EngineRuntimeConfigEntity;
      return rows[i];
    }),
    // Revision-guarded UPDATE semantics (mirrors the real SQL WHERE clause).
    createQueryBuilder: () => {
      const b = {
        op: null as string | null,
        patch: null as Record<string, unknown> | null,
        params: null as Record<string, unknown> | null,
        update: () => {
          b.op = 'update';
          return b;
        },
        set: (patch: Record<string, unknown>) => {
          b.patch = patch;
          return b;
        },
        where: (_frag: string, params: Record<string, unknown>) => {
          b.params = params;
          return b;
        },
        execute: async () => {
          const p = b.params as { userId: string; accountType: string; engine: string; revision: number };
          const row = store().find(
            (r) =>
              r.userId === p.userId &&
              (r as unknown as { accountType: string }).accountType === p.accountType &&
              r.engine === p.engine,
          );
          if (!row || row.revision !== p.revision) return { affected: 0 };
          Object.assign(row, b.patch);
          return { affected: 1 };
        },
      };
      return b;
    },
  };
}

function makeDataSource(overrides: Record<string, unknown[]> = {}) {
  const defaults: Record<string, unknown[]> = {
    // sessions: no ACTIVE FULL_AUTO, connections: none, census: empty, live: none
    sessions: [],
    connections: [{ n: '0' }],
    live: [{ n: '0' }],
    census: [],
  };
  const tables = { ...defaults, ...overrides };
  return {
    query: jest.fn(async (sql: string) => {
      if (sql.includes('trading_sessions')) return tables.sessions;
      if (sql.includes('GROUP BY t.engine_code')) return tables.census;
      if (sql.includes("account_type = 'LIVE'")) return tables.live;
      if (sql.includes('broker_connections')) return tables.connections;
      return [];
    }),
  };
}

describe('engine runtime controller (P1-1: atomic writes + authoritative status)', () => {
  async function makeController(rows: EngineRuntimeConfigEntity[], dsOverrides: Record<string, unknown[]> = {}) {
    const configs = makeConfigsRepo(rows);
    const dataSource = makeDataSource(dsOverrides);
    const moduleRef = await Test.createTestingModule({
      controllers: [EngineRuntimeController],
      providers: [
        { provide: getRepositoryToken(EngineRuntimeConfigEntity), useValue: configs },
        {
          provide: EngineRegistryService,
          useValue: {
            resolveEngines: jest.fn(async () => []),
            operatingMode: jest.fn(() => 'INHERITED'),
          },
        },
        {
          provide: ExitArbitrationService,
          useValue: {
            decisionCounts: jest.fn(async () => ({ RAPID_SCALPING: 2 })),
            closeIntentCounts: jest.fn(async () => ({ CONFIRMED: 1 })),
          },
        },
        // PR #1117: the per-strategy performance report service at the seam.
        {
          provide: EnginePerformanceReportService,
          useValue: { report: jest.fn(async () => ({ rows: [], instruments: [] })) },
        },
        { provide: DataSource, useValue: dataSource },
      ],
    }).compile();
    return {
      controller: moduleRef.get<EngineRuntimeController>(EngineRuntimeController),
      configs,
      dataSource,
    };
  }

  it('PUT toggle-only PRESERVES the stored config (settings are never wiped)', async () => {
    const row = makeConfigRow();
    const { controller } = await makeController([row]);
    const out = await controller.upsert(PRINCIPAL, {
      accountType: 'DEMO',
      engine: 'STANDARD_AI',
      enabled: false,
    });
    expect(out.ok).toBe(true);
    expect(out.enabled).toBe(false);
    expect(out.configPreserved).toBe(true);
    expect(out.revision).toBe(5);
    // The stored config is byte-identical to the user's previous settings.
    expect(row.config).toEqual({ window: { keep: 'user-settings' } } as never);
  });

  it('PUT with config replaces it and bumps the revision', async () => {
    const row = makeConfigRow();
    const { controller } = await makeController([row]);
    const out = await controller.upsert(PRINCIPAL, {
      accountType: 'DEMO',
      engine: 'STANDARD_AI',
      enabled: true,
      config: { window: { new: 'settings' } },
    });
    expect(out.configPreserved).toBe(false);
    expect(out.revision).toBe(5);
    expect((row.config as unknown as Record<string, unknown>).window).toBeDefined();
  });

  it('PUT rejects a stale expectedRevision with a typed 409 (optimistic concurrency)', async () => {
    const { controller } = await makeController([makeConfigRow({ revision: 7 })]);
    await expect(
      controller.upsert(PRINCIPAL, {
        accountType: 'DEMO',
        engine: 'STANDARD_AI',
        enabled: false,
        expectedRevision: 4,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('PUT detects a concurrent revision race at the atomic UPDATE and rejects', async () => {
    const row = makeConfigRow();
    const { controller, configs } = await makeController([row]);
    // Simulate a racing writer bumping the revision between the read and the
    // guarded UPDATE: the WHERE revision clause must yield affected=0.
    (configs.createQueryBuilder as unknown as jest.Mock) = jest.fn(() => {
      const b = {
        update: () => b,
        set: () => b,
        where: () => b,
        execute: async () => ({ affected: 0 }),
      };
      return b;
    });
    await expect(
      controller.upsert(PRINCIPAL, { accountType: 'DEMO', engine: 'STANDARD_AI', enabled: false }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('PUT creates the row when absent (missing-row account handling)', async () => {
    const { controller } = await makeController([]);
    const out = await controller.upsert(PRINCIPAL, {
      accountType: 'LIVE',
      engine: 'EXTENDED_SCALPING',
      enabled: true,
    });
    expect(out.revision).toBe(0);
    expect(out.enabled).toBe(true);
  });

  it('status() resolves from AUTHORITATIVE facts: FULL_AUTO session, census, LIVE authorization', async () => {
    const { controller } = await makeController([], {
      sessions: [{ execution_mode: 'FULL_AUTO' }],
      connections: [{ n: '1' }],
      live: [{ n: '1' }],
      census: [{ engine_code: 'STANDARD_AI', n: '2' }],
    });
    const status = await controller.status(PRINCIPAL, { accountType: 'DEMO' });
    expect(status.accountFacts.hasActiveFullAutoSession).toBe(true);
    expect(status.accountFacts.hasBrokerConnection).toBe(true);
    expect(status.accountFacts.liveBrokerAuthorized).toBe(true);
    expect(status.accountFacts.openPositionsByEngine.STANDARD_AI).toBe(2);
    expect(status.arbitration).toEqual({ RAPID_SCALPING: 2 });
    expect(status.closeCoordination).toEqual({ CONFIRMED: 1 });
  });

  it('status() fail-closed facts: no session, no connection, no LIVE authorization', async () => {
    const { controller } = await makeController([]);
    const status = await controller.status(PRINCIPAL, { accountType: 'DEMO' });
    expect(status.accountFacts.hasActiveFullAutoSession).toBe(false);
    expect(status.accountFacts.hasBrokerConnection).toBe(false);
    expect(status.accountFacts.liveBrokerAuthorized).toBe(false);
    expect(status.accountFacts.openPositionsByEngine).toEqual({});
  });

  it('list() derives liveExecutionPossible: STANDARD_AI from broker facts, new engines structurally unreachable', async () => {
    const { controller } = await makeController([], { live: [{ n: '1' }] });
    const list = await controller.list(PRINCIPAL);
    const byCode = new Map(list.engines.map((e) => [e.code, e]));
    expect(byCode.get('STANDARD_AI')?.liveExecutionPossible).toBe(true);
    expect(byCode.get('STANDARD_AI')?.liveExecutionBasis).toBe('LIVE_BROKER_AUTHORIZED');
    expect(byCode.get('RAPID_SCALPING')?.liveExecutionPossible).toBe(false);
    expect(byCode.get('RAPID_SCALPING')?.liveExecutionBasis).toBe('STRUCTURALLY_UNREACHABLE');
    expect(byCode.get('EXTENDED_SCALPING')?.liveExecutionPossible).toBe(false);
  });

  it('list() reports NO_AUTHORIZED_LIVE_CONNECTION for STANDARD_AI without LIVE authority', async () => {
    const { controller } = await makeController([]);
    const list = await controller.list(PRINCIPAL);
    const std = list.engines.find((e) => e.code === 'STANDARD_AI');
    expect(std?.liveExecutionPossible).toBe(false);
    expect(std?.liveExecutionBasis).toBe('NO_AUTHORIZED_LIVE_CONNECTION');
  });
});
