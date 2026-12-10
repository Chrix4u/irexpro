import type { PortfolioAccountView, PortfolioAccountType } from "@irexpro/types/portfolio";

export type AccountViewFilter = "ALL" | PortfolioAccountType;

export function portfolioCoverage(accounts: readonly PortfolioAccountView[]) {
  return {
    total: accounts.length,
    live: accounts.filter(account => account.accountType === "LIVE").length,
    demo: accounts.filter(account => account.accountType === "DEMO").length,
    fresh: accounts.filter(account => account.snapshot?.freshness === "FRESH").length,
    stale: accounts.filter(account => account.snapshot?.freshness === "STALE").length,
    unavailable: accounts.filter(account => !account.snapshot ||
      (account.snapshot.freshness !== "FRESH" && account.snapshot.freshness !== "STALE")).length,
  };
}

export function filterPortfolioAccounts(accounts: readonly PortfolioAccountView[], filter: AccountViewFilter) {
  return filter === "ALL" ? accounts : accounts.filter(account => account.accountType === filter);
}

/** Presentation only. Counts describe the returned snapshot coverage, not trading readiness. */
export function PortfolioAccountOverview({ accounts, filter, onFilter }: {
  accounts: readonly PortfolioAccountView[];
  filter: AccountViewFilter;
  onFilter: (filter: AccountViewFilter) => void;
}) {
  const counts = portfolioCoverage(accounts);
  const metrics = [
    { label: "Broker accounts", count: counts.total, tone: "neutral" },
    { label: "Fresh snapshots", count: counts.fresh, tone: "fresh" },
    { label: "Stale snapshots", count: counts.stale, tone: "stale" },
    { label: "Unavailable", count: counts.unavailable, tone: "neutral" },
  ];
  const options: { value: AccountViewFilter; label: string; count: number }[] = [
    { value: "ALL", label: "All", count: counts.total },
    { value: "LIVE", label: "LIVE", count: counts.live },
    { value: "DEMO", label: "DEMO", count: counts.demo },
  ];
  return (
    <section className="portfolio-coverage" aria-labelledby="portfolio-coverage-title">
      <header>
        <h2 id="portfolio-coverage-title">Account overview</h2>
        <p>Broker-reported snapshot coverage. Freshness is not permission to trade.</p>
      </header>
      <div className="portfolio-coverage__metrics">
        {metrics.map(metric => (
          <article key={metric.label} data-tone={metric.tone}>
            <span>{metric.label}</span><strong>{metric.count}</strong>
          </article>
        ))}
      </div>
      <div className="portfolio-coverage__filters" role="group" aria-label="Filter broker accounts">
        {options.map(option => (
          <button type="button" key={option.value} aria-pressed={filter === option.value}
            onClick={() => onFilter(option.value)}>
            {option.label} <span>{option.count}</span>
          </button>
        ))}
      </div>
      <small>Financial amounts remain separate by account and currency.</small>
    </section>
  );
}
