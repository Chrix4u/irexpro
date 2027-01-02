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
 * lexicographically.
 *
 * Decision identity (architect-review P0-5 fix): the decision id is derived
 * from (tradeId, second) ONLY — never from the winning source. The previous
 * scheme hashed the winner into the id, so two competing sources raising in
 * the same second produced two DIFFERENT ids and both believed they owned
 * the authoritative close (duplicate-dispatch window). With a source-free
 * id there is exactly ONE decision row per (trade, second): the first
 * arbitration to persist owns the bucket, and every later raise in the same
 * bucket — regardless of its source — resolves to the SAME id and is
 * treated as an idempotent re-raise. Priority upgrades between competing
 * sources are coordinated durably by the close-intent table (one
 * authoritative intent per trade, see exit-arbitration.service.ts), not by
 * minting a second decision id.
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
 * Stable arbitration decision id: SOURCE-FREE. Identical (trade, second)
 * buckets always produce the SAME id, so persisting the decision is
 * idempotent (unique index on trading.exit_arbitration_decisions.decision_id)
 * and a re-raise in the same bucket by ANY source is a no-op, never a
 * duplicate authoritative close.
 */
export function arbitrationDecisionId(tradeId: string, raisedAtMs: number): string {
  const bucketSecond = Math.floor(raisedAtMs / 1000);
  return createHash('sha256').update(`${tradeId}:${bucketSecond}`).digest('hex');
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
    decisionId: arbitrationDecisionId(tradeId, winner.raisedAtMs),
  };
}
