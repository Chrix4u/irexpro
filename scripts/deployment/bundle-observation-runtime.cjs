'use strict';
// Copy only tracked observation-worker code from the exact hosted revision.
// Static dependency checks never execute a worker or read model/account data.
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { createRequire, isBuiltin } = require('node:module');

const ENTRIES = [
  'audit-owner-demo-drawdown-guard-postexit.cjs',
  'audit-owner-demo-prospective-candle-outcomes.cjs',
  'audit-pepperstone-forward-direction-calibration.cjs',
  'audit-pepperstone-main-counter-virtual.cjs',
  'audit-pepperstone-sampled-exit-path.cjs',
  'collect-owner-demo-forming-candle-snapshots.cjs',
  'collect-owner-demo-m5-asof-context.cjs',
  'collect-owner-demo-prospective-entry-timing.cjs',
  'collect-pepperstone-native-quote-snapshots.cjs',
  'owner-demo-forming-candle-forward-shadow.cjs',
  'run-owner-demo-m5-quote-context-readiness.cjs',
  'watch-owner-demo-entry-blockers.cjs',
  'watch-owner-demo-loss-pattern-shadow.cjs',
  'watch-owner-demo-low-peak-profit-shadow.cjs',
  'watch-owner-demo-net-r-walkforward.cjs',
  'watch-owner-demo-recovery-risk-shadow.cjs',
  'watch-owner-demo-usd-crosspair-forward.cjs',
  'watch-owner-demo-usd-trade-alignment.cjs',
  'watch-owner-demo-weak-reversal-ceiling-forward.cjs',
];
const FILE = /^[a-z0-9][a-z0-9-]*\.cjs$/;
const ALLOWED_EXTERNAL = new Set(['pg', 'dotenv']);
function dependencies(source) {
  const refs = new Set();
  for (const m of source.matchAll(/\brequire\(\s*(['"])([^'"]+)\1\s*\)/g)) refs.add(m[2]);
  for (const m of source.matchAll(/\bpath\.(?:join|resolve)\(\s*__dirname\s*,\s*(['"])([a-z0-9-]+\.cjs)\1\s*\)/g)) {
    refs.add('./' + m[2]);
  }
  return [...refs];
}
function inside(root, file) {
  return file === root || file.startsWith(root + path.sep);
}
function regular(root, file) {
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink() || !inside(root, fs.realpathSync(file))) {
    throw Error('unsafe packaged worker file');
  }
}
function discover(read, entries = ENTRIES) {
  const files = new Map(), refs = new Map();
  function visit(name) {
    if (!FILE.test(name)) throw Error('unexpected worker filename');
    if (files.has(name)) return;
    const source = read(name);
    if (typeof source !== 'string' || !source.length) throw Error('empty worker source');
    files.set(name, source);
    const dependenciesForFile = dependencies(source);
    refs.set(name, dependenciesForFile);
    for (const dep of dependenciesForFile) {
      if (dep.startsWith('./')) {
        let local = dep.slice(2);
        if (!local.endsWith('.cjs')) local += '.cjs';
        visit(local);
      } else if (dep !== '../dist/config/database-tls' && !isBuiltin(dep) && !ALLOWED_EXTERNAL.has(dep)) {
        throw Error('unapproved worker import: ' + dep);
      }
    }
  }
  for (const entry of entries) visit(entry);
  return { files, refs };
}
function digest(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function inventory(sha, files) {
  return { sourceSha: sha, status: 'OBSERVATION_CODE_ONLY_NOT_ENABLED',
    entrypoints: ENTRIES, files: [...files].sort(([a], [b]) => a.localeCompare(b)).map(([name, source]) => ({ name, sha256: digest(source) })) };
}
function validateSha(sha) { if (!/^[0-9a-f]{40}$/.test(sha)) throw Error('full source SHA required'); }
function assemble(root, sha) {
  validateSha(sha);
  if (cp.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() !== sha) throw Error('checkout revision mismatch');
  const dir = path.join(root, 'scripts');
  fs.mkdirSync(dir, { mode: 0o700 });
  const { files } = discover(name => {
    const source = 'apps/api/scripts/' + name;
    const listing = cp.execFileSync('git', ['ls-tree', sha, '--', source], { encoding: 'utf8' });
    if (!/^100644 blob [0-9a-f]{40}\t/.test(listing) && !/^100755 blob [0-9a-f]{40}\t/.test(listing)) throw Error('tracked regular worker required: ' + name);
    return cp.execFileSync('git', ['show', sha + ':' + source], { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 });
  });
  for (const [name, source] of files) fs.writeFileSync(path.join(dir, name), source, { flag: 'wx', mode: 0o600 });
  fs.writeFileSync(path.join(root, 'OBSERVATION_RUNTIME.json'), JSON.stringify(inventory(sha, files), null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}
function verify(root, sha) {
  validateSha(sha);
  root = fs.realpathSync(root);
  const dir = path.join(root, 'scripts');
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw Error('invalid packaged worker directory');
  const { files, refs } = discover(name => {
    const target = path.join(dir, name);
    regular(root, target);
    return fs.readFileSync(target, 'utf8');
  });
  if (JSON.stringify(fs.readdirSync(dir).sort()) !== JSON.stringify([...files.keys()].sort())) throw Error('unexpected worker file');
  const manifest = path.join(root, 'OBSERVATION_RUNTIME.json');
  regular(root, manifest);
  if (fs.readFileSync(manifest, 'utf8') !== JSON.stringify(inventory(sha, files), null, 2) + '\n') throw Error('worker manifest mismatch');
  for (const [name, imports] of refs) {
    const target = path.join(dir, name);
    cp.execFileSync(process.execPath, ['--check', target], { stdio: 'pipe' });
    const resolve = createRequire(target).resolve;
    for (const dep of imports) {
      if (isBuiltin(dep)) continue;
      // Child-process scripts may be passed as paths instead of require calls.
      const resolved = fs.realpathSync(resolve(dep));
      if (!inside(root, resolved)) throw Error('worker dependency escaped runtime');
    }
  }
  console.log('Observation runtime static closure PASS: ' + ENTRIES.length + ' entrypoints, ' + files.size + ' tracked files; no workers started');
}
if (require.main === module) {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') throw Error('disposable hosted runner required');
  const [action, root, sha] = process.argv.slice(2);
  if (action === 'assemble') assemble(root, sha);
  else if (action === 'verify') verify(root, sha);
  else throw Error('expected assemble or verify');
}
module.exports = { ENTRIES, discover, dependencies, inventory };
