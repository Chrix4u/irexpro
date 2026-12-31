import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { FileManagedRolloutJournal } from './managed-rollout-journal';
import type { RolloutPlan } from './managed-rollout-batch';

describe('private durable rollout receipts', () => {
  let root: string;
  const plan: RolloutPlan = {
    rolloutId: randomUUID(),
    predecessor: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
    candidate: { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) },
    accounts: [
      { connectionId: randomUUID(), userId: randomUUID(), generation: 1, paperStream: false },
    ],
  };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'irex-journal-')));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('requires a persisted intent and cannot replay or replace its receipt', async () => {
    const journal = new FileManagedRolloutJournal(root);
    const account = plan.accounts[0];
    const result = { status: 'DEFERRED' as const, reason: 'OPERATION_IN_FLIGHT' };
    await expect(journal.finish(plan, account, result)).rejects.toThrow();
    await journal.begin(plan, account);
    await expect(journal.begin(plan, account)).rejects.toThrow();
    await journal.finish(plan, account, result);
    await expect(journal.finish(plan, account, result)).rejects.toThrow();
    const receipt = join(root, plan.rolloutId + '-' + account.connectionId + '.outcome.json');
    expect(statSync(receipt).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(receipt, 'utf8'))).toMatchObject({ result });
  });
  it('rejects changed plan or account after the durable intent', async () => {
    const journal = new FileManagedRolloutJournal(root);
    const account = plan.accounts[0];
    await journal.begin(plan, account);
    await expect(
      journal.finish(
        { ...plan, candidate: { ...plan.candidate, sourceSha: 'd'.repeat(40) } },
        account,
        { status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' },
      ),
    ).rejects.toThrow();
    await expect(
      journal.finish(
        plan,
        { ...account, generation: 2 },
        { status: 'DEFERRED', reason: 'OPERATION_IN_FLIGHT' },
      ),
    ).rejects.toThrow();
  });
});
