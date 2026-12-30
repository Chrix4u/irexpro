import { randomUUID } from 'crypto';
import { RuntimeMutationGuard } from './runtime-mutation-guard';
import { ProviderDispatchCertainty } from '../../broker/interfaces/provider-dispatch-certainty';

const account = randomUUID(),
  worker = randomUUID(),
  other = randomUUID(),
  operation = randomUUID();
const permit = { connectionId: account, generation: 1, operationId: operation };
const closeIdentity = {
  connectionId: account,
  providerAccountId: 'fixture',
  accountMode: 'LIVE',
  positionId: 'position',
  instrument: 'EURUSD',
  direction: 'BUY',
  lotSize: '0.05',
};
const denied = { dispatchCertainty: ProviderDispatchCertainty.DEFINITELY_NOT_SENT };

describe('runtime mutation guard', () => {
  const make = () => {
    let allowed = true;
    const query = jest.fn(async (_sql: string, _parameters: unknown[]) => [{ result: allowed }]);
    return {
      guard: new RuntimeMutationGuard(worker, { query }),
      query,
      disable: () => {
        allowed = false;
      },
    };
  };
  it('denies unscoped, absent and cross-account authority without invoking broker', async () => {
    const { guard, query } = make();
    const dispatch = jest.fn();
    await expect(
      guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
    ).rejects.toMatchObject(denied);
    await expect(
      guard.authorize(null, 'closeOrder', ['position', '0.05', closeIdentity]),
    ).rejects.toMatchObject(denied);
    await guard.withPermit(permit, async () => {
      await expect(
        guard.authorize(other, 'closeOrder', ['position', '0.05', closeIdentity]),
      ).rejects.toMatchObject(denied);
    });
    expect(query).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
  it('checks persisted owner, generation, account, and operation before every mutation', async () => {
    const { guard, query, disable } = make();
    await guard.withPermit(permit, async () => {
      await expect(
        guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
      ).resolves.toBeUndefined();
      expect(query.mock.calls[0]).toEqual([
        expect.stringContaining('claim_bound_order_runtime_dispatch'),
        [account, worker, 1, operation, 'closeOrder', expect.any(String)],
      ]);
      expect(JSON.parse(query.mock.calls[0][1][5] as string)).toEqual(closeIdentity);
      disable();
      await expect(
        guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
      ).rejects.toMatchObject(denied);
    });
    await expect(
      guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
    ).rejects.toMatchObject(denied);
  });
  it('refuses unbound mutation methods and implicit close volume before DB admission', async () => {
    const { guard, query } = make();
    await guard.withPermit(permit, async () => {
      await expect(guard.authorize(account, 'modifyOrder', ['position', {}])).rejects.toMatchObject(
        denied,
      );
      await expect(guard.authorize(account, 'closeAllOrders', [])).rejects.toMatchObject(denied);
      await expect(guard.authorize(account, 'closeOrder', ['position'])).rejects.toMatchObject(
        denied,
      );
      await expect(guard.authorize(account, 'placeOrder', [{}])).rejects.toMatchObject(denied);
    });
    expect(query).not.toHaveBeenCalled();
  });
  it('admits only the exact explicit protective restoration method and uses its own durable claim', async () => {
    const { guard, query } = make();
    const native = {
      connectionId: account,
      providerAccountId: 'fixture',
      accountMode: 'LIVE',
      positionId: 'position',
      nativeSymbolId: '101',
      nativeVolume: '500000',
      instrument: 'EURUSD',
      direction: 'BUY',
      lotSize: '0.05',
      openPrice: '1.1',
      stopLoss: '0',
      takeProfit: '1.12',
      trailingStop: false,
      guaranteedStop: false,
      observedAt: new Date(),
    };
    await guard.withPermit(permit, async () => {
      await expect(
        guard.authorize(account, 'modifyOrder', [
          'position',
          { newStopLoss: '1.09', newTakeProfit: '1.12', trailingStopLoss: true },
          native,
        ]),
      ).rejects.toMatchObject(denied);
      await expect(
        guard.authorize(account, 'modifyOrder', ['position', { newStopLoss: '1.09' }, native]),
      ).rejects.toMatchObject(denied);
      await expect(
        guard.authorize(account, 'modifyOrder', [
          'position',
          { newStopLoss: '1.09', newTakeProfit: '1.12' },
        ]),
      ).rejects.toMatchObject(denied);
      await guard.authorize(account, 'modifyOrder', [
        'position',
        { newStopLoss: '1.09', newTakeProfit: '1.12' },
        native,
      ]);
    });
    expect(query.mock.calls).toEqual([
      [
        expect.stringContaining('claim_protection_runtime_repair'),
        [account, worker, 1, operation, 'position', '1.09', '1.12', JSON.stringify(native)],
      ],
    ]);
  });
  it('denies unavailable database and does not leak the error', async () => {
    const guard = new RuntimeMutationGuard(worker, {
      query: async () => {
        throw new Error('sensitive db details');
      },
    });
    await guard.withPermit(permit, async () => {
      await expect(
        guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
      ).rejects.toMatchObject(denied);
      await expect(
        guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
      ).rejects.not.toThrow('sensitive db details');
    });
  });
  it('does not permit nested account impersonation or reuse of another ambient scope', async () => {
    const { guard } = make();
    await guard.withPermit(permit, async () => {
      await expect(
        guard.withPermit({ ...permit, connectionId: other }, async () => {}),
      ).rejects.toMatchObject(denied);
    });
  });
  it('never permits a detached async callback after the parent scope exits', async () => {
    const { guard } = make();
    let release!: () => void;
    const wait = new Promise<void>((r) => (release = r));
    let later!: Promise<void>;
    await guard.withPermit(permit, async () => {
      later = (async () => {
        await wait;
        await expect(
          guard.authorize(account, 'closeOrder', ['position', '0.05', closeIdentity]),
        ).rejects.toMatchObject(denied);
      })();
    });
    release();
    await later;
  });
});
