/**
 * IREX-ATI-001 — Runtime settings: DEMO/LIVE independent, fail-closed.
 *
 * Pattern: the APG-004 trail-protection settings (docs/research/apg/09).
 *  - DEMO defaults to SHADOW (evidence only); DEMO_ACTIVE is the only
 *    executing value and only for DEMO accounts.
 *  - LIVE defaults to SHADOW (telemetry recovery, 2026-12-29): LIVE
 *    positions now record decision evidence without any deployment change.
 *    LIVE still has NO executing value in its type space — LIVE execution
 *    is structurally unreachable from this subsystem.
 *  - Every numeric parameter clamps to its pre-qualified range; anything
 *    unparseable falls back to the default (never throws, never widens).
 *  - Operational modes are ENV-CONTROLLED (deploy-time, not UI-editable);
 *    user-facing strategy preference (§9) is DB-persisted per user per
 *    account type and only ever NARROWS what the selector may choose.
 */
import {
  AtiAthConfig,
  AtiCounterGuards,
  AtiLiveOperatingMode,
  AtiMphConfig,
  AtiOperatingMode,
  AtiPstConfig,
  AtiRuntimeSettings,
  AtiUserStrategyMode,
} from './ati-contracts';

export const ATI_ENV = {
  orchestratorDemo: 'IREXPRO_ATI_MODE',
  orchestratorLive: 'IREXPRO_ATI_LIVE_MODE',
  mhpe: 'IREXPRO_ATI_MHPE_MODE',
  counterDemo: 'IREXPRO_ATI_COUNTER_MODE',
  counterLive: 'IREXPRO_ATI_COUNTER_LIVE_MODE',
  mhpeArtifactDir: 'IREXPRO_ATI_MHPE_ARTIFACT_DIR',
} as const;

function parseDemoMode(value: unknown): AtiOperatingMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === 'DISABLED' || upper === 'SHADOW' || upper === 'DEMO_ACTIVE') return upper;
  }
  return 'SHADOW'; // fail-closed: unknown demo config ⇒ SHADOW
}

function parseLiveMode(value: unknown): AtiLiveOperatingMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === 'DISABLED' || upper === 'SHADOW') return upper;
  }
  // Telemetry-recovery correction (2026-12-29 LIVE incidents): an UNSET or
  // unparseable value previously fell back to DISABLED, which silently
  // produced ZERO ATI decision evidence on LIVE accounts. SHADOW is the
  // telemetry-only value, so it is the safe default: it records decisions
  // and refuses execution exactly like an explicit opt-in, and LIVE still
  // has NO executing value in its type space. Only an explicit DISABLED
  // opts out of LIVE telemetry.
  return 'SHADOW';
}

function clampNumber(value: unknown, def: number, lo: number, hi: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
}

export function sanitizeMphConfig(raw: Partial<AtiMphConfig> | undefined): AtiMphConfig {
  const d: AtiMphConfig = {
    minNetHarvestR: 0.05,
    targetCostMultiple: 1.6,
    maxTargetR: 0.35,
    earlyCutAdverseR: 0.55,
    earlyWindowMin: 5,
    trailActivationR: 0.08,
    trailAtrFraction: 0.9,
  };
  if (!raw) return d;
  return {
    minNetHarvestR: clampNumber(raw.minNetHarvestR, d.minNetHarvestR, 0.02, 0.3),
    targetCostMultiple: clampNumber(raw.targetCostMultiple, d.targetCostMultiple, 1.0, 4.0),
    maxTargetR: clampNumber(raw.maxTargetR, d.maxTargetR, 0.1, 1.0),
    earlyCutAdverseR: clampNumber(raw.earlyCutAdverseR, d.earlyCutAdverseR, 0.25, 1.0),
    earlyWindowMin: Math.round(clampNumber(raw.earlyWindowMin, d.earlyWindowMin, 2, 15)),
    trailActivationR: clampNumber(raw.trailActivationR, d.trailActivationR, 0.02, 0.5),
    trailAtrFraction: clampNumber(raw.trailAtrFraction, d.trailAtrFraction, 0.3, 2.0),
  };
}

