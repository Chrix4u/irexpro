/**
 * Engine registry — the single source of truth for "is this engine allowed
 * to open NEW positions for this user/account right now, and why not".
 *
 * Pure resolution over (user config rows, env operating modes, session
 * facts, open-position census). Fail-closed everywhere:
 *   - unknown/missing config row  → engine descriptor default (RSE/ESE: disabled)
 *   - unset mode env              → DISABLED (new engines)
 *   - no active FULL_AUTO session → no new entries (authority stays with sessions)
 *
 * Drain semantics (I3): a disabled engine with open positions reports
 * DRAINING — existing positions keep being managed; only new entries stop.
 */
import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  ENGINE_CODES,
  ENGINE_DESCRIPTORS,
  type EngineCode,
  type EngineEffectiveState,
  type EngineInactivityReason,
  type EngineOperatingMode,
  type EngineRuntimeConfigPayload,
} from './engine-contracts';
import {
  defaultEngineConfig,
  parseEngineConfig,
  resolveNewEngineOperatingMode,
} from './engine-config-parser';
import {
  EngineRuntimeConfigEntity,
  type EngineAccountType,
} from './entities/engine-runtime-config.entity';

export interface EngineSessionFacts {
  hasActiveFullAutoSession: boolean;
  hasBrokerConnection: boolean;
}

export interface ResolvedEngineState extends EngineEffectiveState {
  config: EngineRuntimeConfigPayload;
  revision: number;
}

@Injectable()
export class EngineRegistryService {
  constructor(
    @InjectRepository(EngineRuntimeConfigEntity)
    private readonly configs: Repository<EngineRuntimeConfigEntity>,
  ) {}

  /** Operating mode for an engine (env-resolved for new engines; INHERITED for STANDARD_AI). */
  operatingMode(engine: EngineCode): EngineOperatingMode {
    const descriptor = ENGINE_DESCRIPTORS[engine];
    if (!descriptor.modeEnvVar) return 'INHERITED';
    return resolveNewEngineOperatingMode(process.env[descriptor.modeEnvVar]);
  }

  async loadConfig(
    userId: string,
    accountType: EngineAccountType,
    engine: EngineCode,
  ): Promise<EngineRuntimeConfigEntity | null> {
    return this.configs.findOne({
      where: { userId, accountType, engine },
    });
  }

  /** All three engine states for one user/account (missing rows → defaults). */
  async resolveEngines(
    userId: string,
    accountType: EngineAccountType,
    sessionFacts: EngineSessionFacts,
    openPositionsByEngine: Partial<Record<EngineCode, number>>,
  ): Promise<ResolvedEngineState[]> {
    const rows = await this.configs.find({ where: { userId, accountType } });
    const byEngine = new Map(rows.map((r) => [r.engine, r]));
    return ENGINE_CODES.map((engine) => {
      const row = byEngine.get(engine) ?? null;
      return this.resolveOne(
        engine,
        accountType,
        row,
        sessionFacts,
        openPositionsByEngine[engine] ?? 0,
      );
    });
  }

  resolveOne(
    engine: EngineCode,
    accountType: EngineAccountType,
    row: EngineRuntimeConfigEntity | null,
    sessionFacts: EngineSessionFacts,
    activePositions: number,
  ): ResolvedEngineState {
    const descriptor = ENGINE_DESCRIPTORS[engine];
    const userEnabled = row ? row.enabled : descriptor.defaultEnabled;
    const config = row ? parseEngineConfig(engine, row.config) : defaultEngineConfig(engine);
    const mode = this.operatingMode(engine);
    const reasons: EngineInactivityReason[] = [];

    if (!userEnabled) reasons.push('ENGINE_DISABLED_BY_USER');
    if (engine !== 'STANDARD_AI') {
      if (mode === 'DISABLED') reasons.push('OPERATING_MODE_DISABLED');
      if (mode === 'SHADOW') reasons.push('OPERATING_MODE_SHADOW');
    }
    if (!sessionFacts.hasActiveFullAutoSession) reasons.push('NO_ACTIVE_FULL_AUTO_SESSION');
    if (!sessionFacts.hasBrokerConnection) reasons.push('NO_BROKER_CONNECTION');
    if (descriptor.researchStatus === 'RESEARCH_NOT_QUALIFIED') {
      reasons.push('RESEARCH_NOT_QUALIFIED');
    }

    const newEntriesAllowed =
      reasons.length === 0 && (engine === 'STANDARD_AI' || mode === 'DEMO_ACTIVE');

    let effectiveStatus: EngineEffectiveState['effectiveStatus'];
    if (newEntriesAllowed) {
      effectiveStatus = 'ACTIVE';
    } else if (!userEnabled && activePositions > 0) {
      effectiveStatus = 'DRAINING';
    } else if (engine !== 'STANDARD_AI' && mode === 'SHADOW' && userEnabled) {
      effectiveStatus = 'SHADOW';
    } else {
      effectiveStatus = 'INACTIVE';
    }

    return {
      engine,
      // Missing-row account handling (P1-1): the requested account type is
      // echoed — never a hardcoded 'DEMO' default for absent rows.
      accountType,
      userEnabled,
      operatingMode: mode,
      effectiveStatus,
      inactivityReasons: reasons,
      activePositions,
      researchStatus: descriptor.researchStatus,
      liveExecutionPossible: false,
      config,
      revision: row?.revision ?? 0,
    };
  }

  /**
   * Entry gate for engines: may this engine open a NEW position for this
   * user/account? (Existing positions are always managed — drain semantics.)
   */
  newEntriesAllowed(state: ResolvedEngineState): boolean {
    return state.effectiveStatus === 'ACTIVE';
  }
}
