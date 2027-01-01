/**
 * iRexPro Multi-Engine Runtime — shared contracts (foundation).
 *
 * Three INDEPENDENT, concurrently-operable trading engines:
 *   STANDARD_AI      — the existing M1 Tactical / Plan-B multimodel pipeline
 *                      (behaviour preserved; authority unchanged).
 *   RAPID_SCALPING   — new tick-aware Rapid AI Scalping Engine (RSE),
 *                      30 s / 60 s net-profit-harvest windows.
 *   EXTENDED_SCALPING— new Extended AI Scalping Engine (ESE),
 *                      configurable 1–5 minute harvest windows.
 *
 * Invariants (enforced across the runtime):
 *   I1 Engine selection is NOT mutually exclusive: any subset of the three
 *      engines may be enabled at once, per account type (DEMO and LIVE
 *      configurations are fully independent).
 *   I2 An enabled engine preference NEVER confers broker execution
 *      authority. Authority remains owned by the existing pipeline:
 *      execution session mode (FULL_AUTO), rollout policy phase, risk
 *      grants and allocation. New engines additionally require their
 *      fail-closed operating mode env (default DISABLED, no LIVE value in
 *      the type space).
 *   I3 Disabling an engine DRAINS it: no new entries from that engine,
 *      existing positions keep being managed to completion. Other engines
 *      are unaffected.
 *   I4 Every trade opened by an engine carries durable engine ownership
 *      (trading.trades.engine_code); an engine can never modify or close a
 *      position owned by another engine.
 *   I5 New engines are research/DEMO-scoped: SHADOW evidence-first, then
 *      DEMO_ACTIVE; LIVE is structurally unreachable (APG/ATI precedent).
 */
import { ENGINE_OWNERSHIP_LEGACY } from './engine-ownership-constants';

export const ENGINE_CODES = ['STANDARD_AI', 'RAPID_SCALPING', 'EXTENDED_SCALPING'] as const;
export type EngineCode = (typeof ENGINE_CODES)[number];

export function isEngineCode(value: unknown): value is EngineCode {
  return typeof value === 'string' && (ENGINE_CODES as readonly string[]).includes(value);
}

/** Fail-closed operating modes for the NEW engines (STANDARD_AI inherits the existing M1 authority pipeline). */
export const NEW_ENGINE_OPERATING_MODES = ['DISABLED', 'SHADOW', 'DEMO_ACTIVE'] as const;
export type NewEngineOperatingMode = (typeof NEW_ENGINE_OPERATING_MODES)[number];

export type EngineOperatingMode = NewEngineOperatingMode | 'INHERITED';

/** What the user toggled (per account type). Preference only — never authority (I2). */
export interface EngineToggleState {
  enabled: boolean;
}

export type ProfitTargetMode = 'FIXED_MONETARY' | 'RISK_ADJUSTED' | 'ADAPTIVE';

export interface EngineProfitTargetConfig {
  mode: ProfitTargetMode;
  /** Account-currency net target per position (FIXED_MONETARY). Decimal string. */
  fixedNetTarget: string;
  /** Fraction of the stop distance (RISK_ADJUSTED), e.g. 0.5 = half R. */
  riskFraction: number;
  /** ADAPTIVE: multiple of the engine's observed recent peak-surrender. */
  adaptiveGivebackMultiple: number;
}

export interface EngineWindowConfig {
  /** Legal harvest windows (seconds) for the engine. */
  allowedHarvestWindowSeconds: readonly number[];
  /** Configured harvest window (seconds); must be a member of the allowed set. */
  harvestWindowSeconds: number;
}

export interface EngineBatchConfig {
  /** Requested concurrent open positions (subject to account ceilings + allocation). */
  requestedConcurrentPositions: number;
}

export interface EngineLotSizingConfig {
  /** Preference only — sizing still flows through the existing Risk Engine / position-sizing service. */
  preference: 'RISK_BASED' | 'FIXED_LOTS';
  fixedLots: string;
}

