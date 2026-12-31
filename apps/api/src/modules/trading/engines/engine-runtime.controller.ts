/**
 * Trading Engines runtime API (§10 backend):
 *   GET  trading/engines          — descriptors + per-account-type configs
 *   PUT  trading/engines          — upsert one engine's config (validated, clamped)
 *   GET  trading/engines/status   — effective runtime status per engine/account
 *                                   (configured vs authority, inactivity
 *                                   reasons, active positions, research status)
 *
 * The PUT is a PREFERENCE write: it can only NARROW engine behaviour inside
 * the legal sets (engine-config-parser); execution authority is never
 * grantable here (contracts I2).
 */
import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsObject, IsOptional } from 'class-validator';
import { Repository } from 'typeorm';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import { ENGINE_CODES, ENGINE_DESCRIPTORS, type EngineCode } from './engine-contracts';
import { defaultEngineConfig, parseEngineConfig } from './engine-config-parser';
import {
  EngineRuntimeConfigEntity,
  isEngineAccountType,
  type EngineAccountType,
} from './entities/engine-runtime-config.entity';
import { EngineRegistryService } from './engine-registry.service';
import { EnginePerformanceReportService } from './engine-performance-report.service';

export class UpsertEngineConfigDto {
  @IsIn(['DEMO', 'LIVE'])
  accountType!: EngineAccountType;

  @IsIn(ENGINE_CODES as unknown as string[])
  engine!: EngineCode;

  @IsBoolean()
  enabled!: boolean;

  @IsOptional()
  @IsObject()
  config?: Record<string, unknown>;
}

export class EngineStatusQuery {
  @IsIn(['DEMO', 'LIVE'])
  accountType!: EngineAccountType;
}

@UseGuards(JwtAuthGuard)
@Controller('trading/engines')
export class EngineRuntimeController {
  constructor(
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly configs: Repository<EngineRuntimeConfigEntity>,
    private readonly registry: EngineRegistryService,
    private readonly performanceReport: EnginePerformanceReportService,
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
      liveExecutionPossible: false;
      configs: Record<EngineAccountType, { enabled: boolean; config: unknown; revision: number }>;
    }>;
  }> {
    const rows = await this.configs.find({ where: { userId: principal.userId } });
    const byKey = new Map(rows.map((r) => [`${r.accountType}:${r.engine}`, r]));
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
        return {
          code,
          displayName: descriptor.displayName,
          harvestWindowSeconds: descriptor.harvestWindowSeconds,
          defaultEnabled: descriptor.defaultEnabled,
          modeEnvVar: descriptor.modeEnvVar,
          researchStatus: descriptor.researchStatus,
          liveExecutionPossible: false as const,
          configs,
        };
      }),
    };
  }

  @Put()
  async upsert(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body() dto: UpsertEngineConfigDto,
  ): Promise<{ ok: true; enabled: boolean; config: unknown; revision: number }> {
    if (!isEngineAccountType(dto.accountType)) {
      throw new Error('unreachable: validated accountType');
    }
    const parsed = parseEngineConfig(dto.engine, dto.config);
    const existing = await this.configs.findOne({
      where: {
        userId: principal.userId,
        accountType: dto.accountType,
        engine: dto.engine,
      },
    });
    if (existing) {
      existing.enabled = dto.enabled;
      existing.config = parsed as unknown as Record<string, unknown>;
      existing.revision += 1;
      await this.configs.save(existing);
      return {
        ok: true,
        enabled: existing.enabled,
        config: parsed,
        revision: existing.revision,
      };
    }
    const created = await this.configs.save(
      this.configs.create({
        userId: principal.userId,
        accountType: dto.accountType,
        engine: dto.engine,
        enabled: dto.enabled,
        config: parsed as unknown as Record<string, unknown>,
        revision: 0,
      }),
    );
    return { ok: true, enabled: created.enabled, config: parsed, revision: 0 };
  }

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query() query: EngineStatusQuery,
  ): Promise<{
    accountType: EngineAccountType;
    operatingModes: Record<EngineCode, string>;
    engines: unknown[];
    arbitration: Record<string, number>;
  }> {
    const accountType = isEngineAccountType(query.accountType) ? query.accountType : 'DEMO';
    // Session/broker facts default closed; the cockpit status aggregator
    // (which already owns session + broker state) supplies richer facts in
    // its own projection. This endpoint reports the registry's view.
    const sessionFacts = { hasActiveFullAutoSession: false, hasBrokerConnection: false };
    const states = await this.registry.resolveEngines(
      principal.userId,
      accountType,
      sessionFacts,
      {},
    );
    const operatingModes = Object.fromEntries(
      ENGINE_CODES.map((c) => [c, this.registry.operatingMode(c)]),
    ) as Record<EngineCode, string>;
    return {
      accountType,
      operatingModes,
      engines: states.map((s) => ({
        engine: s.engine,
        userEnabled: s.userEnabled,
        operatingMode: s.operatingMode,
        effectiveStatus: s.effectiveStatus,
        inactivityReasons: s.inactivityReasons,
        researchStatus: s.researchStatus,
        liveExecutionPossible: s.liveExecutionPossible,
        config: s.config,
      })),
      arbitration: {},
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
}
