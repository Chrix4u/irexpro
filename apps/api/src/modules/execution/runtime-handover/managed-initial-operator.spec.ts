import { randomUUID } from 'node:crypto';
import {
  parseInitialOperatorApproval,
  type InitialOperatorApproval,
} from './managed-initial-operator';
describe('initial operator approval', () => {
  const now = new Date();
  const valid: InitialOperatorApproval = {
    status: 'PROTECTED_INITIAL_MANAGED_COMMISSIONING_APPROVED',
    plan: {
      identity: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
      fence: { revision: 2, token: randomUUID() },
      accounts: [{ connectionId: randomUUID(), userId: randomUUID() }],
    },
    predecessorSha: 'b'.repeat(40),
    predecessorRelease: '/srv/old',
    predecessorPort: 3010,
    candidateIngressPort: 3010,
    paperStreamConnectionId: null,
    candidateRelease: '/srv/new',
    databaseName: 'irexpro_staging',
    approvalRunId: '123',
    hostedRunId: '456',
    approvedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 600000).toISOString(),
    backupVerifiedAt: new Date(now.getTime() - 1000).toISOString(),
    backupSha256: 'c'.repeat(64),
    settingsSha256: 'd'.repeat(64),
    migrationLedgerSha256: 'e'.repeat(64),
    legacyDrainEvidenceSha256: 'f'.repeat(64),
  };
  it('binds exact fenced initial plan, old process release and port, approved proof times', () => {
    expect(parseInitialOperatorApproval(valid, now)).toEqual(valid);
    for (const bad of [
      { ...valid, predecessorPort: 80 },
      { ...valid, legacyDrainEvidenceSha256: 'x' },
      { ...valid, predecessorSha: valid.plan.identity.sourceSha },
      { ...valid, plan: { ...valid.plan, fence: { revision: 2, token: 'wrong' } } },
      {
        ...valid,
        plan: { ...valid.plan, accounts: [...valid.plan.accounts, ...valid.plan.accounts] },
      },
      { ...valid, expiresAt: new Date(now.getTime() + 7200000).toISOString() },
    ])
      expect(() => parseInitialOperatorApproval(bad, now)).toThrow();
  });
});
