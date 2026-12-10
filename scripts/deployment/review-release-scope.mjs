import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SHA = /^[a-f0-9]{40}$/;
const RAW = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AMDTUXB])$/;
const SAFE_PATH = /^[A-Za-z0-9_.@/-]+$/;
const REVIEW_ONLY = Object.freeze({
  authority: 'NONE',
  authorizesDeployment: false,
  changesProductionRequirements: false,
});

function validPath(path) {
  return typeof path === 'string' && SAFE_PATH.test(path) &&
    path.split('/').every(segment => segment && segment !== '.' && segment !== '..');
}

// Raw, NUL-delimited diff, with rename detection disabled, deliberately
// preserves deletions, mode changes and both sides of moves.
export function parseRawDiff(raw) {
  if (raw === '') return [];
  const parts = raw.split('\0');
  if (parts.pop() !== '' || parts.length % 2 !== 0) throw Error('Incomplete raw diff');
  const seen = new Set();
  const rows = [];
  for (let i = 0; i < parts.length; i += 2) {
    const match = RAW.exec(parts[i]);
    const path = parts[i + 1];
    if (!match || !path || seen.has(path)) throw Error('Unrecognized or duplicate raw diff entry');
    seen.add(path);
    rows.push({path, oldMode: match[1], newMode: match[2], status: match[5]});
  }
  return rows;
}

export function reviewScope(rows) {
  if (!Array.isArray(rows)) throw Error('Missing complete diff');
  const files = rows.map(row => {
    const {path, oldMode, newMode, status} = row;
    let scope = 'PROTECTED_OR_UNKNOWN';
    // Only non-executable regular-file modifications qualify for the
    // presentation review bucket. CSS can still hide critical warnings;
    // no path-based classification can certify its safety.
    const ordinaryEdit = status === 'M' && oldMode === '100644' && newMode === '100644';
    if (ordinaryEdit && validPath(path)) {
      if (/^apps\/(web|admin)\/src\/(app|components)\/.+\.css$/.test(path)) {
        scope = 'PRESENTATION_REVIEW';
      } else if (/^docs\/.+\.md$/.test(path)) {
        scope = 'DOCUMENTATION_REVIEW';
      } else if (/^apps\/(web|admin|mobile)\/src\//.test(path)) {
        scope = 'FRONTEND_LOGIC_REVIEW';
      }
    }
    return {path, oldMode, newMode, status, scope};
  });
  const scopes = new Set(files.map(row => row.scope));
  let recommendation = 'FULL_EXISTING_RELEASE_REVIEW';
  if (files.length === 0) recommendation = 'NO_TREE_CHANGES';
  else if (scopes.size === 1 && scopes.has('PRESENTATION_REVIEW')) recommendation = 'PRESENTATION_REVIEW_CANDIDATE';
  else if (scopes.size === 1 && scopes.has('DOCUMENTATION_REVIEW')) recommendation = 'DOCUMENTATION_REVIEW_CANDIDATE';
  return {...REVIEW_ONLY, recommendation, files};
}

function git(args, cwd) {
  return execFileSync('git', args, {cwd, encoding:'utf8', maxBuffer:32 * 1024 * 1024,
    stdio:['ignore','pipe','pipe']});
}

export function reviewCommits(base, candidate, cwd = process.cwd()) {
  for (const sha of [base, candidate]) {
    if (!SHA.test(sha) || git(['rev-parse','--verify',sha+'^{commit}'],cwd).trim() !== sha) {
      throw Error('Exact local commit SHA required');
    }
  }
  git(['merge-base','--is-ancestor',base,candidate],cwd);
  const raw = git(['diff','--raw','--no-renames','--no-abbrev','--no-ext-diff','-z',base,candidate,'--'],cwd);
  return {base,candidate,...reviewScope(parseRawDiff(raw))};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 4) throw Error('Usage: review-release-scope.mjs DEPLOYED_SHA CANDIDATE_SHA');
    console.log(JSON.stringify(reviewCommits(process.argv[2],process.argv[3]),null,2));
  } catch {
    console.error('Release scope review refused: exact, complete ancestor diff required.');
    process.exitCode = 1;
  }
}
