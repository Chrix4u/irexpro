import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { RuntimeWorkerIdentity } from './account-runtime-worker-directory';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{40}$/;
function marker(path: string, expected: string) {
  const st = lstatSync(path);
  if (
    !st.isFile() ||
    st.isSymbolicLink() ||
    st.size > 256 ||
    readFileSync(path, 'utf8').trim() !== expected
  )
    throw Error('Managed worker release marker mismatch');
}

/** Additional binding of a private child process to the supervisor's
 * independently authenticated staged release. No environment switch and
 * no implied deployment approval from SOURCE_SHA alone. */
export function verifyManagedWorkerLaunch(
  argv: readonly string[],
  entry: string,
  privateIpc: boolean,
): Readonly<RuntimeWorkerIdentity> {
  if (
    !privateIpc ||
    argv.length !== 3 ||
    argv[0] !== '--managed-worker' ||
    !SHA.test(argv[1]) ||
    !UUID.test(argv[2]) ||
    !isAbsolute(entry) ||
    realpathSync(entry) !== entry ||
    !lstatSync(entry).isFile()
  )
    throw Error('Managed worker launch refused');
  const root = resolve(dirname(entry), '../..');
  if (entry !== join(root, 'api', 'dist', 'managed-worker.js') || realpathSync(root) !== root)
    throw Error('Managed worker release location refused');
  marker(join(root, 'SOURCE_SHA'), argv[1]);
  marker(join(root, 'STATUS'), 'CANDIDATE_ONLY_NOT_DEPLOYABLE');
  return Object.freeze({ sourceSha: argv[1], instanceId: argv[2] });
}
