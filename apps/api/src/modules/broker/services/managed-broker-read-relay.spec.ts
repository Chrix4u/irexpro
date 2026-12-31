import { randomUUID } from 'node:crypto';
import { ManagedBrokerReadRelay } from './managed-broker-read-relay';
describe('managed broker read relay', () => {
  const user = randomUUID(),
    account = randomUUID();
  const local = { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) };
  const owner = { instanceId: randomUUID(), sourceSha: 'b'.repeat(40), generation: 2 };
  const c = {
    id: account,
    userId: user,
    credentialGeneration: 3,
    status: 'CONNECTED',
    accountId: 'paper-account-001',
  };
  function init() {
    const db = { query: jest.fn() };
    const directory = { identity: local, route: jest.fn().mockResolvedValue(owner) };
    const broker = { findConnectionById: jest.fn().mockResolvedValue(c) };
    const module = { get: jest.fn().mockReturnValue(broker) };
    const relay = new ManagedBrokerReadRelay(
      db as never,
      module as never,
      directory as never,
      {} as never,
    );
    return { db, directory, broker, relay };
  }
  it('declines an unowned or stale route before inserting any request', async () => {
    const f = init();
    f.directory.route.mockResolvedValue(null);
    await expect(f.relay.request(c as never, owner, { kind: 'INSTRUMENTS' })).rejects.toThrow();
    expect(f.db.query).not.toHaveBeenCalled();
  });
  it('does not return cached response after route changes and removes transient request', async () => {
    const f = init();
    f.directory.route
      .mockResolvedValueOnce(owner)
      .mockResolvedValueOnce({ ...owner, generation: 3 });
    f.db.query
      .mockImplementationOnce(async (_sql, params) => [{ id: params[0] }])
      .mockResolvedValueOnce([{ state: 'DONE', result: [] }])
      .mockResolvedValueOnce([]);
    await expect(f.relay.request(c as never, owner, { kind: 'INSTRUMENTS' })).rejects.toThrow();
    expect(f.db.query.mock.calls[2][0]).toMatch(/^DELETE/);
    expect(f.broker.findConnectionById).not.toHaveBeenCalled();
  });
  it('returns projected economic data only for still-current credential/owner', async () => {
    const f = init();
    const price = {
      instrument: 'EURUSD',
      bid: '1',
      ask: '2',
      spread: '1',
      timestamp: '2026-12-30T00:00:00.000Z',
      apiKey: 'hidden',
    };
    f.db.query
      .mockImplementationOnce(async (_sql, params) => [{ id: params[0] }])
      .mockResolvedValueOnce([{ state: 'DONE', result: price }])
      .mockResolvedValueOnce([]);
    expect(
      await f.relay.request(c as never, owner, { kind: 'PRICE', instrument: 'EURUSD' }),
    ).toEqual({
      instrument: 'EURUSD',
      bid: '1',
      ask: '2',
      spread: '1',
      timestamp: new Date(price.timestamp),
    });
    expect(f.broker.findConnectionById).toHaveBeenCalledWith(account, user);
  });
});
