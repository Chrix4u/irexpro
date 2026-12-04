'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');

const COLLECTORS=[
 'audit-pepperstone-main-counter-virtual.cjs',
 'audit-pepperstone-forward-direction-calibration.cjs',
 'collect-pepperstone-native-quote-snapshots.cjs',
 'collect-owner-demo-forming-candle-snapshots.cjs',
 'owner-demo-forming-candle-forward-shadow.cjs',
 'audit-owner-demo-prospective-candle-outcomes.cjs',
 'collect-owner-demo-m5-asof-context.cjs',
 'run-owner-demo-m5-quote-context-readiness.cjs',
 'collect-owner-demo-prospective-entry-timing.cjs',
 'watch-owner-demo-net-r-walkforward.cjs',
 'watch-owner-demo-entry-blockers.cjs',
 'watch-owner-demo-loss-pattern-shadow.cjs',
 'watch-owner-demo-low-peak-profit-shadow.cjs',
 'watch-owner-demo-usd-crosspair-forward.cjs',
 'watch-owner-demo-usd-trade-alignment.cjs',
 'audit-pepperstone-sampled-exit-path.cjs',
 'audit-owner-demo-drawdown-guard-postexit.cjs',
 'watch-owner-demo-recovery-risk-shadow.cjs',
 'watch-owner-demo-weak-reversal-ceiling-forward.cjs',
];

test('all 19 shadow collectors expose both termination signals and a final drain watermark',()=>{
 for(const file of COLLECTORS){
  const source=fs.readFileSync(path.join(__dirname,file),'utf8');
  assert.match(source,/SIGTERM/,`${file}: SIGTERM handler missing`);
  assert.match(source,/SIGINT/,`${file}: SIGINT handler missing`);
  assert.match(source,/DRAINED/,`${file}: final drain watermark missing`);
  assert.doesNotMatch(source,/process\.exit\(0\)/,`${file}: forced normal-shutdown exit remains`);
 }
});

test('collector inventory is unique and covers the documented 19-process scope',()=>{
 assert.equal(COLLECTORS.length,19);
 assert.equal(new Set(COLLECTORS).size,19);
});

test('forming-candle scorer drains active stage before terminating scorer and closing database',()=>{
 const source=fs.readFileSync(path.join(__dirname,'owner-demo-forming-candle-forward-shadow.cjs'),'utf8');
 const start=source.indexOf('const stop=()=>{if(stopPromise)');
 assert.notEqual(start,-1,'idempotent stop function missing');
 const stop=source.slice(start,source.indexOf("process.once('SIGINT'",start));
 const wait=stop.indexOf('while(busy)');
 const scorer=stop.indexOf('await scorer.stop()');
 const close=stop.indexOf('await db.end()');
 assert.ok(wait>=0&&scorer>wait&&close>scorer,'must finish active stage, then stop scorer, then close DB');
});

test('startup signals are installed before the first database connection on collectors with asynchronous startup',()=>{
 const files=[
  'collect-pepperstone-native-quote-snapshots.cjs',
  'owner-demo-forming-candle-forward-shadow.cjs',
  'collect-owner-demo-prospective-entry-timing.cjs',
  'watch-owner-demo-loss-pattern-shadow.cjs',
 ];
 for(const file of files){
  const source=fs.readFileSync(path.join(__dirname,file),'utf8');
  const signal=source.indexOf("process.once('SIGTERM'");
  const connect=source.indexOf('const connecting=');
  assert.ok(signal>=0,`${file}: early SIGTERM handler missing`);
  assert.ok(connect>=0,`${file}: connection promise missing`);
  assert.ok(signal<connect,`${file}: termination handler must precede the initial database connection`);
  assert.match(source,/if\(startupSignal\)\{[\s\S]{0,360}?(?:db|c)\.end\(\)/,`${file}: early startup drain must close its database connection`);
  assert.match(source,/stopNow=stop;if\(startupSignal\)/,`${file}: queued startup signal must be handed to the completed stop routine`);
 }
});


test('forming-candle collector installs signal handlers before yielding from its initial cycle',()=>{
 const source=fs.readFileSync(path.join(__dirname,'collect-owner-demo-forming-candle-snapshots.cjs'),'utf8');
 const handler=source.indexOf("process.once('SIGINT',()=>void stop())");
 const initial=source.indexOf('await step();');
 assert.ok(handler>=0&&initial>handler,'signal handlers must be registered before the initial awaited step yields to the event loop');
 assert.match(source,/while\(active\)[\s\S]{0,120}setImmediate/,'drain watermark must wait for any active synchronous cycle to finish');
 assert.match(source,/if\(!stopping\)interval=setInterval/,'a signal during initial startup must prevent the watch timer from being created');
});
