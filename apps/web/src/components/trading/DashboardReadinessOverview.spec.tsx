import { render, screen } from '@testing-library/react';
import type { OnboardingStatus } from '@irexpro/types';
import { DashboardReadinessOverview, dashboardReadiness } from './DashboardReadinessOverview';

const complete: OnboardingStatus = {
  profileCompleted: true, eligibilityCompleted: true, riskProfileCompleted: true,
  brokerConnected: true, brokerConnectionStatus: 'CONNECTED', canStartTrading: true,
  missingSteps: [], nextStep: 'READY',
};

describe('dashboard setup summary', () => {
  it('counts the three visible server-reported setup steps', () => {
    expect(dashboardReadiness(complete, false)).toEqual({ label: 'Trading setup ready', tone: 'success', completed: 3 });
    const partial: OnboardingStatus = { ...complete, brokerConnected: false, canStartTrading: false, missingSteps: ['BROKER_CONNECTION'], nextStep: 'BROKER_CONNECTION' };
    expect(dashboardReadiness(partial, false).completed).toBe(2);
    render(<DashboardReadinessOverview status={partial} loading={false} />);
    expect(screen.getByText('2 of 3 required setup steps complete.')).toBeTruthy();
    expect(screen.getByText('Pending')).toBeTruthy();
  });
  it('does not infer a trading session from completed setup', () => {
    render(<DashboardReadinessOverview status={complete} loading={false} />);
    expect(screen.getByText(/not proof of an active trading session/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('does not convert unavailable or pending data to zero completion', () => {
    expect(dashboardReadiness(null, false).completed).toBeNull();
    expect(dashboardReadiness(complete, true).completed).toBeNull();
    render(<DashboardReadinessOverview status={null} loading={false} />);
    expect(screen.getByText('Setup status unavailable')).toBeTruthy();
    expect(screen.queryByText('0 of 3 required setup steps complete.')).toBeNull();
  });
  it('does not promote contradictory or malformed setup data', () => {
    expect(dashboardReadiness({ ...complete, brokerConnected: false }, false).label).toBe('Setup status inconsistent');
    expect(dashboardReadiness({ ...complete, profileCompleted: undefined } as unknown as OnboardingStatus, false).completed).toBeNull();
  });
  it('does not infer authorization from three completed steps alone', () => {
    expect(dashboardReadiness({ ...complete, canStartTrading: false }, false)).toEqual({ label: 'Setup in progress', tone: 'info', completed: 3 });
  });
});

describe('first-time user help', () => {
  it('makes the user guide accessible even before setup is complete', () => {
    const partial = { ...complete, brokerConnected: false, canStartTrading: false, nextStep: 'BROKER_CONNECTION' as const };
    render(<DashboardReadinessOverview status={partial} loading={false} />);
    const guide = screen.getByRole('link', { name: /read the user guide/i });
    expect(guide.getAttribute('href')).toBe('/help');
    expect(screen.getByText(/practice with a paper or demo account/i)).toBeTruthy();
  });
  it('keeps help visible when setup status is unavailable', () => {
    render(<DashboardReadinessOverview status={null} loading={false} />);
    expect(screen.getByRole('link', { name: /read the user guide/i }).getAttribute('href')).toBe('/help');
  });
});