export function sanitizeAthConfig(raw: Partial<AtiAthConfig> | undefined): AtiAthConfig {
  const d: AtiAthConfig = {
    baseTrailK: 1.5,
    confirmationBars: 3,
    momentumTrailK: 2.5,
    continuationWidenThreshold: 0.55,
    pullbackAtrFraction: 1.0,
    peakRetentionFloor: 0.6,
    partialHarvestFraction: 0.5,
    partialHarvestReversalThreshold: 0.45,
  };
  if (!raw) return d;
  return {
    baseTrailK: clampNumber(raw.baseTrailK, d.baseTrailK, 0.5, 3.0),
    confirmationBars: Math.round(clampNumber(raw.confirmationBars, d.confirmationBars, 1, 5)),
    momentumTrailK: clampNumber(raw.momentumTrailK, d.momentumTrailK, 1.5, 4.0),
    continuationWidenThreshold: clampNumber(
      raw.continuationWidenThreshold,
      d.continuationWidenThreshold,
      0.35,
      0.9,
    ),
    pullbackAtrFraction: clampNumber(raw.pullbackAtrFraction, d.pullbackAtrFraction, 0.3, 2.5),
    peakRetentionFloor: clampNumber(raw.peakRetentionFloor, d.peakRetentionFloor, 0.3, 0.95),
    partialHarvestFraction: clampNumber(
      raw.partialHarvestFraction,
      d.partialHarvestFraction,
      0.25,
      0.75,
    ),
    partialHarvestReversalThreshold: clampNumber(
      raw.partialHarvestReversalThreshold,
      d.partialHarvestReversalThreshold,
      0.25,
      0.9,
    ),
  };
}

export function sanitizePstConfig(raw: Partial<AtiPstConfig> | undefined): AtiPstConfig {
  const d: AtiPstConfig = {
    htfWindowBars: 8,
    htfTrendThreshold: 0.5,
    reversalExitThreshold: 0.6,
    protectionActivationR: 0.3,
    alignedTrailK: 3.0,
  };
  if (!raw) return d;
  return {
    htfWindowBars: Math.round(clampNumber(raw.htfWindowBars, d.htfWindowBars, 4, 16)),
    htfTrendThreshold: clampNumber(raw.htfTrendThreshold, d.htfTrendThreshold, 0.1, 3.0),
    reversalExitThreshold: clampNumber(
      raw.reversalExitThreshold,
      d.reversalExitThreshold,
      0.3,
      0.95,
    ),
    protectionActivationR: clampNumber(
      raw.protectionActivationR,
      d.protectionActivationR,
      0.05,
      2.0,
    ),
    alignedTrailK: clampNumber(raw.alignedTrailK, d.alignedTrailK, 1.5, 5.0),
  };
}

export function sanitizeCounterGuards(
  raw: Partial<AtiCounterGuards> | undefined,
): AtiCounterGuards {
  const d: AtiCounterGuards = {
    reversalCooldownMin: 20,
    maxReversalsPerDay: 4,
    maxReentriesPerDay: 3,
    minSequenceEvR: 0.05,
    minCounterEdgeAtr: 0.25,
  };
  if (!raw) return d;
  return {
    reversalCooldownMin: Math.round(
      clampNumber(raw.reversalCooldownMin, d.reversalCooldownMin, 5, 120),
    ),
    maxReversalsPerDay: Math.round(
      clampNumber(raw.maxReversalsPerDay, d.maxReversalsPerDay, 1, 12),
    ),
    maxReentriesPerDay: Math.round(clampNumber(raw.maxReentriesPerDay, d.maxReentriesPerDay, 1, 8)),
    minSequenceEvR: clampNumber(raw.minSequenceEvR, d.minSequenceEvR, 0.0, 0.5),
    minCounterEdgeAtr: clampNumber(raw.minCounterEdgeAtr, d.minCounterEdgeAtr, 0.05, 1.0),
  };
}

/** Full runtime settings from the environment (deploy-time). Fail-closed. */
export function atiSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): AtiRuntimeSettings {
  return {
    orchestrator: parseDemoMode(env[ATI_ENV.orchestratorDemo]),
    orchestratorLive: parseLiveMode(env[ATI_ENV.orchestratorLive]),
    mhpe: parseDemoMode(env[ATI_ENV.mhpe]),
    counterEngine: parseDemoMode(env[ATI_ENV.counterDemo]),
    counterEngineLive: parseLiveMode(env[ATI_ENV.counterLive]),
    families: {
      mph: sanitizeMphConfig(undefined),
      ath: sanitizeAthConfig(undefined),
      pst: sanitizePstConfig(undefined),
    },
    counterGuards: sanitizeCounterGuards(undefined),
    mhpeArtifactDir: env[ATI_ENV.mhpeArtifactDir]?.trim() || null,
  };
}

