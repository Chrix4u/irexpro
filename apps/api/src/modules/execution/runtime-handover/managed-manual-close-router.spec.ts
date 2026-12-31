import { randomUUID } from 'node:crypto';
import { ManagedManualCloseRouter } from './managed-manual-close-router';
import {
  RuntimeOrderAdmissionError,
  type OrderRuntimeOperationService,
} from './order-runtime-operation.service';
import type { AccountRuntimeWorkerDirectory } from './account-runtime-worker-directory';
const user = randomUUID(),
  trade = randomUUID(),
  connection = randomUUID(),
  worker = randomUUID(),
  other = randomUUID();
const identity = { instanceId: worker, sourceSha: 'b'.repeat(40) };
const destination = { ...identity, generation: 7 };
function fixture() {
  const db = { query: jest.fn().mockResolvedValue([{ broker_connection_id: connection }]) };
  const directory = { identity, route: jest.fn().mockResolvedValue(destination) };
  const operations = {
    withRoutedAccountWork: jest.fn().mockImplementation(async (_id, _generation, run) => run()),
  };
  const close = jest.fn().mockResolvedValue({ id: trade });
  const forward = jest.fn().mockResolvedValue({ id: trade });
  const router = new ManagedManualCloseRouter(
    db,
    directory as unknown as AccountRuntimeWorkerDirectory,
    operations as unknown as OrderRuntimeOperationService,
    close,
    forward,
  );
  return { router, db, directory, operations, close, forward };
}
describe('managed manual close routing', () => {
  it('resolves the authenticated owner trade, pins the route generation, calls the established close exactly once', async () => {
    const f = fixture();
    expect(await f.router.closeOwnedTrade(user, trade)).toEqual({ id: trade });
    expect(f.db.query).toHaveBeenCalledWith(expect.stringContaining('t.user_id=$2'), [trade, user]);
    expect(f.directory.route).toHaveBeenCalledWith(user, connection);
    expect(f.operations.withRoutedAccountWork).toHaveBeenCalledWith(
      connection,
      7,
      expect.any(Function),
    );
    expect(f.close).toHaveBeenCalledWith(trade, user);
    expect(f.forward).not.toHaveBeenCalled();
  });
  it('rechecks AI provenance at ingress and receiving owner for bulk close commands', async () => {
    const f = fixture();
    f.db.query
      .mockResolvedValueOnce([{ broker_connection_id: connection }])
      .mockResolvedValueOnce([]);
    await expect(f.router.closeOwnedTrade(user, trade, true)).rejects.toThrow();
    expect(
      f.db.query.mock.calls.every((c) => String(c[0]).includes('t.trading_session_id IS NOT NULL')),
    ).toBe(true);
    expect(f.close).not.toHaveBeenCalled();
    expect(f.operations.withRoutedAccountWork).not.toHaveBeenCalled();
  });
  it('routes away from the local process only by directory identity, and never retries unknown results', async () => {
    const f = fixture();
    const remote = { ...destination, instanceId: other };
    f.directory.route.mockResolvedValue(remote);
    f.forward.mockRejectedValue(new Error('uncertain dispatch'));
    await expect(f.router.closeOwnedTrade(user, trade)).rejects.toThrow('uncertain dispatch');
    expect(f.forward).toHaveBeenCalledTimes(1);
    expect(f.forward).toHaveBeenCalledWith(remote, {
      userId: user,
      tradeId: trade,
      connectionId: connection,
      destination: remote,
    });
    expect(f.close).not.toHaveBeenCalled();
  });
  it('rejects unowned or unknown routes before dispatch', async () => {
    const f = fixture();
    f.db.query.mockResolvedValueOnce([]);
    await expect(f.router.closeOwnedTrade(user, trade)).rejects.toThrow();
    f.directory.route.mockResolvedValue(null);
    await expect(f.router.closeOwnedTrade(user, trade)).rejects.toThrow();
    expect(f.forward).not.toHaveBeenCalled();
    expect(f.close).not.toHaveBeenCalled();
  });
  it('receiving process rechecks exact identity, authenticated trade-to-account binding and stamped generation', async () => {
    const f = fixture();
    const command = { userId: user, tradeId: trade, connectionId: connection, destination };
    await expect(
      f.router.acceptTrusted({ ...command, destination: { ...destination, instanceId: other } }),
    ).rejects.toThrow();
    await expect(
      f.router.acceptTrusted({ ...command, connectionId: randomUUID() }),
    ).rejects.toThrow();
    f.operations.withRoutedAccountWork.mockRejectedValue(new RuntimeOrderAdmissionError());
    await expect(f.router.acceptTrusted(command)).rejects.toThrow();
    expect(f.close).not.toHaveBeenCalled();
    expect(f.forward).not.toHaveBeenCalled();
  });
});
