/**
 * IREX-SPH-001 assignment 6 — single exit arbitration.
 *
 * STATUS (PR #1104 review finding 6): FUTURE RESEARCH ONLY. This pure
 * function is NOT a runtime arbiter, is not referenced by any runtime
 * service, and confers no cross-policy arbitration capability on the
 * deployed system. Cross-policy arbitration becomes operational only after
 * a separate, independently qualified and reviewed integration.
 *
 * Pure, deterministic arbitration over independent SHADOW exit-policy
 * recommendations for ONE position at ONE decision minute. Purpose: when
 * several protective policies (SPH, the deployed profit-lock ladder, F6B
 * research trails, ATI families, ...) are qualified and composed later, the
 * runtime must dispatch AT MOST ONE exit per position — never a duplicate
 * close, never contradictory actions (e.g. a full close racing a partial).
 *
 * Research semantics (mirrored by scripts/apg/sph001-replay.py `arbitrate`):
 *   1. EARLIEST SIGNAL WINS. The first policy to recommend an exit is the
 *      one that executes; later recommendations are suppressed as
 *      already-covered. (In replay this is min(signalMinute).)
 *   2. Same-instant ties are broken by the HIGHER protected exit value
 *      (more protective of realized profit), then by a fixed a-priori
 *      priority rank — never by arrival order, jitter or load.
 *   3. Partial-harvest recommendations never outrank a full exit at the same
 *      instant (a full close subsumes a partial), and two partials collapse
 *      into the larger fraction.
 *   4. The arbiter emits at most ONE recommendation plus an audit trail of
 *      suppressed candidates. It has NO execution delegate: callers remain
 *      responsible for any (SHADOW-only) persistence, and nothing here can
 *      place, amend or close anything.
 */

export type SphExitAction = 'CLOSE_FULL' | 'CLOSE_PARTIAL' | 'TIGHTEN_STOP';

export interface ExitCandidate {
  policy: string;
  action: SphExitAction;
  /** Decision instant (ms). Candidates from the same loop tick share it. */
  signalAtMs: number;
  /** Protected exit value in R (higher = more protective); null if unknown. */
  protectedR: number | null;
  /** Fraction for CLOSE_PARTIAL (0..1); ignored otherwise. */
  fraction?: number | null;
  reason: string;
}

export interface ArbitratedExit {
  action: SphExitAction;
  policy: string;
  reason: string;
  signalAtMs: number;
  fraction: number | null;
  suppressed: Array<{ policy: string; action: SphExitAction; reason: string }>;
  contradictoryPrevented: number;
}

/** Fixed a-priori rank (lower = higher priority) for same-instant ties. */
const RANK = ['SPH', 'A', 'ATI', 'F6B', 'C15', 'C15R', 'F3B'];

function rankOf(policy: string): number {
  const i = RANK.indexOf(policy);
  return i === -1 ? RANK.length : i;
}

function actionWeight(action: SphExitAction): number {
  // A full close subsumes every other action at the same instant.
  return action === 'CLOSE_FULL' ? 2 : action === 'CLOSE_PARTIAL' ? 1 : 0;
}

/**
 * Arbitrate candidates for one position at one decision minute. All
 * candidates are assumed to be current (same tick); earlier-vs-later is the
 * caller's concern (this function is invoked per tick, and a previously
 * arbitrated exit must never be re-offered — the caller enforces that by
 * not re-submitting after a terminal state).
 */
export function arbitrateExit(candidates: readonly ExitCandidate[]): ArbitratedExit | null {
  const valid = candidates.filter(
    (c) =>
      typeof c.policy === 'string' &&
      c.policy.length > 0 &&
      Number.isFinite(c.signalAtMs) &&
      ['CLOSE_FULL', 'CLOSE_PARTIAL', 'TIGHTEN_STOP'].includes(c.action),
  );
  if (valid.length === 0) return null;

  // Same-instant resolution: (1) action weight — full close first;
  // (2) higher protectedR (nulls rank last); (3) fixed rank; (4) stable
  // input order for full determinism.
  const ordered = [...valid].sort((a, b) => {
    const w = actionWeight(b.action) - actionWeight(a.action);
    if (w !== 0) return w;
    const pa = a.protectedR ?? -Infinity;
    const pb = b.protectedR ?? -Infinity;
    if (pa !== pb) return pb - pa;
    const r = rankOf(a.policy) - rankOf(b.policy);
    if (r !== 0) return r;
    return 0;
  });

  const winner = ordered[0];
  let fraction: number | null = null;
  if (winner.action === 'CLOSE_PARTIAL') {
    // Two partials collapse into the larger fraction (never two executions).
    fraction = Math.max(
      ...ordered
        .filter((c) => c.action === 'CLOSE_PARTIAL')
        .map((c) =>
          Number.isFinite(c.fraction) ? Math.min(1, Math.max(0, c.fraction as number)) : 0,
        ),
    );
  }
  const suppressed = ordered.slice(1).map((c) => ({
    policy: c.policy,
    action: c.action,
    reason: c.reason,
  }));
  // Contradictions prevented = every same-instant candidate that wanted a
  // different (non-subsumed) action: full-vs-partial and full-vs-tighten are
  // subsumed (single full close); two DIFFERENT non-full actions or any
  // duplicate full close beyond the first would have double-executed.
  const contradictoryPrevented = ordered
    .slice(1)
    .filter((c) => c.action !== winner.action || winner.action === 'CLOSE_FULL').length;

  return {
    action: winner.action,
    policy: winner.policy,
    reason: winner.reason,
    signalAtMs: winner.signalAtMs,
    fraction,
    suppressed,
    contradictoryPrevented,
  };
}
