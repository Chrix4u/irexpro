'use strict';
// Read-only, account-scoped native M5 continuity diagnostics. No broker calls,
// execution authority, account IDs, prices or credentials in the report.
const M5 = 300000;
const WARMUP = 150;
const SOURCE = 'ctrader-broker-native';
function diagnose(rows, now) {
  let missing = 0, discontinuities = 0, invalid = 0, trailing = 0;
  let last = null;
  for (const r of rows) {
    const t = new Date(r.bucket_time).getTime();
    const values = [r.open,r.high,r.low,r.close].map(v => v == null || v === '' ? NaN : Number(v));
    const [o,h,l,c] = values;
    const valid = Number.isSafeInteger(t) && t % M5 === 0 && t + M5 <= now &&
      r.source === SOURCE && values.every(v => Number.isFinite(v) && v > 0) &&
      l <= Math.min(o,c) && h >= Math.max(o,c);
    const continuous = last !== null && t-last === M5;
    if (last !== null && !continuous) {
      discontinuities++;
      if (Number.isSafeInteger(t) && t > last && (t-last)%M5 === 0) missing += (t-last)/M5-1;
    }
    if (!valid) { invalid++; trailing = 0; }
    else trailing = continuous ? trailing+1 : 1;
    last = Number.isSafeInteger(t) ? t : null;
  }
  const ageMs = last === null ? null : now-last-M5;
  return { rows:rows.length, missing, discontinuities, invalid, trailing,
    warmupRemaining:Math.max(0,WARMUP-trailing), ageMs,
    status:rows.length<WARMUP ? 'WARMUP_INCOMPLETE' :
      invalid || discontinuities ? 'BAR_GAP_OR_INVALID' :
      ageMs === null || ageMs < 0 || ageMs > 120000 ? 'STALE_OR_FUTURE_BAR' : 'READY' };
}
function selfTest() {
  const assert = require('node:assert/strict');
  const rows = Array.from({length:150},(_,i)=>({bucket_time:new Date(i*M5),open:1,high:2,low:1,close:2,source:SOURCE}));
  const now=150*M5;
  assert.equal(diagnose(rows,now).status,'READY');
  assert.equal(diagnose(rows,now+120001).status,'STALE_OR_FUTURE_BAR');
  assert.equal(diagnose(rows.slice(1),now).warmupRemaining,1);
  const gap=rows.map((r,i)=>({...r,bucket_time:new Date((i+(i>=50?103:0))*M5)}));
  const g=diagnose(gap,now+103*M5);
  assert.equal(g.missing,103); assert.equal(g.trailing,100);
  assert.equal(g.warmupRemaining,50); assert.equal(g.status,'BAR_GAP_OR_INVALID');
  const invalid=rows.map((r,i)=>i===100?{...r,source:'other'}:r);
  assert.equal(diagnose(invalid,now).invalid,1);
  assert.equal(diagnose(invalid,now).trailing,49);
  const malformed=rows.map((r,i)=>i===149?{...r,close:null}:r);
  assert.equal(diagnose(malformed,now).trailing,0);
  const duplicate=rows.map((r,i)=>i===149?{...r,bucket_time:rows[148].bucket_time}:r);
  assert.equal(diagnose(duplicate,now).discontinuities,1);
  console.log('native context continuity: 7 synthetic cases passed');
}
async function main() {
  if(process.argv.includes('--self-test')) return selfTest();
  const fs=require('node:fs'),path=require('node:path');
  const env=require('dotenv').parse(fs.readFileSync(path.resolve(__dirname,'../../.env')));
  if(!env.VPS_FOREX_SCANNER_USER_ID) throw Error('OWNER_NOT_CONFIGURED');
  const {Client}=require('pg');
  const db=new Client({host:env.DB_HOST,port:Number(env.DB_PORT||5432),database:env.DB_NAME,user:env.DB_USER,password:env.DB_PASSWORD,
    ssl:env.DB_SSL==='true'?{rejectUnauthorized:false}:false,options:'-c default_transaction_read_only=on',statement_timeout:5000,connectionTimeoutMillis:5000});
  await db.connect();
  try {
    await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const scopes=(await db.query("SELECT DISTINCT b.id,b.account_type FROM broker.broker_connections b JOIN trading.trading_sessions s ON s.broker_connection_id=b.id AND s.user_id=b.user_id WHERE b.user_id=$1 AND b.broker_id='pepperstone-ctrader' AND b.account_type IN ('DEMO','LIVE') AND b.status='CONNECTED' AND b.deleted_at IS NULL AND s.status='ACTIVE'",[env.VPS_FOREX_SCANNER_USER_ID])).rows;
    const result={readOnly:true,authority:'NONE',sourceStatus:scopes.length===1?'UNIQUE_ACTIVE_SOURCE':'NO_UNIQUE_ACTIVE_SOURCE',instruments:{}};
    if(scopes.length===1){
      const now=Date.now();
      for(const pair of ['AUDUSD','EURUSD','USDCAD','USDJPY']){
        const rows=(await db.query("SELECT bucket_time,open,high,low,close,source FROM market_data.provider_quote_candles WHERE connection_id=$1 AND instrument=$2 AND timeframe='M5' AND bucket_time+INTERVAL '5 minutes'<=$3::timestamptz ORDER BY bucket_time DESC LIMIT 150",[scopes[0].id,pair,new Date(now).toISOString()])).rows.reverse();
        result.instruments[pair]=diagnose(rows,now);
      }
    }
    await db.query('ROLLBACK');
    console.log(JSON.stringify(result,null,2));
  } finally { await db.end(); }
}
if(require.main===module)main().catch(()=>{console.error('NATIVE_CONTEXT_CONTINUITY_FAILED');process.exitCode=1;});
module.exports={diagnose};
