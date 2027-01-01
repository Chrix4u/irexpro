import Link from 'next/link';
import type { OnboardingStatus } from '@irexpro/types';

export function dashboardReadiness(status: OnboardingStatus | null, loading: boolean) {
  if (loading) return { label: 'Checking setup', tone: 'neutral' as const, completed: null };
  if (!status || [status.profileCompleted, status.eligibilityCompleted, status.brokerConnected, status.canStartTrading].some(value => typeof value !== 'boolean')) {
    return { label: 'Setup status unavailable', tone: 'neutral' as const, completed: null };
  }
  const completed = [status.profileCompleted, status.eligibilityCompleted, status.brokerConnected].filter(Boolean).length;
  if (status.canStartTrading && completed !== 3) {
    return { label: 'Setup status inconsistent', tone: 'neutral' as const, completed: null };
  }
  return {
    label: status.canStartTrading ? 'Trading setup ready' : 'Setup in progress',
    tone: status.canStartTrading ? 'success' as const : 'info' as const,
    completed,
  };
}

export function DashboardReadinessOverview({ status, loading }: {
  status: OnboardingStatus | null;
  loading: boolean;
}) {
  const readiness = dashboardReadiness(status, loading);
  const steps = [
    { label: 'Profile', complete: status?.profileCompleted },
    { label: 'Disclosures', complete: status?.eligibilityCompleted },
    { label: 'Broker connection', complete: status?.brokerConnected },
  ];
  return (
    <section className="dashboard-setup-summary" aria-labelledby="dashboard-setup-heading">
      <div className="dashboard-setup-summary__header">
        <div className="dashboard-setup-summary__ring" data-tone={readiness.tone} aria-hidden="true"
          style={{ background: `conic-gradient(var(--setup-ring-fill) ${(readiness.completed ?? 0) / 3 * 360}deg, #34465e 0deg)` }}>
          <span>{readiness.completed === null ? '—' : `${readiness.completed}/3`}</span>
        </div>
        <div>
          <p className="dashboard-setup-summary__eyebrow">ACCOUNT SETUP</p>
          <h2 id="dashboard-setup-heading">{readiness.label}</h2>
          <p>{readiness.completed === null ? 'Setup progress is not available.' : `${readiness.completed} of 3 required setup steps complete.`}</p>
        </div>
      </div>
      <div className="dashboard-setup-summary__steps">
        {steps.map(step => (
          <div key={step.label}>
            <span>{step.label}</span>
            <strong data-complete={readiness.completed !== null && step.complete === true}>
              {readiness.completed === null ? 'Unavailable' : step.complete ? 'Complete' : 'Pending'}
            </strong>
          </div>
        ))}
      </div>
      <div className="dashboard-setup-summary__help">
        <div>
          <strong>New to iRexPro?</strong>
          <p>Learn the setup process, understand the AI Trading controls, and practice with a paper or demo account before considering real-money trading.</p>
        </div>
        <Link href="/help" className="dashboard-setup-summary__help-link">Read the user guide <span aria-hidden="true">→</span></Link>
      </div>
      <p className="dashboard-setup-summary__note">Setup completion is not proof of an active trading session or approval to place LIVE orders.</p>
    </section>
  );
}
