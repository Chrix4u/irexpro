import type { BrokerConnectionView } from '@irexpro/types';

type OverviewConnection = Pick<BrokerConnectionView, 'id' | 'userId' | 'brokerId' | 'accountType' | 'status'>;
type ConnectionCounts = { total: number; connected: number };

export function brokerConnectionCoverage(connections: readonly OverviewConnection[], ownerId: string) {
  const ids = new Set<string>();
  if (!ownerId || connections.some(connection => {
    if (connection.userId !== ownerId || !connection.id || ids.has(connection.id)) return true;
    ids.add(connection.id);
    return false;
  })) return null;

  const groups: Record<'LIVE' | 'DEMO' | 'PAPER' | 'UNKNOWN', ConnectionCounts> = {
    LIVE: { total: 0, connected: 0 },
    DEMO: { total: 0, connected: 0 },
    PAPER: { total: 0, connected: 0 },
    UNKNOWN: { total: 0, connected: 0 },
  };
  for (const connection of connections) {
    const group = connection.brokerId === 'paper-broker' ? 'PAPER'
      : connection.accountType === 'LIVE' ? 'LIVE'
      : connection.accountType === 'DEMO' ? 'DEMO' : 'UNKNOWN';
    groups[group].total++;
    if (connection.status === 'CONNECTED') groups[group].connected++;
  }
  return groups;
}

/** Read-only counts of connection records, not accounts, balances, or trade readiness. */
export function BrokerConnectionOverview({ connections, ownerId, loadedForUserId }: {
  connections: readonly OverviewConnection[];
  ownerId: string;
  loadedForUserId: string | null;
}) {
  const groups = loadedForUserId === ownerId ? brokerConnectionCoverage(connections, ownerId) : null;
  return (
    <section className="broker-overview" aria-labelledby="broker-overview-heading">
      <header>
        <span className="broker-overview__eyebrow">ACCOUNT ENVIRONMENTS</span>
        <h2 id="broker-overview-heading">Connection overview</h2>
        <p>LIVE, DEMO and simulated PAPER connections are reported separately.</p>
      </header>
      {groups ? (
        <div className="broker-overview__grid">
          {(['LIVE', 'DEMO', 'PAPER', 'UNKNOWN'] as const)
            .filter(group => group !== 'UNKNOWN' || groups.UNKNOWN.total > 0)
            .map(group => (
              <article className="broker-overview__tile" key={group} data-environment={group}>
                <span className="broker-overview__label">{group === 'UNKNOWN' ? 'Unclassified' : group}</span>
                <strong className="broker-overview__count">{groups[group].total}</strong>
                <span className="broker-overview__detail">Connection records</span>
                <span className="broker-overview__status">{groups[group].connected} connected</span>
              </article>
            ))}
        </div>
      ) : (
        <p className="broker-overview__unavailable">Connection summary unavailable for the current account.</p>
      )}
      <p className="broker-overview__note">Connection status is not authorization to trade or proof of an active trading session. Review the individual connection details below.</p>
    </section>
  );
}
