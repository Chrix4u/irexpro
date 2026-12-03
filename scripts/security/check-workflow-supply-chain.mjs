import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOW_DIRECTORY = '.github/workflows';
const LOCAL_ACTION_DIRECTORY = '.github/actions';
const FULL_COMMIT_SHA = /^[0-9a-f]{40}$/i;
const ALLOWED_WRITE_PERMISSIONS = new Set(['security-events']);
const SCOPED_WRITE_APPROVALS = new Map([
  [
    'mt5-connector-windows-release.yml',
    {
      job: 'publish-tag-release',
      permission: 'contents',
      requiredGuard: "if: startsWith(github.ref, 'refs/tags/mt5-connector-v')",
    },
  ],
]);
// Exact candidate-only signing job. Any changed command, action, permission,
// guard, dependency or artifact requires new security review.
const MAIN_ATTEST_JOB = [
  "  attest-main-candidate:",
  "    name: Attest trusted main runtime manifest (candidate only)",
  "    if: github.event_name == 'push' && github.ref == 'refs/heads/main' && github.repository == 'Chrix4u/irexpro'",
  "    needs: [bind-runtime]",
  "    runs-on: ubuntu-24.04",
  "    timeout-minutes: 5",
  "    permissions:",
  "      contents: read",
  "      id-token: write",
  "      attestations: write",
  "    steps:",
  "      - name: Download manifest from this successful main build",
  "        uses: actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0",
  "        with:",
  "          name: irexpro-combined-runtime-manifest-${{ github.sha }}",
  "          path: ${{ runner.temp }}/trusted-main-manifest",
  "      - name: Sign bound manifest and rehearsal evidence",
  "        uses: actions/attest-build-provenance@977bb373ede98d70efdf65b84cb5f73e068dcc2a # v3",
  "        with:",
  "          subject-path: |",
  "            ${{ runner.temp }}/trusted-main-manifest/runtime-manifest.json",
  "            ${{ runner.temp }}/trusted-main-manifest/packaged-schema-evidence.txt"
];
// Exact reviewed main-only candidate archive workflow. The owner requested
// durable GitHub release publication. No general write exception is granted.
// Any change to its trigger, read-only verification or publishing job requires
// new review of this exact contract.
const ARCHIVE_WORKFLOW_CONTRACT = "name: Durable Runtime Candidate Archive\n\non:\n  workflow_dispatch:\n    inputs:\n      source_sha:\n        description: Exact reviewed main commit to archive\n        required: true\n        type: string\n      hosted_run_id:\n        description: Successful exact-main Hosted Runtime Build Candidate push run\n        required: true\n        type: string\n      gate_run_id:\n        description: Successful exact-main Main Staging Release Gate push run\n        required: true\n        type: string\n\npermissions:\n  contents: read\n\nconcurrency:\n  group: durable-runtime-candidate-archive-${{ inputs.source_sha }}\n  cancel-in-progress: false\n\njobs:\n  verify:\n    if: github.repository == 'Chrix4u/irexpro' && github.ref == 'refs/heads/main'\n    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n    permissions:\n      contents: read\n      actions: read\n      attestations: read\n    env:\n      GH_TOKEN: ${{ github.token }}\n      SOURCE_SHA: ${{ inputs.source_sha }}\n      HOSTED_RUN: ${{ inputs.hosted_run_id }}\n      GATE_RUN: ${{ inputs.gate_run_id }}\n    steps:\n      - name: Checkout trusted archive verifier\n        uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09\n        with:\n          ref: ${{ github.sha }}\n          persist-credentials: false\n      - name: Verify source-built archive, attestations and disposable restoration\n        run: |\n          set -Eeuo pipefail\n          test \"$(git rev-parse HEAD)\" = \"$GITHUB_SHA\"\n          python3 scripts/deployment/test-archive-verified-runtime.py\n          python3 scripts/deployment/archive-verified-runtime.py \\\n            --sha \"$SOURCE_SHA\" --hosted-run \"$HOSTED_RUN\" --gate-run \"$GATE_RUN\" \\\n            --bundle \"$RUNNER_TEMP/verified-runtime-archive\"\n      - name: Transfer only verified source-built archive assets\n        uses: actions/upload-artifact@b7c566a772e6b6bfb58ed0dc250532a479d7789f\n        with:\n          name: verified-durable-runtime-archive\n          path: ${{ runner.temp }}/verified-runtime-archive/\n          if-no-files-found: error\n          retention-days: 1\n          compression-level: 0\n\n  publish:\n    needs: verify\n    if: github.repository == 'Chrix4u/irexpro' && github.ref == 'refs/heads/main'\n    runs-on: ubuntu-24.04\n    timeout-minutes: 30\n    permissions:\n      contents: write\n    env:\n      GH_TOKEN: ${{ github.token }}\n      SOURCE_SHA: ${{ inputs.source_sha }}\n      HOSTED_RUN: ${{ inputs.hosted_run_id }}\n      GATE_RUN: ${{ inputs.gate_run_id }}\n    steps:\n      # No checkout or execution of archive contents in the write-token job.\n      - name: Receive verified assets from this workflow run\n        uses: actions/download-artifact@634f93cb2916e3fdff6788551b99b062d0335ce0\n        with:\n          name: verified-durable-runtime-archive\n          path: ${{ runner.temp }}/archive\n      - name: Publish immutable candidate archive and verify downloaded bytes\n        shell: bash\n        run: |\n          set -Eeuo pipefail\n          [[ \"$SOURCE_SHA\" =~ ^[0-9a-f]{40}$ ]]\n          [[ \"$HOSTED_RUN\" =~ ^[1-9][0-9]*$ && \"$GATE_RUN\" =~ ^[1-9][0-9]*$ ]]\n          tag=\"runtime-archive-$SOURCE_SHA\"\n          # Refuse an existing tag pointing anywhere except the exact source.\n          export ARCHIVE_TAG=\"$tag\"\n          existing_tag=\"$(gh api \"repos/$GITHUB_REPOSITORY/git/matching-refs/tags/$tag\" --jq '.[] | select(.ref == (\"refs/tags/\" + env.ARCHIVE_TAG)) | .object.sha' 2>/dev/null)\"\n          test -z \"$existing_tag\" || test \"$existing_tag\" = \"$SOURCE_SHA\"\n          cd \"$RUNNER_TEMP/archive\"\n          test \"$(find . -mindepth 1 -maxdepth 1 -type f | wc -l)\" = 5\n          test \"$(find . -mindepth 1 -maxdepth 1 | wc -l)\" = 5\n          jq -e --arg sha \"$SOURCE_SHA\" --argjson hosted \"$HOSTED_RUN\" --argjson gate \"$GATE_RUN\" '\n            .sourceSha == $sha and .hostedRunId == $hosted and .gateRunId == $gate and\n            .status == \"VERIFIED_HOSTED_CANDIDATE_ARCHIVE_NOT_PRODUCTION_APPROVAL\"\n          ' ARCHIVE.json >/dev/null\n          sha256sum -c SHA256SUMS\n          # Never replace an existing release or asset. A failed new draft\n          # remains private pending repair rather than silently overwriting.\n          if gh release view \"$tag\" -R \"$GITHUB_REPOSITORY\" --json tagName >/dev/null 2>&1; then\n            echo \"Existing archive: verify exact assets without modifying them.\"\n          else\n            gh release create \"$tag\" ARCHIVE.json SHA256SUMS ai.zip manifest.zip node.zip \\\n              -R \"$GITHUB_REPOSITORY\" --target \"$SOURCE_SHA\" --draft --prerelease --latest=false \\\n              --title \"Signed runtime candidate archive $SOURCE_SHA\" \\\n              --notes \"Source-built hosted runtime archive. Not a deployment approval, operational rollback certification, or trading authorization.\"\n          fi\n          gh release view \"$tag\" -R \"$GITHUB_REPOSITORY\" --json tagName,targetCommitish,isDraft,isPrerelease,assets > \"$RUNNER_TEMP/release.json\"\n          jq -e --arg tag \"$tag\" --arg sha \"$SOURCE_SHA\" '\n            .tagName == $tag and .targetCommitish == $sha and .isPrerelease == true and\n            ([.assets[].name]|sort) == [\"ARCHIVE.json\",\"SHA256SUMS\",\"ai.zip\",\"manifest.zip\",\"node.zip\"]\n          ' \"$RUNNER_TEMP/release.json\" >/dev/null\n          mkdir \"$RUNNER_TEMP/downloaded\"\n          gh release download \"$tag\" -R \"$GITHUB_REPOSITORY\" --dir \"$RUNNER_TEMP/downloaded\"\n          for asset in ARCHIVE.json SHA256SUMS ai.zip manifest.zip node.zip; do\n            cmp \"$asset\" \"$RUNNER_TEMP/downloaded/$asset\"\n          done\n          if jq -e '.isDraft' \"$RUNNER_TEMP/release.json\" >/dev/null; then\n            gh release edit \"$tag\" -R \"$GITHUB_REPOSITORY\" --draft=false --prerelease=true --latest=false\n          fi\n          gh api \"repos/$GITHUB_REPOSITORY/git/ref/tags/$tag\" --jq .object.sha | grep -Fx \"$SOURCE_SHA\"\n          gh release view \"$tag\" -R \"$GITHUB_REPOSITORY\" --json isDraft,isPrerelease,url --jq .\n";

