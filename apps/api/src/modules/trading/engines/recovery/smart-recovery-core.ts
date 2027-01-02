/**
 * Smart Recovery Manager — pure decision core (§5).
 *
 * A position that misses its harvest window is NOT auto-closed: the manager
 * continuously reassesses the ORIGINAL trade thesis and either harvests the
 * recovery, closes protectively (thesis invalidated / protective limits /
 * bounded recovery timeout), or keeps monitoring — ALWAYS inside declared
 * bounds:
 *
 *   B1 maxRecoverySeconds — hard monitoring bound (never hold-until-profit)
 *   B2 maxConcurrentRecovery — uncontrolled accumulation is impossible
 *   B3 no averaging down, no martingale — the core has NO position-opening
 *      action in its action space (structurally absent, not just discouraged)
 */
export type RecoveryThesisAssessment = 'STILL_VALID' | 'WEAKENED' | 'INVALIDATED';

export interface RecoveryPositionFacts {
  tradeId: string;
  engine: 'RAPID_SCALPING' | 'EXTENDED_SCALPING';
  instrument: string;
  openedAtMs: number;
  windowElapsedAtMs: number;
  /** Fresh thesis verdict from the owning engine's entry policy. */
  thesis: RecoveryThesisAssessment;
  /** Current projected net P&L (account currency, decimal string). */
  netPnl: string;
  /** Engine-configured net target (decimal string). */
  targetNet: string;
  /** Worst observed adverse excursion so far (decimal string, negative). */
  maxAdverseExcursion: string;
  /** Best observed favourable excursion so far (decimal string). */
  maxFavorableExcursion: string;
  /** Spread expansion vs normal (current/median). */
  spreadRatio: number;
  /** Account-level margin/exposure headroom still acceptable. */
  riskHeadroomOk: boolean;
}

export interface RecoveryLimits {
  maxRecoverySeconds: number;
  maxConcurrentRecovery: number;
  /** Positions of this engine currently in recovery. */
  currentRecoveryCount: number;
}

export type RecoveryDecision =
  | { action: 'HARVEST_RECOVERED'; rationale: string }
  | { action: 'CLOSE_THESIS_INVALID'; rationale: string }
  | { action: 'CLOSE_PROTECTIVE_LIMIT'; rationale: string }
  | { action: 'CLOSE_RECOVERY_TIMEOUT'; rationale: string }
  | { action: 'CLOSE_RECOVERY_CAPACITY'; rationale: string }
  | { action: 'CONTINUE_MONITORING'; rationale: string };

/**
 * Weakening ladder: a WEAKENED thesis with negative net and rising adverse
 * excursion escalates to INVALIDATED for decision purposes after the
 * adverse excursion deepens past the give-up threshold.
 */
export function assessRecovery(
  facts: RecoveryPositionFacts,
  limits: RecoveryLimits,
  nowMs: number,
): RecoveryDecision {
  const ageSec = (nowMs - facts.windowElapsedAtMs) / 1000;
  const net = Number(facts.netPnl);
  const target = Number(facts.targetNet);
  const mae = Number(facts.maxAdverseExcursion);

  // Recovery achieved: qualified net target reached after the window — harvest.
  if (Number.isFinite(net) && Number.isFinite(target) && net >= target) {
    return {
      action: 'HARVEST_RECOVERED',
      rationale: `recovered to net ${facts.netPnl} >= target ${facts.targetNet}`,
    };
  }

  // Capacity bound (B2): a NEW handoff beyond maxConcurrentRecovery closes
  // immediately — losing positions cannot accumulate unbounded.
  if (limits.currentRecoveryCount > limits.maxConcurrentRecovery) {
    return {
      action: 'CLOSE_RECOVERY_CAPACITY',
      rationale: `recovery capacity ${limits.currentRecoveryCount} > ${limits.maxConcurrentRecovery} — bounded accumulation`,
    };
  }

  // Thesis invalidation (§5 close if thesis becomes invalid).
  if (facts.thesis === 'INVALIDATED') {
    return {
      action: 'CLOSE_THESIS_INVALID',
      rationale: 'original trade thesis invalidated by continuing market evidence',
    };
  }
  if (
    facts.thesis === 'WEAKENED' &&
    mae < 0 &&
    Math.abs(mae) > Math.max(Math.abs(target) * 2, 1e-9) &&
    net < 0
  ) {
    return {
      action: 'CLOSE_THESIS_INVALID',
      rationale: `thesis weakened with MAE ${facts.maxAdverseExcursion} beyond 2× target and net ${facts.netPnl} negative`,
    };
  }

  // Protective limits: margin/exposure headroom gone, or spread blown out
  // (exit costs exploding while thesis weak) — protective close.
  if (!facts.riskHeadroomOk) {
    return {
      action: 'CLOSE_PROTECTIVE_LIMIT',
      rationale: 'account margin/exposure headroom deteriorated',
    };
  }
  if (facts.spreadRatio > 3 && facts.thesis !== 'STILL_VALID') {
    return {
      action: 'CLOSE_PROTECTIVE_LIMIT',
      rationale: `spread expansion ${facts.spreadRatio.toFixed(2)}× with ${facts.thesis.toLowerCase()} thesis`,
    };
  }

  // Bounded monitoring (B1): hard timeout.
  if (ageSec >= limits.maxRecoverySeconds) {
    return {
      action: 'CLOSE_RECOVERY_TIMEOUT',
      rationale: `recovery monitoring exceeded ${limits.maxRecoverySeconds}s bound (position age ${Math.round((nowMs - facts.openedAtMs) / 1000)}s)`,
    };
  }

  return {
    action: 'CONTINUE_MONITORING',
    rationale: `thesis ${facts.thesis.toLowerCase()}, net ${facts.netPnl}, MAE ${facts.maxAdverseExcursion}, ${Math.round(ageSec)}s/${limits.maxRecoverySeconds}s bound`,
  };
}
