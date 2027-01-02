/**
 * Trading Engines runtime API (§10 backend):
 *   GET  trading/engines          — descriptors + per-account-type configs
 *   PUT  trading/engines          — upsert one engine's config (validated,
 *                                   clamped, ATOMIC: revision-guarded, a
 *                                   toggle-only write preserves stored
 *                                   settings, optimistic-concurrency conflicts
 *                                   are typed 409s)
 *   GET  trading/engines/status   — effective runtime status per engine/account
 *                                   from AUTHORITATIVE broker/session/
 *                                   eligibility/position facts (P1-1: no
 *                                   placeholder session facts, no hardcoded
 *                                   liveExecutionPossible), DRAINING/mode
 *                                   facts, close-coordination counts
 *
 * The PUT is a PREFERENCE write: it can only NARROW engine behaviour inside
 * the legal sets (engine-config-parser); execution authority is never
 * grantable here (contracts I2).
 */
import { Body, ConflictException, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, Min } from 'class-validator';
import { Repository } from 'typeorm';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import {
  ENGINE_CODES,
  ENGINE_DESCRIPTORS,
  NEW_ENGINE_OPERATING_MODES,
  type EngineCode,
} from './engine-contracts';
import { defaultEngineConfig, parseEngineConfig } from './engine-config-parser';
import {
  EngineRuntimeConfigEntity,
  isEngineAccountType,
  type EngineAccountType,
} from './entities/engine-runtime-config.entity';
import { EngineRegistryService } from './engine-registry.service';
import { EnginePerformanceReportService } from './engine-performance-report.service';
import { ExitArbitrationService } from './exit-arbitration.service';

export class UpsertEngineConfigDto {
  @IsIn(['DEMO', 'LIVE'])
  accountType!: EngineAccountType;

  @IsIn(ENGINE_CODES as unknown as string[])
  engine!: EngineCode;

  @IsBoolean()
  enabled!: boolean;

  /** Optional config write. ABSENT = toggle-only: the stored config is PRESERVED. */
  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;

  /**
   * Optimistic concurrency: when provided, the write is rejected with a
   * typed 409 unless it matches the stored revision (P1-1).
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}

export class EngineStatusQuery {
  @IsIn(['DEMO', 'LIVE'])
  accountType!: EngineAccountType;
}

interface AuthoritativeAccountFacts {
  hasActiveFullAutoSession: boolean;
  hasBrokerConnection: boolean;
  /** A LIVE connection that is CONNECTED + authorization ACTIVE + live trading enabled. */
  liveBrokerAuthorized: boolean;
  openPositionsByEngine: Partial<Record<EngineCode, number>>;
}

@UseGuards(JwtAuthGuard)
@Controller('trading/engines')
export class EngineRuntimeController {
  constructor(
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly configs: Repository<EngineRuntimeConfigEntity>,
    private readonly registry: EngineRegistryService,
    private readonly performanceReport: EnginePerformanceReportService,
    private readonly arbitration: ExitArbitrationService,
    private readonly dataSource: DataSource,
  ) {}