export interface EngineApgConfig {
  /** Strategy-aware APG profile (resolved by the APG policy mapper). */
  profile: 'STANDARD' | 'MICRO' | 'EXTENDED';
  enabled: boolean;
}

export interface EngineRecoveryConfig {
  /** Smart Recovery Manager engagement for engine positions missing their window. */
  enabled: boolean;
  /** Hard upper bound on extended monitoring (seconds). Bounded — never hold-until-profit. */
  maxRecoverySeconds: number;
  /** Max positions of this engine simultaneously in RECOVERY_MONITORING. */
  maxConcurrentRecovery: number;
}

export interface EngineRiskLimits {
  /** Engine-level concurrent-position cap (independent of the account-level allocator). */
  maxConcurrentPositions: number;
}

export interface EngineRuntimeConfigPayload {
  window: EngineWindowConfig;
  batch: EngineBatchConfig;
  lotSizing: EngineLotSizingConfig;
  profitTarget: EngineProfitTargetConfig;
  apg: EngineApgConfig;
  recovery: EngineRecoveryConfig;
  risk: EngineRiskLimits;
}

/** Engine facts every consumer shares (window sets differ per engine). */
export interface EngineDescriptor {
  code: EngineCode;
  displayName: string;
  /** Harvest windows this engine supports (seconds). Empty for STANDARD_AI (no windowed harvest). */
  harvestWindowSeconds: readonly number[];
  defaultHarvestWindowSeconds: number;
  /** Default enablement — STANDARD_AI defaults ON to preserve existing behaviour. */
  defaultEnabled: boolean;
  /** Operating-mode env var for new engines; null for STANDARD_AI (inherited authority). */
  modeEnvVar: string | null;
  /** Research/qualification status surfaced in UI. Honest, hard-coded per engine. */
  researchStatus:
    | 'PRODUCTION_PIPELINE'
    | 'RESEARCH_SHADOW_ONLY'
    | 'RESEARCH_NOT_QUALIFIED'
    | 'DEMO_CANDIDATE';
  liveExecutionPossible: false;
}

export const ENGINE_DESCRIPTORS: Readonly<Record<EngineCode, EngineDescriptor>> = {
  STANDARD_AI: {
    code: 'STANDARD_AI',
    displayName: 'Standard AI Trading',
    harvestWindowSeconds: [] as readonly number[],
    defaultHarvestWindowSeconds: 0,
    defaultEnabled: true,
    modeEnvVar: null,
    researchStatus: 'PRODUCTION_PIPELINE',
    liveExecutionPossible: false,
  },
  RAPID_SCALPING: {
    code: 'RAPID_SCALPING',
    displayName: 'Rapid AI Scalping',
    harvestWindowSeconds: [30, 60] as readonly number[],
    defaultHarvestWindowSeconds: 30,
    defaultEnabled: false,
    modeEnvVar: 'IREXPRO_RSE_MODE',
    researchStatus: 'RESEARCH_SHADOW_ONLY',
    liveExecutionPossible: false,
  },
  EXTENDED_SCALPING: {
    code: 'EXTENDED_SCALPING',
    displayName: 'Extended AI Scalping',
    harvestWindowSeconds: [60, 120, 180, 300] as readonly number[],
    defaultHarvestWindowSeconds: 120,
    defaultEnabled: false,
    modeEnvVar: 'IREXPRO_ESE_MODE',
    researchStatus: 'RESEARCH_SHADOW_ONLY',
    liveExecutionPossible: false,
  },
};

/** Effective runtime status of an engine for one account type (display + gating). */
export type EngineEffectiveStatus = 'ACTIVE' | 'DRAINING' | 'SHADOW' | 'INACTIVE';

