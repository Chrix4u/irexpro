/**
 * Multi-engine APG policy mapping (assignment §6.1) — strategy-aware
 * profit-protection profiles instead of one universal trailing/exit
 * configuration for all strategies.
 *
 * IMPORTANT QUALIFICATION BOUNDARY: the deployed C15 trail (APG-004, four
 * consecutive study qualifications) is NOT modified for existing standard
 * positions — that behaviour is frozen and remains the STANDARD profile.
 * The MICRO and EXTENDED profiles are NEW research candidates for the new
 * engines; until separately qualified (docs/research/apg/40-*) they run
 * SHADOW-only and never widen execution authority.
 */
import type { ApgPositionFacts } from './apg-contracts';

export type ApgEnginePolicyProfile = 'STANDARD' | 'MICRO' | 'EXTENDED';

export interface ApgEnginePolicyTuning {
  profile: ApgEnginePolicyProfile;
  /** Trail distance as an ATR(15) multiple (C15 reference: 1.5). */
  trailAtrMultiple: number;
  /** Consecutive confirmation bars for a trail advance (C15: 1). */
  confirmationBars: number;
  /** Profit activation as a fraction of initial risk R. */
  activationR: number;
  /** MAE budget as a multiple of R before thesis-invalidation review. */
  maeBudgetR: number;
  /** Time budget for thesis reassessment (minutes). */
  timeBudgetMinutes: number;
  /** Evidence/execution mode this profile may run in (fail-closed). */
  allowedModes: readonly ('SHADOW' | 'DEMO_ACTIVE')[];
}

/** C15 reference tuning — the qualified, deployed behaviour (frozen). */
export const APG_STANDARD_TUNING: ApgEnginePolicyTuning = {
  profile: 'STANDARD',
  trailAtrMultiple: 1.5,
  confirmationBars: 1,
  activationR: 1.0,
  maeBudgetR: 1.0,
  timeBudgetMinutes: 240,
  allowedModes: ['SHADOW', 'DEMO_ACTIVE'],
};

/**
 * MICRO profile — Rapid Scalping positions. A 30–60 s harvest window means
 * the entire lifecycle can complete before ONE M1 candle closes, so this
 * profile's decision features are TICK-based (RSE feature engine / micro-
 * horizon observer), not candle-based. Wider allowedModes is deliberate:
 * SHADOW first, DEMO_ACTIVE only after the pre-registered qualification.
 */
export const APG_MICRO_TUNING: ApgEnginePolicyTuning = {
  profile: 'MICRO',
  trailAtrMultiple: 0.8,
  confirmationBars: 1,
  activationR: 0.4,
  maeBudgetR: 0.8,
  timeBudgetMinutes: 30,
  allowedModes: ['SHADOW'],
};

/** EXTENDED profile — Extended Scalping positions (1–5 min windows). */
export const APG_EXTENDED_TUNING: ApgEnginePolicyTuning = {
  profile: 'EXTENDED',
  trailAtrMultiple: 1.2,
  confirmationBars: 2,
  activationR: 0.7,
  maeBudgetR: 0.9,
  timeBudgetMinutes: 60,
  allowedModes: ['SHADOW'],
};

export interface ApgEnginePolicyResolution {
  tuning: ApgEnginePolicyTuning;
  /** Where the decision features come from for this profile. */
  featureSource: 'FINALIZED_CANDLES' | 'TICK_WINDOW' | 'FINALIZED_CANDLES_PLUS_TICKS';
  /** Durable provenance of the mapping (evidence fields). */
  resolvedFrom: { engineCode: string | null; strategyRoute: ApgPositionFacts['strategyRoute'] };
}

/**
 * Resolve the strategy-aware APG profile for a position.
 * Fail-closed: unknown engine codes resolve to the frozen STANDARD profile.
 */
export function resolveApgEnginePolicy(
  engineCode: string | null | undefined,
  strategyRoute: ApgPositionFacts['strategyRoute'] = null,
): ApgEnginePolicyResolution {
  const resolvedFrom = { engineCode: engineCode ?? null, strategyRoute };
  switch (engineCode) {
    case 'RAPID_SCALPING':
      return { tuning: APG_MICRO_TUNING, featureSource: 'TICK_WINDOW', resolvedFrom };
    case 'EXTENDED_SCALPING':
      return {
        tuning: APG_EXTENDED_TUNING,
        featureSource: 'FINALIZED_CANDLES_PLUS_TICKS',
        resolvedFrom,
      };
    default:
      // STANDARD_AI, legacy NULL attribution, unknown codes: frozen C15.
      return { tuning: APG_STANDARD_TUNING, featureSource: 'FINALIZED_CANDLES', resolvedFrom };
  }
}

/** Mode gate: a profile may only observe/execute in its allowed modes. */
export function apgEnginePolicyModeAllowed(
  tuning: ApgEnginePolicyTuning,
  mode: 'DISABLED' | 'SHADOW' | 'DEMO_ACTIVE' | 'LIVE_REVIEW_REQUIRED' | string,
): boolean {
  // LIVE_REVIEW_REQUIRED (and any unknown mode) is never an execution mode —
  // fail closed to evidence-only.
  return (tuning.allowedModes as readonly string[]).includes(mode);
}
