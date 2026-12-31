import { readRootManagedRolloutApproval } from './modules/execution/runtime-handover/managed-rollout-approval';
import {
  rolloutDatabaseConfig,
  runManagedRolloutOperator,
} from './modules/execution/runtime-handover/managed-rollout-operator';

/** Explicit on-host command; never executed by the normal Nest app. The
 * root-approved file must be issued through the protected deployment review.
 * This handles the account batch only, not initial migration/proxy/retirement. */
async function main() {
  const [action, file, controlDirectory, journalDirectory, ...extra] = process.argv.slice(2);
  if (
    !['--check', '--execute'].includes(action) ||
    !file ||
    !controlDirectory ||
    !journalDirectory ||
    extra.length
  )
    throw Error('Operator arguments refused');
  const approval = readRootManagedRolloutApproval(file);
  const config = rolloutDatabaseConfig(process.env, approval);
  const result = await runManagedRolloutOperator({
    approval,
    config,
    controlDirectory,
    journalDirectory,
    execute: action === '--execute',
  });
  console.log(JSON.stringify(result));
  if (result.status === 'HELD') process.exitCode = 12;
}
if (require.main === module)
  void main().catch(() => {
    console.error(
      JSON.stringify({ status: 'HELD', reason: 'MANAGED_ROLLOUT_OPERATOR_EVIDENCE_UNAVAILABLE' }),
    );
    process.exitCode = 12;
  });
