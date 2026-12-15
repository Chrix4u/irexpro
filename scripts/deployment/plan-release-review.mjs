import { pathToFileURL } from 'node:url';
import { reviewCommits } from './review-release-scope.mjs';

// This is deliberately a preparation plan, not a release or approval mechanism.
export function planReleaseReview(base, candidate, cwd = process.cwd()) {
  const scope = reviewCommits(base, candidate, cwd);
  const presentation = scope.recommendation === 'PRESENTATION_REVIEW_CANDIDATE';
  const documentation = scope.recommendation === 'DOCUMENTATION_REVIEW_CANDIDATE';
  const noChanges = scope.recommendation === 'NO_TREE_CHANGES';
  const steps = [
    'Verify the observed running predecessor and exact candidate revision',
    'Reuse existing successful exact-revision CI and authenticated artifacts when still valid',
    'Review the complete accumulated change range and current rollback/configuration evidence',
    'Obtain existing protected approval and independent operator review where a runtime switch is required',
    'Create a fresh restore-verified backup only when the operator maintenance window is ready',
    'Execute existing drain, fence, migration, health, rollback and audit requirements without bypass',
  ];
  return {
    status: 'REVIEW_ONLY_NO_DEPLOYMENT',
    authority: 'NONE',
    authorizesDeployment: false,
    changesProductionRequirements: false,
    base,
    candidate,
    scope,
    preparation: noChanges ? 'NO_TREE_CHANGES_REVIEW_NEED_FOR_RELEASE' : documentation ? 'DOCUMENTATION_REVIEW_CHECK_IF_RUNTIME_RELEASE_NEEDED' : presentation ? 'PRESENTATION_REVIEW_ISOLATED_FRONTEND_REHEARSAL_CANDIDATE' : 'FULL_EXISTING_RELEASE_PREPARATION',
    orderedSteps: steps,
    repeatCompletedCertification: false,
    reuseOnlyIfExactRevisionAndStillValid: true,
    separateFrontendProductionPathAvailable: false,
    automaticTradingActivation: false,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw Error('Exact baseline and candidate SHAs required');
    console.log(JSON.stringify(planReleaseReview(process.argv[2], process.argv[3]), null, 2));
  } catch {
    console.error('Release plan refused: exact, complete ancestor range required.');
    process.exitCode = 1;
  }
}
