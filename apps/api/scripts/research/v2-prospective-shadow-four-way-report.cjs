'use strict';
// Standalone research dashboard. Read an independently prepared export from
// stdin; write HTML or JSON to stdout. No network, DB, trading API or writes.
const {runPlannedFourWay}=require('./v2-prospective-shadow-four-way.cjs');
const ARMS=[['v1Original','V1 mirror · original'],['v1Reversed','V1 mirror · reversed'],
 ['v2Original','V2 · original'],['v2Reversed','V2 · reversed']];
const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const num=(x,d=2)=>Number.isFinite(x)?x.toFixed(d):'—';
const pct=x=>Number.isFinite(x)?num(x*100,1)+'%':'—';
const utc=x=>Number.isSafeInteger(x)&&Math.abs(x)<=8640000000000000?new Date(x).toISOString():'—';
function renderReport(report){
 if(report?.artifact!=='v2-four-way-fixed-horizon-quote-research-v1'||report.authority!=='NONE'||
    report.researchOnly!==true||!report.plan||!Array.isArray(report.groups))
   throw Error('EXPECTED_PLANNED_RESEARCH_REPORT');
 const groups=report.groups.map(g=>{
  const rows=ARMS.map(([key,label])=>{
   const a=g.arms[key],v=a.totalPips;
   return '<tr><th scope="row">'+escape(label)+'</th><td>'+num(a.signals,0)+'</td><td>'+num(a.abstentions,0)+'</td>'+
    '<td class="'+(v>0?'positive':v<0?'negative':'')+'">'+num(v)+'</td>'+
    '<td>'+num(a.meanPipsPerOpportunity)+'</td><td>'+pct(a.positiveRate)+'</td>'+
    '<td>'+num(a.profitFactorPips)+'</td><td>'+num(a.totalR)+'</td></tr>';
  }).join('');
  return '<section><h2>'+escape(g.accountType)+' · '+escape(g.instrument)+'</h2>'+
    '<p class="sub">Scope '+escape(String(g.scopeHash).slice(0,12))+' · '+num(g.measured,0)+' matched observations · '+
    num(report.plan.roundTripExtraPips[g.instrument])+' extra cost pips per signal</p>'+
    '<div class="scroll"><table><thead><tr><th>Research arm</th><th>Signals</th><th>Abstentions</th><th>Net assumed-cost pips</th>'+
    '<th>Pips / opportunity</th><th>Positive rate</th><th>Pip PF</th><th>Total R</th></tr></thead><tbody>'+rows+'</tbody></table></div></section>';
 }).join('');
 const counts=obj=>Object.entries(obj??{}).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>'<tr><th scope="row">'+escape(k)+'</th><td>'+num(v,0)+'</td></tr>').join('')||'<tr><td colspan="2">None recorded</td></tr>';
 return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
 '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; style-src &apos;unsafe-inline&apos;; base-uri &apos;none&apos;; form-action &apos;none&apos;">'+
 '<title>iRexPro · Four-way research report</title><style>'+
 'body{font:15px system-ui,sans-serif;background:#f4f6f9;color:#172133;margin:0;line-height:1.5}main{max-width:1250px;margin:auto;padding:24px}'+
 'h1{font-size:28px;margin:0 0 8px}h2{font-size:19px;margin:0 0 8px}.sub{color:#526076;font-size:14px}'+
 '.notice,section{background:white;border:1px solid #dce2eb;border-radius:12px;padding:18px;margin:16px 0}'+
 '.notice{border-left:4px solid #9b6600}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px}.metric{background:white;border:1px solid #dce2eb;border-radius:10px;padding:15px}.metric b{display:block;font-size:26px}'+
 'table{width:100%;border-collapse:collapse;white-space:nowrap}th,td{padding:10px;text-align:right;border-bottom:1px solid #e6eaf0}th:first-child,td:first-child{text-align:left}thead{background:#edf1f5}th{font-weight:600}.scroll{overflow-x:auto}.positive{color:#136947}.negative{color:#9e2731}code{overflow-wrap:anywhere}'+
 '</style></head><body><main><header><h1>iRexPro four-way research</h1><p class="sub">'+escape(report.plan.studyType)+' · '+escape(utc(report.plan.startAt))+' to '+escape(utc(report.plan.endAt))+'</p></header>'+
 '<div class="notice"><strong>Research only — no execution authority</strong><p>V1 is a research mirror, not actual production V1. Results use fixed-horizon quote marks and assumed costs, not broker fills or realized P&amp;L. Full costs and preregistration have not been independently authenticated. No model qualification or portfolio simulation is asserted.</p></div>'+
 '<div class="metrics">'+[['Input records',report.inputCount],['Selected',report.selectedCount],['Measured',report.measured],['Selection exclusions',report.selectionExcluded],['Selected quote exclusions',report.excluded]].map(([k,v])=>'<div class="metric">'+escape(k)+'<b>'+num(v,0)+'</b></div>').join('')+'</div>'+
 (groups||'<section><h2>No measured observations</h2><p>Missing or excluded evidence does not establish zero return.</p></section>')+
 '<section><h2>Selection exclusions</h2><div class="scroll"><table><tbody>'+counts(report.selectionExclusions)+'</tbody></table></div></section>'+
 '<section><h2>Selected observation exclusions</h2><div class="scroll"><table><tbody>'+counts(report.exclusions)+'</tbody></table></div></section>'+
 '<section><h2>Reproducibility</h2><p>Source commit: <code>'+escape(report.plan.sourceCommit)+'</code></p><p>Plan SHA-256: <code>'+escape(report.planSha256)+'</code></p><p>'+escape(report.selectionPolicy)+'</p><p class="sub">No pooled DEMO/LIVE or cross-account results. Abstention contributes zero only to the opportunity denominator. Undefined profit factor is shown as —.</p></section></main></body></html>';
}
async function main(args){
 if(args.length!==1||!['--json','--html'].includes(args[0]))throw Error('EXPECTED_REPORT_FORMAT');
 const chunks=[];let size=0;
 for await(const chunk of process.stdin){
  size+=chunk.length;if(size>32*1024*1024)throw Error('RESEARCH_INPUT_TOO_LARGE');chunks.push(chunk);
 }
 const input=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 const report=runPlannedFourWay(input.records,input.plan);
 process.stdout.write(args[0]==='--html'?renderReport(report)+'\n':JSON.stringify(report,null,2)+'\n');
}
if(require.main===module)main(process.argv.slice(2)).catch(()=>{console.error('RESEARCH_REPORT_FAILED');process.exitCode=1;});
module.exports={renderReport};