const FLOATING_GITHUB_RUNNER = /^(?:ubuntu|windows|macos)-latest$/i;

function stripMatchingQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function actionReferenceFromLine(line) {
  const match = line.match(/^\s*(?:-\s*)?uses:\s*([^\s#]+)(?:\s+#.*)?$/);
  if (!match) return null;
  return stripMatchingQuotes(match[1]);
}

function runnerLabelFromLine(line) {
  const match = line.match(/^\s*runs-on:\s*([^\s#]+)(?:\s+#.*)?$/);
  if (!match) return null;
  return stripMatchingQuotes(match[1]);
}

function isLocalReference(reference) {
  return reference.startsWith('./');
}

function jobBoundsForLine(lines, lineIndex) {
  let start = -1;
  let job = null;
  for (let index = lineIndex; index >= 0; index -= 1) {
    const match = lines[index].match(/^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (match) {
      start = index;
      job = match[1];
      break;
    }
  }
  if (start < 0 || !job) return null;

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return { job, start, end };
}

function isApprovedScopedWrite(workflowName, lines, lineIndex, permission) {
  if (workflowName === 'hosted-runtime-build.yml' && ['id-token', 'attestations'].includes(permission)) {
    const bounds = jobBoundsForLine(lines, lineIndex);
    if (!bounds || bounds.job !== 'attest-main-candidate') return false;
    const actual = lines.slice(bounds.start, bounds.end)
      .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
      .map((line) => line.trimEnd());
    return JSON.stringify(actual) === JSON.stringify(MAIN_ATTEST_JOB);
  }
  if (workflowName === 'archive-verified-runtime.yml' && permission === 'contents') {
    const bounds = jobBoundsForLine(lines, lineIndex);
    return bounds?.job === 'publish' &&
      lines.join('\n') === ARCHIVE_WORKFLOW_CONTRACT;
  }
  const approval = SCOPED_WRITE_APPROVALS.get(workflowName);
  if (!approval || approval.permission !== permission) return false;

  const bounds = jobBoundsForLine(lines, lineIndex);
  if (!bounds || bounds.job !== approval.job) return false;

  return lines
    .slice(bounds.start, bounds.end)
    .some((line) => line.trim() === approval.requiredGuard);
}

function validateExternalActionReference(reference) {
  if (reference.startsWith('docker://')) {
    return 'docker:// action references are not permitted by this policy';
  }

  const separator = reference.lastIndexOf('@');
  if (separator <= 0 || separator === reference.length - 1) {
    return 'external action reference must include @<40-character commit SHA>';
  }

  const source = reference.slice(0, separator);
  const revision = reference.slice(separator + 1);
  if (source.includes('${{') || revision.includes('${{')) {
    return 'expression-based external action references are not permitted';
  }
  if (!source.includes('/')) {
    return 'external action source must identify an owner/repository path';
  }
  if (!FULL_COMMIT_SHA.test(revision)) {
    return `external action revision must be an exact 40-character commit SHA, got ${revision}`;
  }
  return null;
}

function auditActionReferences(sourceName, lines) {
  const failures = [];
  let externalActionCount = 0;

  for (const line of lines) {
    const reference = actionReferenceFromLine(line);
    if (!reference) continue;

    if (isLocalReference(reference)) {
      if (reference.includes('${{')) {
        failures.push(
          `${sourceName}: expression-based local action references are not permitted (${reference})`,
        );
      }
      continue;
    }

    externalActionCount += 1;
    const referenceFailure = validateExternalActionReference(reference);
    if (referenceFailure) {
      failures.push(`${sourceName}: ${referenceFailure} (${reference})`);
    }
  }

  return { failures, externalActionCount };
}

export function auditWorkflowText(workflowName, source) {
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  const failures = [];

  if (lines.some((line) => /^\s*pull_request_target:\s*$/.test(line))) {
    failures.push(`${workflowName}: pull_request_target is forbidden`);
  }

  if (
    lines.some((line) =>
      /^\s*persist-credentials:\s*true\s*(?:#.*)?$/i.test(line),
    )
  ) {
    failures.push(`${workflowName}: persist-credentials=true is forbidden`);
  }

  const explicitTopLevelPermissions = lines.some((line) => /^permissions:\s*$/.test(line));
  if (!explicitTopLevelPermissions) {
    failures.push(`${workflowName}: missing explicit top-level permissions block`);
  }

  if (lines.some((line) => /^permissions:\s*write-all\s*(?:#.*)?$/i.test(line))) {
    failures.push(`${workflowName}: permissions: write-all is forbidden`);
  }

  for (const [lineIndex, line] of lines.entries()) {
    const permission = line.match(/^\s+([A-Za-z0-9-]+):\s*write\s*(?:#.*)?$/i);
    if (
      permission &&
      !ALLOWED_WRITE_PERMISSIONS.has(permission[1]) &&
      !isApprovedScopedWrite(workflowName, lines, lineIndex, permission[1])
    ) {
      failures.push(
        `${workflowName}: unapproved token write permission ${permission[1]}: write`,
      );
    }

    const runnerLabel = runnerLabelFromLine(line);
    if (runnerLabel && FLOATING_GITHUB_RUNNER.test(runnerLabel)) {
      failures.push(
        `${workflowName}: floating GitHub-hosted runner label ${runnerLabel} is forbidden; pin an explicit runner image`,
      );
    }
  }

  const referenceAudit = auditActionReferences(workflowName, lines);
  failures.push(...referenceAudit.failures);

  return { failures, externalActionCount: referenceAudit.externalActionCount };
}

export function auditLocalActionText(actionName, source) {
  const lines = source.replaceAll('\r\n', '\n').split('\n');
  return auditActionReferences(actionName, lines);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function goodWorkflow(extra = '') {
  return `name: Fixture\n\non:\n  pull_request:\n\npermissions:\n  contents: read\n${extra}\njobs:\n  test:\n    runs-on: ubuntu-24.04\n    steps:\n      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09\n        with:\n          persist-credentials: false\n`;
}

function goodCompositeAction(reference = 'actions/setup-node@a0853c24544627f65ddf259abe73b1d18a591444') {
  return `name: Composite Fixture\ndescription: Test fixture\nruns:\n  using: composite\n  steps:\n    - uses: ${reference}\n`;
}

function approvedMt5TagReleaseWorkflow({ guarded = true, releaseJob = 'publish-tag-release' } = {}) {
  const guard = guarded ? "    if: startsWith(github.ref, 'refs/tags/mt5-connector-v')\n" : '';
  return `name: MT5 release fixture\n\non:\n  push:\n    tags: ['mt5-connector-v*']\n\npermissions:\n  contents: read\n\njobs:\n  build-windows:\n    runs-on: windows-2022\n    steps:\n      - uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09\n        with:\n          persist-credentials: false\n  ${releaseJob}:\n${guard}    runs-on: ubuntu-24.04\n    permissions:\n      contents: write\n    steps:\n      - run: echo release\n`;
}

export function runSelfTests() {
  const clean = auditWorkflowText('clean.yml', goodWorkflow());
  assert(clean.failures.length === 0, `clean fixture failed: ${clean.failures}`);
  assert(clean.externalActionCount === 1, 'clean fixture should find one external action');

  const floatingRunner = auditWorkflowText(
    'floating-runner.yml',
    goodWorkflow().replace('runs-on: ubuntu-24.04', 'runs-on: ubuntu-latest'),
  );
  assert(
    floatingRunner.failures.some((failure) => failure.includes('floating GitHub-hosted runner')),
    'floating GitHub-hosted runner labels must fail',
  );

  const tagged = auditWorkflowText(
    'tagged.yml',
    goodWorkflow().replace(
      'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
      'actions/checkout@v5',
    ),
  );
  assert(
    tagged.failures.some((failure) => failure.includes('40-character commit SHA')),
    'mutable action tags must fail',
  );

  const shortSha = auditWorkflowText(
    'short.yml',
    goodWorkflow().replace(
      'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
      'actions/checkout@fbc6f3992d24',
    ),
  );
  assert(
    shortSha.failures.some((failure) => failure.includes('40-character commit SHA')),
    'short action SHAs must fail',
  );

  const dangerousTrigger = auditWorkflowText(
    'target.yml',
    goodWorkflow().replace('  pull_request:', '  pull_request_target:'),
  );
  assert(
    dangerousTrigger.failures.some((failure) => failure.includes('pull_request_target')),
    'pull_request_target must fail',
  );

  const persistedCredentials = auditWorkflowText(
    'credentials.yml',
    goodWorkflow().replace('persist-credentials: false', 'persist-credentials: true'),
  );
  assert(
    persistedCredentials.failures.some((failure) =>
      failure.includes('persist-credentials=true'),
    ),
    'persisted checkout credentials must fail',
  );

  const missingPermissions = auditWorkflowText(
    'missing-permissions.yml',
    goodWorkflow().replace('permissions:\n  contents: read\n', ''),
  );
  assert(
    missingPermissions.failures.some((failure) => failure.includes('top-level permissions')),
    'missing top-level permissions must fail',
  );

  const writeAll = auditWorkflowText(
    'write-all.yml',
    goodWorkflow().replace('permissions:\n  contents: read', 'permissions: write-all'),
  );
  assert(
    writeAll.failures.some((failure) => failure.includes('write-all')),
    'write-all must fail',
  );

  const broadWrite = auditWorkflowText(
    'contents-write.yml',
    goodWorkflow().replace('contents: read', 'contents: write'),
  );
  assert(
    broadWrite.failures.some((failure) => failure.includes('contents: write')),
    'unapproved write permission must fail',
  );

  const scopedMt5ReleaseWrite = auditWorkflowText(
    'mt5-connector-windows-release.yml',
    approvedMt5TagReleaseWorkflow(),
  );
  assert(
    scopedMt5ReleaseWrite.failures.length === 0,
    `exact MT5 tagged release contents write should pass: ${scopedMt5ReleaseWrite.failures}`,
  );

  const unguardedMt5ReleaseWrite = auditWorkflowText(
    'mt5-connector-windows-release.yml',
    approvedMt5TagReleaseWorkflow({ guarded: false }),
  );
  assert(
    unguardedMt5ReleaseWrite.failures.some((failure) => failure.includes('contents: write')),
    'MT5 contents write without the exact tag guard must fail',
  );

  const wrongJobMt5ReleaseWrite = auditWorkflowText(
    'mt5-connector-windows-release.yml',
    approvedMt5TagReleaseWorkflow({ releaseJob: 'build-release' }),
  );
  assert(
    wrongJobMt5ReleaseWrite.failures.some((failure) => failure.includes('contents: write')),
    'MT5 contents write outside the approved publish-tag-release job must fail',
  );

  const fixture = goodWorkflow() + MAIN_ATTEST_JOB.join('\n') + '\n';
  assert(auditWorkflowText('hosted-runtime-build.yml', fixture).failures.length === 0,
    'exact main-only signing job must pass');
  for (const changed of [
    fixture.replace("github.event_name == 'push'", "github.event_name == 'pull_request'"),
    fixture.replace('    needs: [bind-runtime]', '    needs: [test]'),
    fixture.replace('  attest-main-candidate:', '  other-job:'),
    fixture.replace('      contents: read\n      id-token', '      contents: write\n      id-token'),
    fixture.replace('    steps:\n      - name: Download manifest', '    steps:\n      - run: echo injected\n      - name: Download manifest'),
    fixture.replace('irexpro-combined-runtime-manifest-', 'unreviewed-artifact-'),
    fixture.replace('977bb373ede98d70efdf65b84cb5f73e068dcc2a', 'v3'),
  ]) {
    assert(auditWorkflowText('hosted-runtime-build.yml', changed).failures.some((f) =>
      f.includes('unapproved token write permission')), 'modified signing job must fail closed');
  }
  assert(auditWorkflowText('other.yml', fixture).failures.some((f) =>
    f.includes('unapproved token write permission')), 'another workflow must not sign');
  assert(auditWorkflowText('archive-verified-runtime.yml', ARCHIVE_WORKFLOW_CONTRACT).failures.length === 0,
    'exact reviewed archive workflow must pass');
  for (const modified of [
    ARCHIVE_WORKFLOW_CONTRACT.replace('workflow_dispatch:', 'pull_request:'),
    ARCHIVE_WORKFLOW_CONTRACT.replace("github.ref == 'refs/heads/main'", "github.ref != 'refs/heads/main'"),
    ARCHIVE_WORKFLOW_CONTRACT.replace('needs: verify', 'needs: []'),
    ARCHIVE_WORKFLOW_CONTRACT.replace('sha256sum -c SHA256SUMS', 'echo unchecked'),
    ARCHIVE_WORKFLOW_CONTRACT.replace('      contents: write', '      contents: write\n      actions: write'),
  ]) {
    assert(auditWorkflowText('archive-verified-runtime.yml', modified).failures.some((f) =>
      f.includes('unapproved token write permission')), 'modified archive workflow must fail closed');
  }
  assert(auditWorkflowText('unrelated.yml', ARCHIVE_WORKFLOW_CONTRACT).failures.some((f) =>
    f.includes('unapproved token write permission')), 'another workflow must not inherit archive permission');
  const codeqlWrite = auditWorkflowText(
    'codeql.yml',
    goodWorkflow('  security-events: write\n'),
  );
  assert(
    codeqlWrite.failures.length === 0,
    `approved CodeQL write permission should pass: ${codeqlWrite.failures}`,
  );

  const localAction = auditWorkflowText(
    'local.yml',
    goodWorkflow().replace(
      'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09',
      './.github/actions/local-check',
    ),
  );
  assert(localAction.failures.length === 0, 'local workflow actions should be allowed');
  assert(localAction.externalActionCount === 0, 'local actions are not external actions');

  const cleanComposite = auditLocalActionText('action.yml', goodCompositeAction());
  assert(
    cleanComposite.failures.length === 0,
    `clean composite action failed: ${cleanComposite.failures}`,
  );
  assert(
    cleanComposite.externalActionCount === 1,
    'clean composite action should find one external action',
  );

  const taggedComposite = auditLocalActionText(
    'tagged-action.yml',
    goodCompositeAction('actions/setup-node@v5'),
  );
  assert(
    taggedComposite.failures.some((failure) => failure.includes('40-character commit SHA')),
    'mutable action tags inside local composite actions must fail',
  );

  const shortComposite = auditLocalActionText(
    'short-action.yml',
    goodCompositeAction('actions/setup-node@a0853c245446'),
  );
  assert(
    shortComposite.failures.some((failure) => failure.includes('40-character commit SHA')),
    'short action SHAs inside local composite actions must fail',
  );

  const nestedLocalComposite = auditLocalActionText(
    'nested-local-action.yml',
    goodCompositeAction('./.github/actions/another-local-action'),
  );
  assert(
    nestedLocalComposite.failures.length === 0,
    'local-to-local composite action references should be allowed',
  );
  assert(
    nestedLocalComposite.externalActionCount === 0,
    'local-to-local action references are not external actions',
  );

  console.log('GitHub Actions supply-chain policy self-tests passed.');
}

function listLocalActionManifests(directory = LOCAL_ACTION_DIRECTORY) {
  if (!existsSync(directory)) return [];

  const manifests = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      manifests.push(...listLocalActionManifests(path));
      continue;
    }
    if (entry.isFile() && (entry.name === 'action.yml' || entry.name === 'action.yaml')) {
      manifests.push(path);
    }
  }
  return manifests.sort();
}

export function runPolicyCheck() {
  const workflowFiles = readdirSync(WORKFLOW_DIRECTORY)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();

  if (workflowFiles.length === 0) {
    throw new Error('No GitHub Actions workflow files were found');
  }

  const failures = [];
  let externalActionCount = 0;

  for (const workflowFile of workflowFiles) {
    const result = auditWorkflowText(
      workflowFile,
      readFileSync(join(WORKFLOW_DIRECTORY, workflowFile), 'utf8'),
    );
    failures.push(...result.failures);
    externalActionCount += result.externalActionCount;
  }

  const localActionManifests = listLocalActionManifests();
  for (const actionManifest of localActionManifests) {
    const result = auditLocalActionText(
      actionManifest,
      readFileSync(actionManifest, 'utf8'),
    );
    failures.push(...result.failures);
    externalActionCount += result.externalActionCount;
  }

  if (failures.length > 0) {
    console.error('GitHub Actions supply-chain policy failed:');
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }

  console.log(
    `GitHub Actions supply-chain policy passed for ${workflowFiles.length} workflows, ` +
      `${localActionManifests.length} local action manifests, and ${externalActionCount} external action references.`,
  );
}

if (process.argv.includes('--self-test')) {
  runSelfTests();
} else if (import.meta.url === `file://${process.argv[1]}`) {
  runPolicyCheck();
}