  @Get()
  async list(@CurrentUser() principal: AuthenticatedPrincipal): Promise<{
    engines: Array<{
      code: EngineCode;
      displayName: string;
      harvestWindowSeconds: readonly number[];
      defaultEnabled: boolean;
      modeEnvVar: string | null;
      researchStatus: string;
      /** Derived (P1-1): STANDARD_AI reflects the user's LIVE authorization facts; new engines are structurally LIVE-unreachable. */
      liveExecutionPossible: boolean;
      liveExecutionBasis:
        | 'LIVE_BROKER_AUTHORIZED'
        | 'NO_AUTHORIZED_LIVE_CONNECTION'
        | 'STRUCTURALLY_UNREACHABLE';
      configs: Record<EngineAccountType, { enabled: boolean; config: unknown; revision: number }>;
    }>;
  }> {
    const rows = await this.configs.find({ where: { userId: principal.userId } });
    const byKey = new Map(rows.map((r) => [`${r.accountType}:${r.engine}`, r]));
    const liveBrokerAuthorized = await this.userHasAuthorizedLiveConnection(principal.userId);
    return {
      engines: ENGINE_CODES.map((code) => {
        const descriptor = ENGINE_DESCRIPTORS[code];
        const configs = {} as Record<
          EngineAccountType,
          { enabled: boolean; config: unknown; revision: number }
        >;
        for (const accountType of ['DEMO', 'LIVE'] as const) {
          const row = byKey.get(`${accountType}:${code}`);
          configs[accountType] = {
            enabled: row ? row.enabled : descriptor.defaultEnabled,
            config: row ? parseEngineConfig(code, row.config) : defaultEngineConfig(code),
            revision: row?.revision ?? 0,
          };
        }
        const newEngine = code !== 'STANDARD_AI';
        return {
          code,
          displayName: descriptor.displayName,
          harvestWindowSeconds: descriptor.harvestWindowSeconds,
          defaultEnabled: descriptor.defaultEnabled,
          modeEnvVar: descriptor.modeEnvVar,
          researchStatus: descriptor.researchStatus,
          // Derived, never hardcoded: new engines have NO LIVE value in
          // their operating-mode type space (I5) — structurally unreachable.
          liveExecutionPossible: newEngine ? false : liveBrokerAuthorized,
          liveExecutionBasis: newEngine
            ? ('STRUCTURALLY_UNREACHABLE' as const)
            : liveBrokerAuthorized
              ? ('LIVE_BROKER_AUTHORIZED' as const)
              : ('NO_AUTHORIZED_LIVE_CONNECTION' as const),
          configs,
        };
      }),
    };
  }

