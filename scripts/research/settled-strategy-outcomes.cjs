'use strict';

// Descriptive inventory of historical settled trade records only.
// No network, broker, database, model or execution dependencies.
const { readFileSync } = require('node:fs');
const SCALE = 100000000n;
function decimal(value) {
  if (typeof value !== 'string' || !/^[+-]?\d+(?:\.\d{1,8})?$/.test(value)) return null;
  const [whole, fraction=''] = value.replace(/^[+-]/,'').split('.');
  return (value.startsWith('-')?-1n:1n)*(BigInt(whole)*SCALE+BigInt(fraction.padEnd(8,'0')));
}
function format(value) {
  const abs = value<0n?-value:value;
  return (value<0n?'-':'')+(abs/SCALE).toString()+'.'+(abs%SCALE).toString().padStart(8,'0');
}
function date(value) {
  const result=typeof value==='string'?Date.parse(value):NaN;
  if (!Number.isFinite(result)) throw Error('INVALID_TIMESTAMP');
  return result;
}
function label(value) {
  if (typeof value!=='string'||!value.trim()) throw Error('MISSING_SCOPE');
  return value;
}
function summarize(input) {
  if (!input||!Array.isArray(input.rows)) throw Error('INVALID_ROWS');
  const from=date(input.from),through=date(input.through);
  if(from>through) throw Error('INVALID_WINDOW');
  const modelVersion=label(input.modelVersion);
  const groups=new Map(),seen=new Set();
  let excludedVersion=0,excludedStatus=0;
  for (const row of input.rows) {
    const id=label(row.observationKey);
    if(seen.has(id)) throw Error('DUPLICATE_TRADE');
    seen.add(id);
    if(row.modelVersion!==modelVersion){excludedVersion++;continue;}
    if(row.status!=='CLOSED'){excludedStatus++;continue;}
    if(date(row.closedAt)<from||date(row.closedAt)>through) throw Error('OUTSIDE_WINDOW');
    const ownerScope=label(row.ownerScope),accountScope=label(row.accountScope);
    const accountType=row.accountType;
    if(!['LIVE','DEMO','PAPER'].includes(accountType)) throw Error('INVALID_ENVIRONMENT');
    const currency=typeof row.currency==='string'&&/^[A-Z]{3}$/.test(row.currency)?row.currency:null;
    const route=typeof row.route==='string'&&row.route.trim()?row.route:'UNATTRIBUTED';
    const key=JSON.stringify([ownerScope,accountScope,accountType,currency,route]);
    let g=groups.get(key);
    if(!g){g={ownerScope,accountScope,accountType,currency,route,closed:0,complete:0,unresolved:0,wins:0,losses:0,flat:0,net:0n,positiveNet:0n,negativeNet:0n};groups.set(key,g);}
    g.closed++;
    const pnl=decimal(row.realisedPnl),commission=decimal(row.commission),swap=decimal(row.swap);
    if(!currency||pnl===null||commission===null||swap===null){g.unresolved++;continue;}
    const net=pnl+commission+swap;
    g.complete++;g.net+=net;
    if(net>0n){g.wins++;g.positiveNet+=net;}
    else if(net<0n){g.losses++;g.negativeNet-=net;}
    else g.flat++;
  }
  return {artifact:'settled-strategy-outcomes-v1',executionAuthority:'NONE',modifiesExecution:false,from:input.from,through:input.through,modelVersion,
    inputRows:input.rows.length,excludedVersion,excludedStatus,
    interpretation:'Descriptive recorded outcomes only. No strategy ranking, qualification, execution, independent episode or out-of-sample claim.',
    groups:[...groups.entries()].sort(([a],[b])=>a.localeCompare(b)).map(([,g])=>({...g,
      net:g.complete?format(g.net):null,positiveNet:g.complete?format(g.positiveNet):null,negativeNet:g.complete?format(g.negativeNet):null}))};
}
module.exports={summarize};
if(require.main===module){
  try{
    if(process.argv.length!==3)throw Error('USAGE: node settled-strategy-outcomes.cjs <private-redacted-json>');
    console.log(JSON.stringify(summarize(JSON.parse(readFileSync(process.argv[2],'utf8'))),null,2));
  }catch(e){console.error(e.message);process.exitCode=1;}
}
