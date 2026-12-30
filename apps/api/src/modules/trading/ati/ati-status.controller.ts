/**
 * IREX-ATI-001 §9 — read-only ATI status projection + user preferences.
 *
 * Never an execution authority. Reports operating modes (DEMO/LIVE
 * independent), MHPE engine tier, per-position lifecycle/strategy/forecast
 * summaries for the authenticated owner, and the §9 user strategy preference
 * (GET/PUT — persisted per user per account type, clamped to the legal set;
 * the preference can only NARROW the selector's choices, never widen
 * execution authority).
 */
import { Body, Controller, Get, ParseUUIDPipe, Put, Query, UseGuards } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsIn, IsObject, IsOptional } from 'class-validator';
import { Repository } from 'typeorm';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import type { AuthenticatedPrincipal } from '../../../common/interfaces/authenticated-principal.interface';
import { AtiOrchestratorService } from './ati-orchestrator.service';
import { AtiRuntimePreferencesEntity } from './ati-runtime-preferences.entity';
import { parseUserStrategyMode, atiEffectiveModeReportFromSettings } from './ati-settings';
import { ATI_HORIZONS } from './ati-contracts';

export class UpdateAtiPreferencesDto {
  @IsIn(['DEMO', 'LIVE'])
  accountType!: 'DEMO' | 'LIVE';

  @IsIn(['INTELLIGENT_AUTOMATIC', 'QUICK_PROFIT', 'TREND_TRADING', 'EXTENDED_TRADING'])
  strategyMode!: string;

  @IsOptional()
  @IsObject()
  uiPreferences?: Record<string, unknown>;
}

@UseGuards(JwtAuthGuard)
@Controller('trading/ati')
export class AtiStatusController {
  constructor(
    private readonly orchestrator: AtiOrchestratorService,
    @InjectRepository(AtiRuntimePreferencesEntity)
    private readonly preferences: Repository<AtiRuntimePreferencesEntity>,
  ) {}

  @Get('status')
  async status(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Query('brokerConnectionId', new ParseUUIDPipe({ optional: true })) brokerConnectionId?: string,
  ): Promise<{
    operatingMode: { demo: string; live: string };
    mhpe: { mode: string; tier: string; registryVersion: string | null; horizons: number[] };
    counterEngine: {
      demoMode: string;
      liveMode: string;
      liveExecutionPossible: false;
    };
    liveReachable: false;
    /** Post-cutover runtime verification (PR #1105 review, P0 finding 1). */
    telemetryRecovery: {
      liveTelemetryRecovered: boolean;
      liveExecutionPossible: false;
      explicitDisabled: string[];
      envVarNames: {
        orchestratorDemo: string;
        orchestratorLive: string;
        mhpe: string;
        counterDemo: string;
        counterLive: string;
      };
    };
    families: unknown;
    userPreference: { demo: string; live: string };
    researchMode: 'RESEARCH' | 'SHADOW' | 'DEMO';
    positions: Array<Record<string, unknown>>;
    forecasts: Array<Record<string, unknown>>;
    stats: { decisions: number; idempotentSkips: number; containedErrors: number };
  }> {
    const cfg = this.orchestrator.configuration;
    const modeReport = atiEffectiveModeReportFromSettings(cfg);
    let prefs: AtiRuntimePreferencesEntity | null = null;
    try {
      prefs = await this.preferences.findOne({ where: { userId: principal.userId } });
    } catch {
      prefs = null; // read-only projection never fails on preference I/O
    }
    // Register the effective user mode so the decision pipeline sees it.
    this.orchestrator.registerUserStrategyMode(
      principal.userId,
      'DEMO',
      parseUserStrategyMode(prefs?.demoStrategyMode),
    );
    this.orchestrator.registerUserStrategyMode(
      principal.userId,
      'LIVE',
      parseUserStrategyMode(prefs?.liveStrategyMode),
    );
    return {
      operatingMode: { demo: cfg.orchestrator, live: cfg.orchestratorLive },
      mhpe: {
        mode: cfg.mhpe,
        tier: this.orchestrator.mhpeTier,
        registryVersion:
          this.orchestrator.mhpeTier === 'EMPIRICAL_GBT'
            ? (this.orchestrator as unknown as { engine: { registryVersion: string | null } })
                .engine.registryVersion
            : null,
        horizons: [...ATI_HORIZONS],
      },
      counterEngine: {
        demoMode: cfg.counterEngine,
        liveMode: cfg.counterEngineLive,
        liveExecutionPossible: false, // structural: no executing LIVE value exists
      },
      liveReachable: false, // structural: this subsystem can never activate LIVE
      telemetryRecovery: {
        liveTelemetryRecovered: modeReport.liveTelemetryRecovered,
        liveExecutionPossible: false,
        explicitDisabled: modeReport.explicitDisabled,
        envVarNames: {
          orchestratorDemo: modeReport.source.orchestratorDemoEnv,
          orchestratorLive: modeReport.source.orchestratorLiveEnv,
          mhpe: modeReport.source.mhpeEnv,
          counterDemo: modeReport.source.counterDemoEnv,
          counterLive: modeReport.source.counterLiveEnv,
        },
      },
      families: cfg.families,
      userPreference: {
        demo: parseUserStrategyMode(prefs?.demoStrategyMode),
        live: parseUserStrategyMode(prefs?.liveStrategyMode),
      },
      researchMode:
        cfg.orchestrator === 'DISABLED'
          ? 'RESEARCH'
          : cfg.orchestrator === 'SHADOW'
            ? 'SHADOW'
            : 'DEMO',
      positions: this.orchestrator.positionSummaries(principal.userId, brokerConnectionId),
      forecasts: this.orchestrator.forecastSummaries(principal.userId, brokerConnectionId),
      stats: this.orchestrator.ownerStats(principal.userId, brokerConnectionId),
    };
  }

  @Get('preferences')
  async getPreferences(@CurrentUser() principal: AuthenticatedPrincipal) {
    const prefs = await this.preferences.findOne({ where: { userId: principal.userId } });
    return {
      demoStrategyMode: parseUserStrategyMode(prefs?.demoStrategyMode),
      liveStrategyMode: parseUserStrategyMode(prefs?.liveStrategyMode),
      uiPreferences: prefs?.uiPreferences ?? {},
      revision: prefs?.revision ?? 0,
    };
  }

  @Put('preferences')
  async putPreferences(
    @CurrentUser() principal: AuthenticatedPrincipal,
    @Body() dto: UpdateAtiPreferencesDto,
  ) {
    const mode = parseUserStrategyMode(dto.strategyMode); // fail-closed parse
    let prefs = await this.preferences.findOne({ where: { userId: principal.userId } });
    if (!prefs) {
      prefs = this.preferences.create({ userId: principal.userId });
    }
    if (dto.accountType === 'DEMO') prefs.demoStrategyMode = mode;
    else prefs.liveStrategyMode = mode;
    if (dto.uiPreferences) prefs.uiPreferences = dto.uiPreferences;
    prefs.revision = (prefs.revision ?? 0) + 1;
    const saved = await this.preferences.save(prefs);
    // The saved preference immediately informs the decision pipeline.
    this.orchestrator.registerUserStrategyMode(principal.userId, dto.accountType, mode);
    return {
      demoStrategyMode: parseUserStrategyMode(saved.demoStrategyMode),
      liveStrategyMode: parseUserStrategyMode(saved.liveStrategyMode),
      revision: saved.revision,
    };
  }
}
