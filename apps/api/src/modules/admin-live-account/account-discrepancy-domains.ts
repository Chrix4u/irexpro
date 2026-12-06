/**
 * Observation only, using already-loaded admin inventory. Missing, duplicate,
 * deleted, unsupported or conflicting owner identities remain unattributed.
 * No financial data or admission decision is generated.
 */
interface ConnectionIdentity {
  id: string;
  userId: string;
  accountType: string;
  deletedAt?: Date | null;
}
interface DiscrepancyIdentity {
  brokerConnectionId: string;
  userId: string;
}
export function countAccountDiscrepancyDomains(
  connections: readonly ConnectionIdentity[],
  discrepancies: readonly DiscrepancyIdentity[],
): { demo: number; live: number; unattributed: number } {
  const byId = new Map<string, ConnectionIdentity | null>();
  for (const connection of connections) {
    if (!connection.id) continue;
    byId.set(connection.id, byId.has(connection.id) ? null : connection);
  }
  const counts = { demo: 0, live: 0, unattributed: 0 };
  for (const discrepancy of discrepancies) {
    const owner = byId.get(discrepancy.brokerConnectionId);
    if (!owner || owner.deletedAt || !owner.userId ||
        owner.userId !== discrepancy.userId) {
      counts.unattributed++;
    } else if (owner.accountType === 'DEMO') {
      counts.demo++;
    } else if (owner.accountType === 'LIVE') {
      counts.live++;
    } else {
      counts.unattributed++;
    }
  }
  return counts;
}
