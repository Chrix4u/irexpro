import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { planReleaseReview } from './plan-release-review.mjs';

test('exact full range, no automatic activation and no changed requirements', () => {
  const d = mkdtempSync(join(tmpdir(), 'irexpro-release-plan-'));
  const git = (...args) => execFileSync('git', args, { cwd: d, encoding: 'utf8', stdio: ['ignore','pipe','pipe'] }).trim();
  try {
    git('init','-q'); git('config','user.name','Release plan test'); git('config','user.email','test@example.invalid');
    mkdirSync(join(d,'apps/web/src/app'),{recursive:true});mkdirSync(join(d,'apps/api/src'),{recursive:true});
    const css=join(d,'apps/web/src/app/theme.css'),risk=join(d,'apps/api/src/risk.ts');
    writeFileSync(css,'body{}');writeFileSync(risk,'export {};');git('add','.');git('commit','-qm','base');const base=git('rev-parse','HEAD');
    writeFileSync(css,'body { color: black }');git('add','.');git('commit','-qm','style');const ui=git('rev-parse','HEAD');
    const p=planReleaseReview(base,ui,d);
    assert.equal(p.preparation,'PRESENTATION_REVIEW_ISOLATED_FRONTEND_REHEARSAL_CANDIDATE');
    for(const k of ['authorizesDeployment','changesProductionRequirements','automaticTradingActivation','separateFrontendProductionPathAvailable']) assert.equal(p[k],false);
    assert.equal(p.authority,'NONE');assert.equal(p.reuseOnlyIfExactRevisionAndStillValid,true);
    assert.equal(planReleaseReview(ui,ui,d).preparation,'NO_TREE_CHANGES_REVIEW_NEED_FOR_RELEASE');
    writeFileSync(risk,'export const changed = true;');git('add','.');git('commit','-qm','protected');const end=git('rev-parse','HEAD');
    assert.equal(planReleaseReview(base,end,d).preparation,'FULL_EXISTING_RELEASE_PREPARATION');
    assert.throws(()=>planReleaseReview(end,base,d));
    assert.throws(()=>planReleaseReview('HEAD',end,d));
  } finally {rmSync(d,{recursive:true,force:true});}
});
