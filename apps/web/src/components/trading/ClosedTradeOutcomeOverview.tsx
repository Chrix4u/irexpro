type OutcomeCounts = {
  totalTrades: number;
  wins: number;
  losses: number;
  flats: number;
  unresolvedPnlCount: number;
};

export function outcomeSegments(summary: OutcomeCounts | null) {
  if (!summary) return null;
  const { totalTrades, wins, losses, flats, unresolvedPnlCount } = summary;
  if (![totalTrades, wins, losses, flats, unresolvedPnlCount].every(
    value => Number.isSafeInteger(value) && value >= 0
  ) || wins + losses + flats + unresolvedPnlCount !== totalTrades) return null;
  return [
    { key: "win", label: "Gross profit", count: wins },
    { key: "loss", label: "Gross loss", count: losses },
    { key: "flat", label: "Gross flat", count: flats },
    { key: "pending", label: "Settlement pending", count: unresolvedPnlCount },
  ];
}

/** Full filtered report counts, never a page-local or projected performance measure. */
export function ClosedTradeOutcomeOverview({ summary }: { summary: OutcomeCounts | null }) {
  const segments = outcomeSegments(summary);
  return (
    <section className="history-outcome-overview" aria-labelledby="history-outcome-title">
      <header>
        <div>
          <h2 id="history-outcome-title">Trade outcome overview</h2>
          <p>All filtered closed records · gross P&amp;L classification</p>
        </div>
        {segments && <strong>{summary?.totalTrades} trades</strong>}
      </header>
      {!segments ? <p role="status">Outcome counts are not verified.</p>
        : summary?.totalTrades === 0 ? <p role="status">No closed trades match the selected filters.</p>
        : (
          <>
            <div className="history-outcome-overview__bar" aria-hidden="true">
              {segments.map(item => <span key={item.key} data-outcome={item.key}
                style={{ flexGrow: item.count }} />)}
            </div>
            <div className="history-outcome-overview__legend">
              {segments.map(item => (
                <div key={item.key}>
                  <span data-outcome={item.key} className="history-outcome-overview__dot" aria-hidden="true" />
                  <span>{item.label}</span>
                  <strong>{item.count}</strong>
                </div>
              ))}
            </div>
            <p>Trade counts, not net profitability, account equity or a forecast. Net results after costs are reported below.</p>
          </>
        )}
    </section>
  );
}
