/**
 * IREX-APG-001 — ApgStatusPanel tests.
 */
import '@testing-library/jest-dom';
import { setAccessToken } from '@/lib/api';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ApgStatusPanel } from './ApgStatusPanel';

function mockFetch(body: unknown, ok = true) {
  const globalRef = globalThis as { fetch?: unknown };
  globalRef.fetch = jest.fn(async () => ({
    ok,
    status: ok ? 200 : 500,
    statusText: ok ? 'OK' : 'Internal Server Error',
    json: async () => body,
  }));
}

describe('ApgStatusPanel', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    setAccessToken('test-bearer');
  });

  afterEach(() => {
    jest.useRealTimers();
    setAccessToken(null);
    jest.restoreAllMocks();
  });

  test('renders SHADOW mode with evidence counts and no-execution note', async () => {
    mockFetch({
      operatingMode: 'SHADOW',
      liveReachable: false,
      evidence: { SHADOW: 142, DEMO_ACTIVE: 0 },
      models: [{ kind: 'recovery-probability', version: 'apg-recovery-baseline-v1', qualification: 'SHADOW' }],
    });
    render(<ApgStatusPanel brokerConnectionId="conn-1" />);
    expect(await screen.findByTestId('apg-status-mode')).toHaveTextContent('Shadow (observation only)');
    expect(screen.getByTestId('apg-status-evidence')).toHaveTextContent('SHADOW: 142');
    expect(screen.getByTestId('apg-status-models')).toHaveTextContent('apg-recovery-baseline-v1');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      `${process.env.NEXT_PUBLIC_API_BASE_URL}/trading/apg/status?brokerConnectionId=conn-1`,
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-bearer' }), cache: 'no-store' }),
    );
  });

  test('unavailability degrades honestly without claiming guardian failure', async () => {
    mockFetch({}, false);
    render(<ApgStatusPanel />);
    expect(await screen.findByTestId('apg-status-error')).toHaveTextContent('Status unavailable');
  });

  test.each([
    {},
    null,
    { operatingMode: 'SHADOW', liveReachable: false, evidence: {}, models: [null] },
  ])('contains an invalid successful status response (%j)', async (body) => {
    mockFetch(body);
    render(<><button>Start AI Trading</button><ApgStatusPanel /></>);
    expect(await screen.findByTestId('apg-status-error')).toHaveTextContent('Status unavailable');
    expect(screen.getByRole('button', { name: 'Start AI Trading' })).toBeEnabled();
    expect(screen.queryByTestId('apg-status-mode')).not.toBeInTheDocument();
  });

  test('never renders an execution surface for any mode', async () => {
    mockFetch({
      operatingMode: 'DEMO_ACTIVE',
      liveReachable: false,
      evidence: { SHADOW: 10, DEMO_ACTIVE: 3 },
      models: [],
    });
    render(<ApgStatusPanel />);
    await waitFor(() => expect(screen.getByTestId('apg-status-mode')).toHaveTextContent('DEMO active'));
    // Only a local explanation is interactive — never an execution surface.
    const help = screen.getByRole('button', { name: 'Explain Adaptive Profit Guardian' });
    expect(screen.getAllByRole('button')).toEqual([help]);
    const requestCount = (globalThis.fetch as jest.Mock).mock.calls.length;
    fireEvent.click(help);
    expect(screen.getByText(/Research and monitoring status do not guarantee profit/)).toBeVisible();
    expect(globalThis.fetch).toHaveBeenCalledTimes(requestCount);
  });
});
