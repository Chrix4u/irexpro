import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { verifyManagedWorkerLaunch } from './managed-worker-launch';

describe('explicit managed worker launch', () => {
  const sha = 'a'.repeat(40),
    id = randomUUID();
  let root: string, entry: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'irex-managed-launch-')));
    mkdirSync(join(root, 'api', 'dist'), { recursive: true });
    entry = join(root, 'api', 'dist', 'managed-worker.js');
    writeFileSync(entry, 'fixture');
    writeFileSync(join(root, 'SOURCE_SHA'), sha + '\n');
    writeFileSync(join(root, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  it('requires explicit immutable staged release identity and a private parent channel', () => {
    expect(verifyManagedWorkerLaunch(['--managed-worker', sha, id], entry, true)).toEqual({
      sourceSha: sha,
      instanceId: id,
    });
    expect(() => verifyManagedWorkerLaunch(['--managed-worker', sha, id], entry, false)).toThrow();
    expect(() => verifyManagedWorkerLaunch([sha, id], entry, true)).toThrow();
    expect(() =>
      verifyManagedWorkerLaunch(['--managed-worker', sha, id, 'extra'], entry, true),
    ).toThrow();
    expect(() =>
      verifyManagedWorkerLaunch(['--managed-worker', 'b'.repeat(40), id], entry, true),
    ).toThrow();
  });
  it('refuses alias paths and inconsistent release markers', () => {
    const alias = join(root, 'alias.js');
    symlinkSync(entry, alias);
    expect(() => verifyManagedWorkerLaunch(['--managed-worker', sha, id], alias, true)).toThrow();
    writeFileSync(join(root, 'STATUS'), 'ACTIVE\n');
    expect(() => verifyManagedWorkerLaunch(['--managed-worker', sha, id], entry, true)).toThrow();
    writeFileSync(join(root, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE\n');
    rmSync(join(root, 'SOURCE_SHA'));
    symlinkSync(entry, join(root, 'SOURCE_SHA'));
    expect(() => verifyManagedWorkerLaunch(['--managed-worker', sha, id], entry, true)).toThrow();
  });
});
