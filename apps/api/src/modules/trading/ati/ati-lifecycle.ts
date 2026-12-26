/**
 * IREX-ATI-001 §8 — Unified trading decision lifecycle (15 states).
 *
 * OPPORTUNITY_DETECTED → STRATEGY_SELECTED → POSITION_OPEN →
 * (PROFIT_ACCUMULATING | TREND_CONTINUATION | NORMAL_PULLBACK |
 *  MOMENTUM_WEAKENING | PROFIT_HARVEST_RECOMMENDED | REVERSAL_RISK) →
 * CLOSE_RECOMMENDED → CLOSE_EXECUTING → POSITION_RECONCILED →
 * (COUNTER_ENTRY_EVALUATION | REENTRY_EVALUATION) → POSITION_CLOSED
 *
 * Guarantees (§8):
 *  - DETERMINISTIC transitions: the transition table below is exhaustive;
 *    illegal transitions are refused (returned, never thrown — evidence rows
 *    carry the refusal).
 *  - PERSISTENCE + RESTART RECOVERY: the snapshot is a plain JSON object the
 *    orchestrator persists with its evidence; after a restart the lifecycle
 *    re-seeds from the persisted snapshot (or rebuilds POSITION_OPEN from
 *    broker state — seedFromBroker()). Nothing lives only in memory.
 *  - IDEMPOTENCY: each transition carries the stateId of the tick that
 *    produced it; re-processing the same tick is a no-op.
 *  - CONCURRENCY PROTECTION: transitions are applied under the caller's
 *    per-position lock (the APG execution-safety pattern); the snapshot is
 *    treated as immutable (copy-on-write via withTransition()).
 */
import {
  ATI_LIFECYCLE_STATES,
  AtiLifecycleSnapshot,
  AtiLifecycleState,
  AtiLifecycleTransition,
} from './ati-contracts';

/** Exhaustive legal transition table (§8 state machine). */
export const ATI_LIFECYCLE_TRANSITIONS: Readonly<
  Record<AtiLifecycleState, readonly AtiLifecycleState[]>
> = {
  OPPORTUNITY_DETECTED: ['STRATEGY_SELECTED'],
  STRATEGY_SELECTED: ['POSITION_OPEN'],
  POSITION_OPEN: [
    'PROFIT_ACCUMULATING',
    'NORMAL_PULLBACK',
    'MOMENTUM_WEAKENING',
    'CLOSE_RECOMMENDED',
  ],
  PROFIT_ACCUMULATING: [
    'TREND_CONTINUATION',
    'NORMAL_PULLBACK',
    'MOMENTUM_WEAKENING',
    'PROFIT_HARVEST_RECOMMENDED',
    'REVERSAL_RISK',
    'CLOSE_RECOMMENDED',
    'PROFIT_ACCUMULATING', // self: no news this tick
  ],
  TREND_CONTINUATION: [
    'PROFIT_ACCUMULATING',
    'NORMAL_PULLBACK',
    'MOMENTUM_WEAKENING',
    'PROFIT_HARVEST_RECOMMENDED',
    'REVERSAL_RISK',
    'CLOSE_RECOMMENDED',
    'TREND_CONTINUATION',
  ],
  NORMAL_PULLBACK: [
    'TREND_CONTINUATION',
    'PROFIT_ACCUMULATING',
    'MOMENTUM_WEAKENING',
    'PROFIT_HARVEST_RECOMMENDED',
    'REVERSAL_RISK',
    'CLOSE_RECOMMENDED',
    'NORMAL_PULLBACK',
  ],
  MOMENTUM_WEAKENING: [
    'PROFIT_HARVEST_RECOMMENDED',
    'REVERSAL_RISK',
    'CLOSE_RECOMMENDED',
    'NORMAL_PULLBACK',
    'TREND_CONTINUATION',
    'MOMENTUM_WEAKENING',
  ],
  PROFIT_HARVEST_RECOMMENDED: [
    'CLOSE_RECOMMENDED',
    'PROFIT_ACCUMULATING',
    'TREND_CONTINUATION',
    'PROFIT_HARVEST_RECOMMENDED',
  ],
  REVERSAL_RISK: [
    'CLOSE_RECOMMENDED',
    'PROFIT_HARVEST_RECOMMENDED',
    'NORMAL_PULLBACK',
    'REVERSAL_RISK',
  ],
  CLOSE_RECOMMENDED: [
    'CLOSE_EXECUTING',
    'PROFIT_ACCUMULATING',
    'REVERSAL_RISK',
    'CLOSE_RECOMMENDED',
  ],
  CLOSE_EXECUTING: ['POSITION_RECONCILED', 'CLOSE_EXECUTING'],
  POSITION_RECONCILED: ['COUNTER_ENTRY_EVALUATION', 'REENTRY_EVALUATION', 'POSITION_CLOSED'],
  COUNTER_ENTRY_EVALUATION: ['POSITION_CLOSED'],
  REENTRY_EVALUATION: ['POSITION_CLOSED'],
  POSITION_CLOSED: [],
};

