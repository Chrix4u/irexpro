import { render, screen, within } from '@testing-library/react';
import type { BrokerConnectionView } from '@irexpro/types';
import { BrokerConnectionOverview, brokerConnectionCoverage } from './BrokerConnectionOverview';

type Input = Pick<BrokerConnectionView, 'id' | 'userId' | 'brokerId' | 'accountType' | 'status'>;
const live: Input = { id: 'live', userId: 'owner', brokerId: 'ctrader', accountType: 'LIVE', status: 'CONNECTED' };
const demo: Input = { ...live, id: 'demo', accountType: 'DEMO', status: 'DISCONNECTED' };
const paper: Input = { ...demo, id: 'paper', brokerId: 'paper-broker', status: 'CONNECTED' };

describe('broker connection overview', () => {
  it('counts connection records and never treats paper as a demo broker', () => {
    expect(brokerConnectionCoverage([live, demo, paper], 'owner')).toEqual({
      LIVE: { total: 1, connected: 1 }, DEMO: { total: 1, connected: 0 },
      PAPER: { total: 1, connected: 1 }, UNKNOWN: { total: 0, connected: 0 },
    });
  });
  it('reports exact counts without implying execution authorization', () => {
    render(<BrokerConnectionOverview connections={[live, demo, paper]} ownerId="owner" loadedForUserId="owner" />);
    const region = screen.getByRole('region', { name: 'Connection overview' });
    expect(within(region).getByText('LIVE')).toBeTruthy();
    expect(within(region).getByText('DEMO')).toBeTruthy();
    expect(within(region).getByText('PAPER')).toBeTruthy();
    expect(within(region).getByText('0 connected')).toBeTruthy();
    expect(within(region).getByText(/not authorization to trade/)).toBeTruthy();
    expect(within(region).queryByRole('button')).toBeNull();
  });
  it('does not turn loading or failed data into zero counts', () => {
    render(<BrokerConnectionOverview connections={[]} ownerId="owner" loadedForUserId={null} />);
    expect(screen.getByText(/summary unavailable/)).toBeTruthy();
    expect(screen.queryByText('0 connected')).toBeNull();
  });
  it('does not render prior-user, mismatched-owner or duplicate data', () => {
    expect(brokerConnectionCoverage([live, live], 'owner')).toBeNull();
    expect(brokerConnectionCoverage([live, { ...demo, userId: 'other' }], 'owner')).toBeNull();
    const { rerender } = render(<BrokerConnectionOverview connections={[live]} ownerId="owner" loadedForUserId="owner" />);
    expect(screen.getByText('LIVE')).toBeTruthy();
    rerender(<BrokerConnectionOverview connections={[live]} ownerId="other" loadedForUserId="owner" />);
    expect(screen.queryByText('LIVE', { exact: true })).toBeNull();
    expect(screen.getByText(/summary unavailable/)).toBeTruthy();
    rerender(<BrokerConnectionOverview connections={[live]} ownerId="other" loadedForUserId="other" />);
    expect(screen.queryByText('LIVE', { exact: true })).toBeNull();
  });
  it('keeps empty successful results distinct from unknown payloads', () => {
    const empty = brokerConnectionCoverage([], 'owner')!;
    expect(empty.LIVE.total).toBe(0);
    expect(empty.DEMO.total).toBe(0);
    expect(empty.PAPER.total).toBe(0);
    const unknown = { ...demo, accountType: 'OTHER' } as unknown as Input;
    expect(brokerConnectionCoverage([unknown], 'owner')?.UNKNOWN.total).toBe(1);
  });
});
