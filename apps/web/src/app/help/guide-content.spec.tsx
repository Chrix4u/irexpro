import { fireEvent, render, screen } from '@testing-library/react';
import { GuideContent } from './guide-content';

describe('iRexPro user guide', () => {
  it('covers the account, trading, risk, reports and security workflows', () => {
    render(<GuideContent />);
    for (const title of [
      'Create and verify your account',
      'Connect a broker account',
      'Start with a practice session',
      'Manage an AI trading session',
      'Read your AI Trading screen',
      'Risk settings and daily-loss protection',
      'Lot sizing, margin and account limits',
      'Positions, orders and reporting',
      'Portfolio and advanced controls',
      'Fees and payments',
      'Security and troubleshooting',
    ]) {
      expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    }
    expect(screen.getAllByText(/Stopping requests closure of AI-opened positions/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/never guarantees a profit/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/does not resume an already paused session/i)).toBeTruthy();
  });

  it('keeps the guide introduction compact and contextual risk guidance available', () => {
    render(<GuideContent />);
    const headline = screen.getByRole('heading', { name: 'Help & guides' });
    const hero = headline.closest('header');
    expect(hero).not.toBeNull();
    expect(hero?.textContent).not.toContain('Start with practice funds.');
    expect(hero?.textContent).not.toContain('Automated forex trading involves risk and never guarantees a profit.');
    expect(hero?.textContent).not.toContain('LIVE can lose real money.');
    expect(hero?.textContent).not.toContain('This guide describes app controls and does not recommend real-money trades or risk settings.');
    expect(screen.getByText(/LIVE uses real funds at a broker. Losses are possible./i)).toBeTruthy();
    expect(screen.getByText(/iRexPro never guarantees a profit/i)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toBe('11 guide topics');
  });

  it('filters across topic contents and handles no matches and clearing', () => {
    render(<GuideContent />);
    const search = screen.getByRole('searchbox', { name: 'Search the guide' });
    fireEvent.change(search, { target: { value: 'settlement pending' } });
    expect(screen.getByRole('heading', { name: 'Positions, orders and reporting' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Fees and payments' })).toBeNull();
    fireEvent.change(search, { target: { value: 'zzzzzzzzzz' } });
    expect(screen.getByRole('status').textContent).toContain('0 matching topics');
    expect(screen.getByText('No topics match your search.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('heading', { name: 'Create and verify your account' })).toBeTruthy();
  });

  it('links support topics to actual application destinations', () => {
    render(<GuideContent />);
    expect(screen.getAllByRole('link', { name: 'Open AI Trading' }).some(link => link.getAttribute('href') === '/trade')).toBe(true);
    expect(screen.getByRole('link', { name: 'Open Reports' }).getAttribute('href')).toBe('/trade/history');
    expect(screen.getByRole('link', { name: 'Open Broker Account' }).getAttribute('href')).toBe('/onboarding/broker');
  });
});