export type EngineInactivityReason =
  | 'ENGINE_DISABLED_BY_USER'
  | 'OPERATING_MODE_DISABLED'
  | 'OPERATING_MODE_SHADOW'
  | 'NO_ACTIVE_FULL_AUTO_SESSION'
  | 'NO_BROKER_CONNECTION'
  | 'RESEARCH_NOT_QUALIFIED';

export interface EngineEffectiveState {
  engine: EngineCode;
  accountType: 'DEMO' | 'LIVE';
  userEnabled: boolean;
  operatingMode: EngineOperatingMode;
  effectiveStatus: EngineEffectiveStatus;
  /** Populated when the engine is not ACTIVE (drain reasons listed too). */
  inactivityReasons: EngineInactivityReason[];
  activePositions: number;
  researchStatus: EngineDescriptor['researchStatus'];
  liveExecutionPossible: false;
}

/** Typed, fail-closed concurrency-coordinator failure codes (allocation.service precedent). */
export type EngineConcurrencyFailureCode =
  | 'ENGINE_CONCURRENCY_ENGINE_DISABLED'
  | 'ENGINE_CONCURRENCY_MODE_BLOCKED'
  | 'ENGINE_CONCURRENCY_ENGINE_LIMIT'
  | 'ENGINE_CONCURRENCY_ACCOUNT_LIMIT'
  | 'ENGINE_CONCURRENCY_NETTING_INSTRUMENT_CONFLICT'
  | 'ENGINE_CONCURRENCY_INSTRUMENT_RESERVATION_CONFLICT'
  | 'ENGINE_CONCURRENCY_STATE_UNPROVABLE';

export interface EngineConcurrencyInput {
  engine: EngineCode;
  accountType: 'DEMO' | 'LIVE';
  userEnabled: boolean;
  operatingMode: EngineOperatingMode;
  hasActiveFullAutoSession: boolean;
  instrument: string;
  /** Open-position census by engine (account-scoped). */
  openPositionsByEngine: Partial<Record<EngineCode, number>>;
  /** Total account open positions (all engines + legacy). */
  accountOpenPositions: number;
  /** Account-level concurrent-position ceiling (existing LIVE micro-risk ceiling / config). */
  accountConcurrentCeiling: number;
  /** Engine-level cap from the user's engine config. */
  engineConcurrentCap: number;
  /**
   * true when the target broker account NETS positions per instrument and a
   * DIFFERENT engine already holds an open position on `instrument`
   * (merged broker positions are not independently controllable — fail closed).
   */
  nettingInstrumentConflict: boolean;
  /**
   * true when an unexpired reservation already holds `instrument` for this
   * engine (or any engine, on netting accounts) — closes the admission race
   * where two ticks for the same instrument both pass the open-position
   * census before either trade is visible (architect-review P0-4).
   */
  sameInstrumentReservationConflict: boolean;
}

export interface EngineConcurrencyDecision {
  allowed: boolean;
  failureCode?: EngineConcurrencyFailureCode;
  reason?: string;
}

/** Exit-arbitration sources, strictest-first (deterministic priority, see exit-arbitration.service.ts). */
export const EXIT_ARBITRATION_SOURCES = [
  'PROTECTIVE_STOP_BREACH',
  'MANUAL_OVERRIDE',
  'RECOVERY_MANAGER_PROTECTIVE',
  'APG_PROTECTIVE',
  'ENGINE_HARVEST',
  'TAKE_PROFIT',
] as const;
export type ExitArbitrationSource = (typeof EXIT_ARBITRATION_SOURCES)[number];

export const ENGINE_VERSIONS: Readonly<Record<EngineCode, string>> = {
  STANDARD_AI: 'standard-ai-inherited-v1',
  RAPID_SCALPING: 'irexpro-rse-v1',
  EXTENDED_SCALPING: 'irexpro-ese-v1',
};

/** Ownership sentinel for legacy rows written before engine ownership existed. */
export const ENGINE_OWNERSHIP_UNATTRIBUTED = ENGINE_OWNERSHIP_LEGACY;
