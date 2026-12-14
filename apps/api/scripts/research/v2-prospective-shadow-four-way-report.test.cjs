'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const {hash}=require('./v2-prospective-shadow.cjs');
const {runPlannedFourWay}=require('./v2-prospective-shadow-four-way.cjs');
const {renderReport}=require('./v2-prospective-shadow-four-way-report.cjs');
const startAt=Date.UTC(2026,0,2,10);
const plan={studyType:'EXPLORATORY',sourceCommit:'a'.repeat(40),startAt,endAt:startAt+7200000,
 scopes:[{scopeHash:hash(['demo']),accountType:'DEMO'}],instruments:['EURUSD'],roundTripExtraPips:{EURUSD:.5}};
test('empty cohort is explicit and does not invent performance',()=>{
 const html=renderReport(runPlannedFourWay([],plan));
 assert.ok(html.includes('No measured observations'));
 assert.ok(html.includes('Research only'));
 assert.ok(html.includes('not broker fills'));
 assert.ok(!html.includes('<script'));
});
test('renderer escapes untrusted labels and refuses non-research input',()=>{
 const report=runPlannedFourWay([],plan);
 report.plan.sourceCommit='<img src=x onerror=alert(1)>';
 report.selectionExclusions={'<script>alert(1)</script>':1};
 const html=renderReport(report);
 assert.ok(html.includes('&lt;img'));assert.ok(html.includes('&lt;script&gt;'));
 assert.ok(!html.includes('<img'));assert.ok(!html.includes('<script'));
 assert.throws(()=>renderReport({...report,authority:'LIVE'}),/EXPECTED_PLANNED_RESEARCH_REPORT/);
});
test('CLI reads JSON on stdin, returns deterministic report, and fails closed on malformed input',()=>{
 const cli=path.join(__dirname,'v2-prospective-shadow-four-way-report.cjs');
 const invoke=(format,input)=>spawnSync(process.execPath,[cli,format],{input,encoding:'utf8',timeout:5000});
 const result=invoke('--json',JSON.stringify({records:[],plan}));
 assert.equal(result.status,0,result.stderr);assert.equal(JSON.parse(result.stdout).measured,0);
 const html=invoke('--html',JSON.stringify({records:[],plan}));
 assert.equal(html.status,0,html.stderr);assert.ok(html.stdout.startsWith('<!doctype html>'));
 const invalid=invoke('--json','{');assert.equal(invalid.status,1);assert.equal(invalid.stdout,'');
 assert.ok(invalid.stderr.includes('RESEARCH_REPORT_FAILED'));
});
