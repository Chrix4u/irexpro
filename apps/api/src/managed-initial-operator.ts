import { readRootApprovalJson } from './modules/execution/runtime-handover/managed-rollout-approval';
import {
  parseInitialOperatorApproval,
  runInitialManagedOperator,
} from './modules/execution/runtime-handover/managed-initial-operator';
/** Protected one-time command with pre-existing global maintenance admission
 * fence. Never executed by routine software startup or subsequent rollouts. */
async function main() {
  const [action, approval, control, ...extra] = process.argv.slice(2);
  if (
    !['--commission', '--commission-and-start'].includes(action) ||
    !approval ||
    !control ||
    extra.length
  )
    throw Error('Initial operator arguments refused');
  const result = await runInitialManagedOperator(
    parseInitialOperatorApproval(readRootApprovalJson(approval)),
    control,
    process.env,
    action === '--commission-and-start',
  );
  console.log(JSON.stringify(result));
  if (result.status === 'HELD') process.exitCode = 12;
}
if (require.main === module)
  void main().catch(() => {
    console.error(
      JSON.stringify({ status: 'HELD', reason: 'INITIAL_OPERATOR_EVIDENCE_UNAVAILABLE' }),
    );
    process.exitCode = 12;
  });
