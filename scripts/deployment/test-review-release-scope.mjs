import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseRawDiff, reviewScope, reviewCommits } from './review-release-scope.mjs';

const css = 'apps/web/src/app/trade/simple-trader.css';
const row = (path, status='M', oldMode='100644', newMode='100644') => ({path,status,oldMode,newMode});
const full = 'FULL_EXISTING_RELEASE_REVIEW';
test('CSS-only classification is advisory and never grants deployment authority', () => {
  const r=reviewScope([row(css)]);
  assert.equal(r.recommendation,'PRESENTATION_REVIEW_CANDIDATE');
  assert.equal(r.authority,'NONE');
  assert.equal(r.authorizesDeployment,false);
  assert.equal(r.changesProductionRequirements,false);
});
test('mixed, frontend logic, risk, infrastructure and research code require full review', () => {
  for(const p of ['apps/web/src/app/trade/page.tsx','apps/api/src/risk.ts','services/ai-engine/main.py','scripts/research/replay.cjs','packages/types/index.ts','pnpm-lock.yaml','.github/workflows/deploy.yml','infrastructure/nginx/site.conf']) {
    assert.equal(reviewScope([row(css),row(p)]).recommendation,full,p);
    assert.equal(reviewScope([row(p)]).recommendation,full,p);
  }
});
test('deletion, new file, executable, symlink, submodule, malformed and unknown paths fail closed', () => {
  for(const r of [row(css,'D','100644','000000'),row(css,'A','000000','100644'),row(css,'M','100644','100755'),row(css,'T','100644','120000'),row(css,'M','160000','160000'),row('apps/web/src/app/../hidden.css'),row('apps/web/src/app/odd\nname.css'),row('other/style.css')]) {
    assert.equal(reviewScope([r]).recommendation,full);
  }
});
test('documentation is advisory; empty diff gives no authority', () => {
  assert.equal(reviewScope([row('docs/runbooks/example.md')]).recommendation,'DOCUMENTATION_REVIEW_CANDIDATE');
  assert.equal(reviewScope([]).recommendation,'NO_TREE_CHANGES');
  assert.equal(reviewScope([]).authorizesDeployment,false);
});
test('raw parser requires complete records and rejects duplicates', () => {
  const h=':100644 100644 '+'a'.repeat(40)+' '+'b'.repeat(40)+' M';
  assert.deepEqual(parseRawDiff(h+'\0'+css+'\0'),[row(css)]);
  assert.throws(()=>parseRawDiff(h+'\0'+css));
  assert.throws(()=>parseRawDiff((h+'\0'+css+'\0').repeat(2)));
  assert.throws(()=>parseRawDiff('bad\0'+css+'\0'));
});
test('real git range includes a deleted protected file and both sides of a move', () => {
  const d=mkdtempSync(join(tmpdir(),'irexpro-scope-test-'));
  const git=(...args)=>execFileSync('git',args,{cwd:d,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  try {
    git('init','-q');git('config','user.name','Scope test');git('config','user.email','test@example.invalid');
    mkdirSync(join(d,'apps/web/src/app/trade'),{recursive:true});
    mkdirSync(join(d,'apps/api/src'),{recursive:true});
    writeFileSync(join(d,css),'body{}');
    writeFileSync(join(d,'apps/api/src/risk.ts'),'export {}');
    git('add','.');git('commit','-qm','base');
    const base=git('rev-parse','HEAD');
    writeFileSync(join(d,css),'body { color: black }');
    git('add','.');git('commit','-qm','css');
    const ui=git('rev-parse','HEAD');
    assert.equal(reviewCommits(base,ui,d).recommendation,'PRESENTATION_REVIEW_CANDIDATE');
    renameSync(join(d,'apps/api/src/risk.ts'),join(d,'apps/web/src/app/trade/moved.css'));
    git('add','-A');git('commit','-qm','move');
    const final=git('rev-parse','HEAD'), r=reviewCommits(base,final,d);
    assert.equal(r.recommendation,full);
    assert.ok(r.files.some(x=>x.path==='apps/api/src/risk.ts'&&x.status==='D'));
    assert.ok(r.files.some(x=>x.path.endsWith('moved.css')&&x.status==='A'));
    assert.throws(()=>reviewCommits(final,base,d));
    assert.throws(()=>reviewCommits('HEAD',final,d));
  } finally {rmSync(d,{recursive:true,force:true});}
});