/** Effective execution mode for one account type. */
export function effectiveMode(
  settings: AtiRuntimeSettings,
  accountType: 'DEMO' | 'LIVE',
  component: 'orchestrator' | 'counterEngine',
): AtiOperatingMode | AtiLiveOperatingMode {
  if (accountType === 'LIVE') {
    return component === 'orchestrator' ? settings.orchestratorLive : settings.counterEngineLive;
  }
  return component === 'orchestrator' ? settings.orchestrator : settings.counterEngine;
}

/** §9 user strategy mode parse (DB-persisted preference). Fail-closed. */
export function parseUserStrategyMode(value: unknown): AtiUserStrategyMode {
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (
      upper === 'INTELLIGENT_AUTOMATIC' ||
      upper === 'QUICK_PROFIT' ||
      upper === 'TREND_TRADING' ||
      upper === 'EXTENDED_TRADING'
    ) {
      return upper;
    }
  }
  return 'INTELLIGENT_AUTOMATIC';
}

/**
 * Post-cutover startup/runtime verification projection (architect review of
 * PR #1105, P0 finding 1). Production carried EXPLICIT
 * IREXPRO_ATI_LIVE_MODE=DISABLED and IREXPRO_ATI_COUNTER_LIVE_MODE=DISABLED,
 * so correcting the UNSET default alone could not recover telemetry: the
 * reviewed configuration transition flips those two explicit settings to
 * SHADOW (see docs/operations/ati-shadow-cutover-20261230.md). This report
 * makes the effective modes verifiable at startup and at runtime — log line
 * plus status endpoint — without conferring any execution authority: LIVE
 * execution remains structurally unreachable (AtiLiveOperatingMode has no
 * executing value; liveExecutionPossible is a constant false).
 */
export interface AtiEffectiveModeReport {
  orchestrator: { demo: AtiOperatingMode; live: AtiLiveOperatingMode };
  counterEngine: { demo: AtiOperatingMode; live: AtiLiveOperatingMode };
  mhpe: AtiOperatingMode;
  /** Constant false: no executing value exists in the LIVE type space. */
  liveExecutionPossible: false;
  /** True when every LIVE-facing component resolves to SHADOW telemetry. */
  liveTelemetryRecovered: boolean;
  /** Explicitly disabled components (operator opt-out preserved). */
  explicitDisabled: string[];
  source: {
    orchestratorDemoEnv: string;
    orchestratorLiveEnv: string;
    mhpeEnv: string;
    counterDemoEnv: string;
    counterLiveEnv: string;
  };
}

/** Effective-mode report derived from already-parsed settings (shared by the
 *  orchestrator startup log and the status controller). */
export function atiEffectiveModeReportFromSettings(
  settings: AtiRuntimeSettings,
): AtiEffectiveModeReport {
  const explicitDisabled: string[] = [];
  if (settings.orchestrator === 'DISABLED') explicitDisabled.push(ATI_ENV.orchestratorDemo);
  if (settings.orchestratorLive === 'DISABLED') explicitDisabled.push(ATI_ENV.orchestratorLive);
  if (settings.mhpe === 'DISABLED') explicitDisabled.push(ATI_ENV.mhpe);
  if (settings.counterEngine === 'DISABLED') explicitDisabled.push(ATI_ENV.counterDemo);
  if (settings.counterEngineLive === 'DISABLED') explicitDisabled.push(ATI_ENV.counterLive);
  return {
    orchestrator: { demo: settings.orchestrator, live: settings.orchestratorLive },
    counterEngine: { demo: settings.counterEngine, live: settings.counterEngineLive },
    mhpe: settings.mhpe,
    liveExecutionPossible: false,
    liveTelemetryRecovered:
      settings.orchestratorLive === 'SHADOW' && settings.counterEngineLive === 'SHADOW',
    explicitDisabled,
    source: {
      orchestratorDemoEnv: ATI_ENV.orchestratorDemo,
      orchestratorLiveEnv: ATI_ENV.orchestratorLive,
      mhpeEnv: ATI_ENV.mhpe,
      counterDemoEnv: ATI_ENV.counterDemo,
      counterLiveEnv: ATI_ENV.counterLive,
    },
  };
}

export function atiEffectiveModeReport(
  env: NodeJS.ProcessEnv = process.env,
): AtiEffectiveModeReport {
  return atiEffectiveModeReportFromSettings(atiSettingsFromEnv(env));
}
