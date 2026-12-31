import { randomUUID } from 'node:crypto';
import {
  parseManagedRolloutApproval,
  migrationLedgerDigest,
  type ManagedRolloutApproval,
} from './managed-rollout-approval';

describe('exact protected operator rollout approval', () => {
  const now = new Date('2026-12-31T06:00:00.000Z');
  const plan = {
    rolloutId: randomUUID(),
    predecessor: { instanceId: randomUUID(), sourceSha: 'a'.repeat(40) },
    candidate: { instanceId: randomUUID(), sourceSha: 'b'.repeat(40) },
    accounts: [
      { connectionId: randomUUID(), userId: randomUUID(), generation: 1, paperStream: false },
    ],
  };
  const approve: ManagedRolloutApproval = {
    status: 'PROTECTED_MANAGED_ROLLOUT_APPROVED',
    plan,
    predecessorRelease: '/srv/irexpro/releases/old',
    candidateRelease: '/srv/irexpro/releases/new',
    databaseName: 'irexpro_fixture',
    hostedRunId: '12345',
    approvalRunId: '56789',
    approvedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 600000).toISOString(),
    backupVerifiedAt: new Date(now.getTime() - 60000).toISOString(),
    backupSha256: 'c'.repeat(64),
    migrationLedgerSha256: 'd'.repeat(64),
    settingsSha256: 'e'.repeat(64),
    maintenanceRevision: 17,
    paperStreamConnectionId: null,
  };
  it('binds exact plan, release, backup and time-limited approval', () => {
    expect(parseManagedRolloutApproval(approve, now)).toEqual(approve);
    for (const invalid of [
      { ...approve, hostedRunId: '0' },
      { ...approve, backupSha256: 'bad' },
      { ...approve, expiresAt: new Date(now.getTime() + 7200000).toISOString() },
      { ...approve, backupVerifiedAt: new Date(now.getTime() - 14400001).toISOString() },
      { ...approve, plan: { ...plan, accounts: [{ ...plan.accounts[0], paperStream: true }] } },
      { ...approve, unexpected: true },
    ])
      expect(() => parseManagedRolloutApproval(invalid, now)).toThrow();
    expect(() => parseManagedRolloutApproval(approve, new Date(now.getTime() + 600001))).toThrow();
  });
  it('binds the exact ordered migration ledger and refuses ambiguous rows', () => {
    expect(
      migrationLedgerDigest([
        { timestamp: '1798800000000', name: 'CreateAccountRuntimeHandover1798800000000' },
      ]),
    ).toMatch(/^[0-9a-f]{64}$/);
    expect(() => migrationLedgerDigest([])).toThrow();
    expect(() =>
      migrationLedgerDigest([{ timestamp: '1798800000000', name: 'Wrong1798800000001' }]),
    ).toThrow();
  });
});
