import { render, screen } from '@testing-library/react';
import WorkspaceSidebar, { workspaceRouteTitle } from './workspace-sidebar';

describe('workspace report navigation', () => {
  it('exposes Reports as the active desktop destination for closed-trade reporting', () => {
    render(
      <WorkspaceSidebar
        user={{ email: 'trader@example.com' }}
        onLogout={jest.fn()}
        activeRoute="/trade/history"
      />,
    );

    const reports = screen.getByRole('link', { name: 'Reports' });
    expect(reports.getAttribute('href')).toBe('/trade/history');
    expect(reports.classList.contains('active')).toBe(true);
    expect(reports.getAttribute('aria-current')).toBe('page');
    expect(workspaceRouteTitle('/trade/history')).toBe('Reports');
  });
});

describe('help navigation', () => {
  it('exposes Help & guides and keeps it active on the help route', () => {
    render(<WorkspaceSidebar user={{ email: 'trader@example.com' }} onLogout={jest.fn()} activeRoute="/help" />);
    const help = screen.getByRole('link', { name: 'Help & guides' });
    expect(help.getAttribute('href')).toBe('/help');
    expect(help.getAttribute('aria-current')).toBe('page');
    expect(workspaceRouteTitle('/help')).toBe('Help & guides');
  });
});
