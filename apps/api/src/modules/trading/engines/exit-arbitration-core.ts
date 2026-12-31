/**
 * Exit arbitration — deterministic, single-winner exit coordination (§6.4).
 *
 * Competing exit candidates (protective stop, manual, recovery manager,
 * APG, engine harvest, take-profit) are resolved by FIXED priority so that
 * no trade can ever receive duplicate closing orders or conflicting
 * modifications from two sources:
 *
 *   1. PROTECTIVE_STOP_BREACH   — hard capital protection always wins
 *   2. MANUAL_OVERRIDE          — the human owner
 *   3. RECOVERY_MANAGER_PROTECTIVE — bounded recovery exit
 *   4. APG_PROTECTIVE           — qualified profit-protection policies
 *   5. ENGINE_HARVEST           — strategy net-profit target reached
 *   6. TAKE_PROFIT              — original TP order
 *
 * Ties inside one source (should not happen — sources are distinct) break
 * lexicographically; the decision id is stable per (trade, winner, second),
 * which makes repeated arbitration idempotent within one second bucket.
 */
import { createHash } from 'node:crypto';
import { EXIT_ARBITRATION_SOURCES, type ExitArbitrationSource } from './engine-contracts';

export interface ExitCandidate {
  source: ExitArbitrationSource;
  /** Epoch ms the candidate was produced (earliest wins inside equal priority). */
  raisedAtMs: number;
  /** Human-readable justification recorded in evidence. */
  rationale: string;
  /** Net-profit basis at raise time (executable price, costs, projection). */
  netProfitBasis?: Record<string, unknown>;
}

export interface ExitArbitrationResult {
  winner: ExitCandidate;
  suppressed: ExitCandidate[];
  decisionId: string;
}

const PRIORITY: readonly ExitArbitrationSource[] = EXIT_ARBITRATION_SOURCES;

export function sourcePriority(source: ExitArbitrationSource): number {
  const idx = PRIORITY.indexOf(source);
  if (idx < 0) throw new Error(`unknown exit arbitration source '${source}'`);
  return idx;
}

/**
 * Stable arbitration decision id: identical inputs within the same second
 * produce the SAME id, so persisting the decision is idempotent (unique
 * index on trading.exit_arbitration_decisions.decision_id) and a re-raise
 * in the same bucket is a no-op, not a duplicate order.
 */
export function arbitrationDecisionId(
  tradeId: string,
  winnerSource: ExitArbitrationSource,
  raisedAtMs: number,
): string {
  const bucketSecond = Math.floor(raisedAtMs / 1000);
  return createHash('sha256').update(`${tradeId}:${winnerSource}:${bucketSecond}`).digest('hex');
}

export function arbitrateExits(
  tradeId: string,
  candidates: ExitCandidate[],
): ExitArbitrationResult {
  if (candidates.length === 0) throw new Error('arbitrateExits requires at least one candidate');
  const sorted = [...candidates].sort((a, b) => {
    const p = sourcePriority(a.source) - sourcePriority(b.source);
    if (p !== 0) return p;
    if (a.raisedAtMs !== b.raisedAtMs) return a.raisedAtMs - b.raisedAtMs;
    return a.source < b.source ? -1 : a.source > b.source ? 1 : 0;
  });
  const [winner, ...suppressed] = sorted;
  return {
    winner,
    suppressed,
    decisionId: arbitrationDecisionId(tradeId, winner.source, winner.raisedAtMs),
  };
}
