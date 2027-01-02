/**
 * Pure engine-config parsing/clamping (no I/O). Mirrors the ATI §9
 * preference pattern: user input can only NARROW engine behaviour inside
 * pre-declared legal sets; anything unrecognised falls back to engine
 * defaults — never widens execution authority.
 */
import {
  ENGINE_DESCRIPTORS,
  type EngineApgConfig,
  type EngineBatchConfig,
  type EngineCode,
  type EngineLotSizingConfig,
  type EngineProfitTargetConfig,
  type EngineRecoveryConfig,
  type EngineRiskLimits,
  type EngineRuntimeConfigPayload,
  type EngineWindowConfig,
  type NewEngineOperatingMode,
  NEW_ENGINE_OPERATING_MODES,
} from './engine-contracts';

const RSE_DEFAULT_RECOVERY_SECONDS = 30 * 60;
const ESE_DEFAULT_RECOVERY_SECONDS = 4 * 60 * 60;
const MAX_RECOVERY_SECONDS_CEILING = 24 * 60 * 60;
const MAX_CONCURRENT_POSITIONS_CEILING = 10;
const MIN_FIXED_LOTS = 0.01;

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampDecimalString(value: unknown, min: number, fallback: string): string {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n.toFixed(2);
}

function defaultWindow(engine: EngineCode): EngineWindowConfig {
  const d = ENGINE_DESCRIPTORS[engine];
  return {
    allowedHarvestWindowSeconds: d.harvestWindowSeconds,
    harvestWindowSeconds: d.defaultHarvestWindowSeconds,
  };
}

function parseWindow(engine: EngineCode, raw: unknown): EngineWindowConfig {
  const d = ENGINE_DESCRIPTORS[engine];
  if (d.harvestWindowSeconds.length === 0) return defaultWindow(engine);
  const obj = (raw ?? {}) as Record<string, unknown>;
  const requested = Number(obj.harvestWindowSeconds);
  const legal = d.harvestWindowSeconds.includes(requested)
    ? requested
    : d.defaultHarvestWindowSeconds;
  return {
    allowedHarvestWindowSeconds: d.harvestWindowSeconds,
    harvestWindowSeconds: legal,
  };
}

function parseBatch(engine: EngineCode, raw: unknown): EngineBatchConfig {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const fallback = engine === 'STANDARD_AI' ? 1 : 3;
  return {
    requestedConcurrentPositions: Math.round(
      clampNumber(obj.requestedConcurrentPositions, 1, MAX_CONCURRENT_POSITIONS_CEILING, fallback),
    ),
  };
}

function parseLotSizing(raw: unknown): EngineLotSizingConfig {
  const obj = (raw ?? {}) as Record<string, unknown>;
  return {
    preference: obj.preference === 'FIXED_LOTS' ? 'FIXED_LOTS' : 'RISK_BASED',
    fixedLots: clampDecimalString(obj.fixedLots, MIN_FIXED_LOTS, '0.10'),
  };
}

function parseProfitTarget(raw: unknown): EngineProfitTargetConfig {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const mode =
    obj.mode === 'FIXED_MONETARY' || obj.mode === 'ADAPTIVE' ? obj.mode : 'RISK_ADJUSTED';
  return {
    mode,
    fixedNetTarget: clampDecimalString(obj.fixedNetTarget, 0.01, '0.50'),
    riskFraction: clampNumber(obj.riskFraction, 0.1, 3, 0.6),
    adaptiveGivebackMultiple: clampNumber(obj.adaptiveGivebackMultiple, 0.1, 3, 1),
  };
}

function parseApg(engine: EngineCode, raw: unknown): EngineApgConfig {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const fallbackProfile =
    engine === 'RAPID_SCALPING'
      ? 'MICRO'
      : engine === 'EXTENDED_SCALPING'
        ? 'EXTENDED'
        : 'STANDARD';
  const profile =
    obj.profile === 'MICRO' || obj.profile === 'EXTENDED' || obj.profile === 'STANDARD'
      ? obj.profile
      : fallbackProfile;
  return { profile, enabled: obj.enabled === true };
}

function parseRecovery(engine: EngineCode, raw: unknown): EngineRecoveryConfig {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const fallbackMax =
    engine === 'RAPID_SCALPING'
      ? RSE_DEFAULT_RECOVERY_SECONDS
      : engine === 'EXTENDED_SCALPING'
        ? ESE_DEFAULT_RECOVERY_SECONDS
        : 0;
  if (engine === 'STANDARD_AI') {
    // Standard AI positions are the APG pipeline's responsibility (ATI/ATH
    // horizons already span minutes–hours); the Smart Recovery Manager is
    // an RSE/ESE-window concept.
    return { enabled: false, maxRecoverySeconds: 0, maxConcurrentRecovery: 0 };
  }
  return {
    enabled: obj.enabled !== false,
    maxRecoverySeconds: Math.round(
      clampNumber(obj.maxRecoverySeconds, 60, MAX_RECOVERY_SECONDS_CEILING, fallbackMax),
    ),
    maxConcurrentRecovery: Math.round(clampNumber(obj.maxConcurrentRecovery, 1, 5, 3)),
  };
}

function parseRisk(raw: unknown): EngineRiskLimits {
  const obj = (raw ?? {}) as Record<string, unknown>;
  return {
    maxConcurrentPositions: Math.round(
      clampNumber(obj.maxConcurrentPositions, 1, MAX_CONCURRENT_POSITIONS_CEILING, 3),
    ),
  };
}

export function defaultEngineConfig(engine: EngineCode): EngineRuntimeConfigPayload {
  return {
    window: defaultWindow(engine),
    batch: parseBatch(engine, {}),
    lotSizing: parseLotSizing({}),
    profitTarget: parseProfitTarget({}),
    apg: parseApg(engine, {}),
    recovery: parseRecovery(engine, {}),
    risk: parseRisk({}),
  };
}

/** Parse + clamp an untrusted config payload into a legal EngineRuntimeConfigPayload. */
export function parseEngineConfig(engine: EngineCode, raw: unknown): EngineRuntimeConfigPayload {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    window: parseWindow(engine, obj.window),
    batch: parseBatch(engine, obj.batch),
    lotSizing: parseLotSizing(obj.lotSizing),
    profitTarget: parseProfitTarget(obj.profitTarget),
    apg: parseApg(engine, obj.apg),
    recovery: parseRecovery(engine, obj.recovery),
    risk: parseRisk(obj.risk),
  };
}

/** Fail-closed operating-mode resolution for the new engines (unset → DISABLED). */
export function resolveNewEngineOperatingMode(
  envValue: string | undefined,
): NewEngineOperatingMode {
  const v = (envValue ?? '').trim().toUpperCase();
  return (NEW_ENGINE_OPERATING_MODES as readonly string[]).includes(v)
    ? (v as NewEngineOperatingMode)
    : 'DISABLED';
}