export function isLegalTransition(from: AtiLifecycleState, to: AtiLifecycleState): boolean {
  return ATI_LIFECYCLE_TRANSITIONS[from]?.includes(to) ?? false;
}

export function newAtiLifecycle(
  positionId: string,
  nowISO: string,
  stateId: string,
): AtiLifecycleSnapshot {
  return {
    positionId,
    state: 'OPPORTUNITY_DETECTED',
    enteredAtISO: nowISO,
    stateId,
    transitions: [],
    activeFamily: null,
    restartRecoverable: true,
  };
}

/** Restart re-seed: rebuild the open-position state from broker truth. */
export function seedFromBroker(
  positionId: string,
  nowISO: string,
  stateId: string,
  activeFamily: AtiLifecycleSnapshot['activeFamily'],
): AtiLifecycleSnapshot {
  return {
    positionId,
    state: 'POSITION_OPEN',
    enteredAtISO: nowISO,
    stateId,
    transitions: [
      {
        from: 'OPPORTUNITY_DETECTED',
        to: 'POSITION_OPEN',
        atISO: nowISO,
        reason: 'SEED_FROM_BROKER_RESTART',
        stateId,
      },
    ],
    activeFamily,
    restartRecoverable: true,
  };
}

/**
 * Immutably apply a transition. Illegal transitions and replayed stateIds
 * return the snapshot unchanged plus a refusal (never throws — the caller
 * records the refusal as evidence).
 */
export function withTransition(
  snapshot: AtiLifecycleSnapshot,
  to: AtiLifecycleState,
  nowISO: string,
  stateId: string,
  reason: string,
): { snapshot: AtiLifecycleSnapshot; applied: boolean; refusal: string | null } {
  if (snapshot.stateId === stateId) {
    return { snapshot, applied: false, refusal: 'DUPLICATE_STATE_ID' };
  }
  if (snapshot.state === to) {
    // Same-state tick: idempotent no-op (not a transition).
    return { snapshot: { ...snapshot, stateId }, applied: false, refusal: null };
  }
  if (!isLegalTransition(snapshot.state, to)) {
    return { snapshot, applied: false, refusal: `ILLEGAL_TRANSITION_${snapshot.state}_${to}` };
  }
  const transition: AtiLifecycleTransition = {
    from: snapshot.state,
    to,
    atISO: nowISO,
    reason,
    stateId,
  };
  return {
    snapshot: {
      ...snapshot,
      state: to,
      stateId,
      transitions: [...snapshot.transitions, transition].slice(-64), // bounded memory
    },
    applied: true,
    refusal: null,
  };
}

/** Terminal check (idempotent completion / concurrency guard). */
export function isTerminal(snapshot: AtiLifecycleSnapshot): boolean {
  return snapshot.state === 'POSITION_CLOSED';
}

/** All states validation helper (defensive load-time check). */
export function validateTransitionTable(): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const state of ATI_LIFECYCLE_STATES) {
    if (!ATI_LIFECYCLE_TRANSITIONS[state]) {
      problems.push(`missing outgoing edges: ${state}`);
    }
  }
  const states = new Set<string>(ATI_LIFECYCLE_STATES);
  for (const [from, tos] of Object.entries(ATI_LIFECYCLE_TRANSITIONS)) {
    if (!states.has(from)) problems.push(`unknown from-state: ${from}`);
    for (const to of tos) {
      if (!states.has(to)) problems.push(`unknown to-state: ${to} (from ${from})`);
    }
  }
  return { ok: problems.length === 0, problems };
}