  @Put()
  async upsert(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body() dto: UpsertEngineConfigDto,
  ): Promise<{
    ok: true;
    enabled: boolean;
    config: unknown;
    revision: number;
    configPreserved: boolean;
  }> {
    if (!isEngineAccountType(dto.accountType)) {
      throw new Error('unreachable: validated accountType');
    }
    const scope = {
      userId: principal.userId,
      accountType: dto.accountType,
      engine: dto.engine,
    };

    // A toggle-only write (no `config` in the DTO) PRESERVES the stored
    // settings — the previous implementation replaced them with parser
    // defaults, silently wiping user preferences (P1-1).
    const configProvided = dto.config !== undefined;
    const parsed = parseEngineConfig(dto.engine, dto.config ?? {});

    const existing = await this.configs.findOne({ where: scope });
    if (dto.expectedRevision !== undefined) {
      const currentRevision = existing?.revision ?? 0;
      if (!existing && dto.expectedRevision !== 0) {
        throw new ConflictException({
          code: 'ENGINE_CONFIG_REVISION_CONFLICT',
          expected: dto.expectedRevision,
          current: currentRevision,
          message: 'engine config row does not exist (current revision 0)',
        });
      }
      if (existing && existing.revision !== dto.expectedRevision) {
        throw new ConflictException({
          code: 'ENGINE_CONFIG_REVISION_CONFLICT',
          expected: dto.expectedRevision,
          current: existing.revision,
          message: 'engine config was modified concurrently; reload and retry',
        });
      }
    }

    if (!existing) {
      try {
        const created = await this.configs.save(
          this.configs.create({
            ...scope,
            enabled: dto.enabled,
            config: parsed as unknown as Record<string, unknown>,
            revision: 0,
          }),
        );
        return {
          ok: true,
          enabled: created.enabled,
          config: parsed,
          revision: 0,
          configPreserved: false,
        };
      } catch (error) {
        // Concurrent insert won the unique (user, account, engine) race.
        if (this.isUniqueViolation(error)) {
          throw new ConflictException({
            code: 'ENGINE_CONFIG_REVISION_CONFLICT',
            message: 'engine config was created concurrently; reload and retry',
          });
        }
        throw error;
      }
    }

    // ATOMIC revision-guarded UPDATE: the WHERE clause includes the revision
    // read above, so two racing PUTs cannot interleave a lost update (P1-1).
    const nextConfig = configProvided
      ? (parsed as unknown as Record<string, unknown>)
      : (existing.config as Record<string, unknown>);
    const update = await this.configs
      .createQueryBuilder()
      .update(EngineRuntimeConfigEntity)
      .set({
        enabled: dto.enabled,
        config: nextConfig,
        revision: existing.revision + 1,
      } as QueryDeepPartialEntity<EngineRuntimeConfigEntity>)
      .where(
        'user_id = :userId AND account_type = :accountType AND engine = :engine AND revision = :revision',
        {
          ...scope,
          revision: existing.revision,
        },
      )
      .execute();
    if ((update.affected ?? 0) === 0) {
      throw new ConflictException({
        code: 'ENGINE_CONFIG_REVISION_CONFLICT',
        expected: existing.revision,
        current: existing.revision + 1,
        message: 'engine config was modified concurrently; reload and retry',
      });
    }
    const stored = configProvided ? parsed : parseEngineConfig(dto.engine, existing.config);
    return {
      ok: true,
      enabled: dto.enabled,
      config: stored,
      revision: existing.revision + 1,
      configPreserved: !configProvided,
    };
  }

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query() query: EngineStatusQuery,
  ): Promise<{
    accountType: EngineAccountType;
    operatingModes: Record<EngineCode, string>;
    /** Authoritative broker/session facts this status was resolved from (P1-1). */
    accountFacts: {
      hasActiveFullAutoSession: boolean;
      hasBrokerConnection: boolean;
      liveBrokerAuthorized: boolean;
      openPositionsByEngine: Partial<Record<EngineCode, number>>;
    };
    engines: Array<{
      engine: EngineCode;
      userEnabled: boolean;
      operatingMode: string;
      effectiveStatus: string;
      inactivityReasons: string[];
      researchStatus: string;
      liveExecutionPossible: boolean;
      liveExecutionBasis: string;
      /** SHADOW provenance: operator cohort (env) vs user opt-in preference. */
      shadow: { operatorEnabled: boolean; userOptIn: boolean };
      config: unknown;
      activePositions: number;
    }>;
    arbitration: Record<string, number>;
    closeCoordination: Record<string, number>;
  }> {
    const accountType = isEngineAccountType(query.accountType) ? query.accountType : 'DEMO';
    const facts = await this.loadAuthoritativeAccountFacts(principal.userId, accountType);
    const sessionFacts = {
      hasActiveFullAutoSession: facts.hasActiveFullAutoSession,
      hasBrokerConnection: facts.hasBrokerConnection,
    };
    const states = await this.registry.resolveEngines(
      principal.userId,
      accountType,
      sessionFacts,
      facts.openPositionsByEngine,
    );
    const operatingModes = Object.fromEntries(
      ENGINE_CODES.map((c) => [c, this.registry.operatingMode(c)]),
    ) as Record<EngineCode, string>;
    const newEngineLivePossible = (NEW_ENGINE_OPERATING_MODES as readonly string[]).includes(
      'LIVE',
    );
    return {
      accountType,
      operatingModes,
      accountFacts: {
        hasActiveFullAutoSession: facts.hasActiveFullAutoSession,
        hasBrokerConnection: facts.hasBrokerConnection,
        liveBrokerAuthorized: facts.liveBrokerAuthorized,
        openPositionsByEngine: facts.openPositionsByEngine,
      },
      engines: states.map((s) => ({
        engine: s.engine,
        userEnabled: s.userEnabled,
        operatingMode: s.operatingMode,
        effectiveStatus: s.effectiveStatus,
        inactivityReasons: s.inactivityReasons,
        researchStatus: s.researchStatus,
        // Derived (P1-1): STANDARD_AI — the user's actual LIVE broker
        // authorization; new engines — structurally unreachable (I5).
        liveExecutionPossible:
          s.engine === 'STANDARD_AI' ? facts.liveBrokerAuthorized : newEngineLivePossible,
        liveExecutionBasis:
          s.engine === 'STANDARD_AI'
            ? facts.liveBrokerAuthorized
              ? 'LIVE_BROKER_AUTHORIZED'
              : 'NO_AUTHORIZED_LIVE_CONNECTION'
            : 'STRUCTURALLY_UNREACHABLE',
        shadow: {
          operatorEnabled: s.operatingMode === 'SHADOW',
          userOptIn: s.userEnabled,
        },
        config: s.config,
        activePositions: s.activePositions,
      })),
      arbitration: await this.arbitration.decisionCounts(principal.userId, accountType),
      closeCoordination: await this.arbitration.closeIntentCounts(principal.userId, accountType),
    };
  }
  /** Per-strategy performance report (§11): realized, floating, costs, recovery, rejections, instruments. */
  @Get('performance')
  async performance(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query('accountType') accountType?: 'DEMO' | 'LIVE',
  ) {
    const scope = accountType === 'DEMO' || accountType === 'LIVE' ? accountType : undefined;
    return this.performanceReport.report({
      userId: principal.userId,
      accountType: scope,
    });
  }

  // ── authoritative facts (P1-1: real broker/session/position truth) ──────

  private async userHasAuthorizedLiveConnection(userId: string): Promise<boolean> {
    const rows: Array<{ n: string }> = await this.dataSource.query(
      `SELECT COUNT(*)::text AS n
         FROM broker.broker_connections
        WHERE user_id = $1
          AND account_type = 'LIVE'
          AND status = 'CONNECTED'
          AND authorization_status = 'ACTIVE'
          AND live_trading_enabled = true`,
      [userId],
    );
    return Number(rows[0]?.n ?? 0) > 0;
  }

  private async loadAuthoritativeAccountFacts(
    userId: string,
    accountType: EngineAccountType,
  ): Promise<AuthoritativeAccountFacts> {
    // Session authority: an ACTIVE session bound to a broker connection of
    // the requested account type (exact-binding resolution precedent — a
    // DEMO status never reads LIVE sessions and vice versa).
    const sessionRows: Array<{ execution_mode: string }> = await this.dataSource.query(
      `SELECT s.execution_mode
         FROM trading.trading_sessions s
         JOIN broker.broker_connections bc ON bc.id = s.broker_connection_id
        WHERE s.user_id = $1
          AND s.status = 'ACTIVE'
          AND bc.account_type = $2`,
      [userId, accountType],
    );
    const hasActiveFullAutoSession = sessionRows.some((r) => r.execution_mode === 'FULL_AUTO');

    const connectionRows: Array<{ n: string }> = await this.dataSource.query(
      `SELECT COUNT(*)::text AS n
         FROM broker.broker_connections
        WHERE user_id = $1 AND account_type = $2 AND status = 'CONNECTED'`,
      [userId, accountType],
    );
    const hasBrokerConnection = Number(connectionRows[0]?.n ?? 0) > 0;

    const liveBrokerAuthorized = await this.userHasAuthorizedLiveConnection(userId);

    // Open-position census scoped to (user, account type) — legacy NULL rows
    // count as STANDARD_AI (engine-concurrency precedent).
    const censusRows: Array<{ engine_code: string | null; n: string }> =
      await this.dataSource.query(
        `SELECT t.engine_code, COUNT(*)::text AS n
         FROM trading.trades t
         JOIN broker.broker_connections bc ON bc.id = t.broker_connection_id
        WHERE t.user_id = $1
          AND bc.account_type = $2
          AND t.status IN ('PENDING', 'OPEN', 'RECONCILIATION_PENDING')
        GROUP BY t.engine_code`,
        [userId, accountType],
      );
    const openPositionsByEngine: Partial<Record<EngineCode, number>> = {};
    for (const row of censusRows) {
      const engine = (row.engine_code ?? 'STANDARD_AI') as EngineCode;
      openPositionsByEngine[engine] = (openPositionsByEngine[engine] ?? 0) + Number(row.n);
    }

    return {
      hasActiveFullAutoSession,
      hasBrokerConnection,
      liveBrokerAuthorized,
      openPositionsByEngine,
    };
  }

  private isUniqueViolation(error: unknown): boolean {
    const e = error as { code?: string };
    return e?.code === '23505' || String(error).includes('duplicate key');
  }
}
