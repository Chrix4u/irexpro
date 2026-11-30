'use strict';
// Read-only narrow single-fill lineage check. Persisted provider evidence is
// not an independently downloaded broker statement, nor release certification.
const SQL = `WITH cohort AS (
  SELECT t.*, b.account_type
  FROM trading.trades t
  JOIN broker.broker_connections b ON b.id=t.broker_connection_id AND b.user_id=t.user_id
  WHERE t.user_id=$1 AND b.broker_id='pepperstone-ctrader'
    AND b.account_type IN ('DEMO','LIVE') AND t.status='CLOSED'
    AND t.closed_at >= $2 AND t.closed_at < $3
  ORDER BY t.closed_at,t.id LIMIT $4
), proof AS (
  SELECT t.account_type,t.account_currency,
    coalesce(t.external_position_id,'')<>'' AND coalesce(t.external_order_id,'')<>'' AS trade_refs_present,
    t.realised_pnl IS NOT NULL AND t.commission IS NOT NULL AND t.swap IS NOT NULL AS cost_fields_present,
    coalesce(t.external_position_id,'')<>'' AND coalesce(t.external_order_id,'')='' AS missing_entry_ref,
    (SELECT count(*)::int FROM trading.orders o WHERE o.trade_id=t.id AND o.user_id=t.user_id
      AND o.broker_connection_id=t.broker_connection_id) AS linked_orders,
    (SELECT count(*)::int FROM trading.orders o WHERE o.trade_id=t.id AND o.user_id=t.user_id
      AND o.broker_connection_id=t.broker_connection_id AND o.id=t.order_id AND o.direction=t.direction
      AND o.order_kind='MARKET' AND o.status='FILLED' AND o.instrument=t.instrument
      AND o.requested_quantity=t.lot_size AND o.filled_quantity=t.lot_size AND o.avg_fill_price=t.fill_price
      AND coalesce(o.provider_order_id,'')<>'' AND coalesce(o.provider_deal_id,'')<>''
      AND coalesce(o.provider_position_id,'')<>'' AND o.provider_position_id=t.external_position_id
      AND (t.external_order_id IS NULL OR t.external_order_id='' OR o.provider_order_id=t.external_order_id)
      AND (SELECT count(*) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=1
      AND EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id
        AND f.broker_connection_id=o.broker_connection_id AND f.evidence_class='PROVIDER_DEAL'
        AND f.provider_order_id=o.provider_order_id AND f.provider_position_id=o.provider_position_id
        AND f.provider_deal_id=o.provider_deal_id AND f.quantity=o.filled_quantity AND f.price=o.avg_fill_price)
    ) AS proven_entries,
    (SELECT count(*)::int FROM trading.orders o WHERE o.trade_id=t.id AND o.user_id=t.user_id
      AND o.broker_connection_id=t.broker_connection_id AND o.id<>t.order_id
      AND ((o.direction='BUY' AND t.direction='SELL') OR (o.direction='SELL' AND t.direction='BUY'))
      AND o.order_kind='MARKET' AND o.status='FILLED' AND o.instrument=t.instrument
      AND o.requested_quantity=t.lot_size AND o.filled_quantity=t.lot_size AND o.avg_fill_price=t.exit_price
      AND coalesce(o.provider_order_id,'')<>'' AND coalesce(o.provider_deal_id,'')<>''
      AND coalesce(o.provider_position_id,'')<>'' AND o.provider_position_id=t.external_position_id
      AND (SELECT count(*) FROM trading.order_fill_evidence f WHERE f.order_id=o.id)=1
      AND EXISTS(SELECT 1 FROM trading.order_fill_evidence f WHERE f.order_id=o.id
        AND f.broker_connection_id=o.broker_connection_id AND f.evidence_class='PROVIDER_DEAL'
        AND f.provider_order_id=o.provider_order_id AND f.provider_position_id=o.provider_position_id
        AND f.provider_deal_id=o.provider_deal_id AND f.quantity=o.filled_quantity AND f.price=o.avg_fill_price)
    ) AS proven_closes FROM cohort t
) SELECT * FROM proof`;

function summarize(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!['DEMO','LIVE'].includes(row.account_type)) throw Error('INVALID_ENVIRONMENT');
    const key = JSON.stringify([row.account_type,row.account_currency]);
    if (!groups.has(key)) groups.set(key, { accountType:row.account_type,
      currency:row.account_currency,closed:0,completeCostFields:0,tradeRefsPresent:0,
      missingEntryRefWithStoredProof:0,missingEntryRefWithoutStoredProof:0,
      otherMissingTradeRef:0,exactSingleFillLineage:0,outsideNarrowProof:0 });
    const g=groups.get(key);
    const exact = row.linked_orders===2 && row.proven_entries===1 && row.proven_closes===1;
    g.closed++;
    if(row.cost_fields_present===true)g.completeCostFields++;
    if(exact)g.exactSingleFillLineage++;else g.outsideNarrowProof++;
    if(row.trade_refs_present===true)g.tradeRefsPresent++;
    else if(row.missing_entry_ref===true){
      if(exact)g.missingEntryRefWithStoredProof++;else g.missingEntryRefWithoutStoredProof++;
    }else g.otherMissingTradeRef++;
  }
  return {artifact:'closed-trade-reference-evidence-ro-v1',readOnly:true,
    independentBrokerStatementVerified:false,certificationEligible:false,
    limitation:'Narrow exact single-fill entry/exit ledger lineage only; multi-fill and external closes require separate proof. No inference of missing identifiers.',
    groups:[...groups.values()]};
}
function selfTest(){
  const assert=require('node:assert/strict');
  const x={account_type:'DEMO',account_currency:'USD',cost_fields_present:true,
    trade_refs_present:false,missing_entry_ref:true,linked_orders:2,proven_entries:1,proven_closes:1};
  const r=summarize([x,{...x,proven_closes:0},{...x,linked_orders:3},
    {...x,trade_refs_present:true,missing_entry_ref:false},
    {...x,missing_entry_ref:false},{...x,account_type:'LIVE',cost_fields_present:false}]);
  const d=r.groups[0];assert.equal(d.closed,5);assert.equal(d.missingEntryRefWithStoredProof,1);
  assert.equal(d.missingEntryRefWithoutStoredProof,2);assert.equal(d.otherMissingTradeRef,1);
  assert.equal(d.tradeRefsPresent,1);assert.equal(d.exactSingleFillLineage,3);
  assert.equal(d.outsideNarrowProof,2);assert.equal(r.groups[1].completeCostFields,0);
  assert.equal(r.certificationEligible,false);assert.equal(r.independentBrokerStatementVerified,false);
  assert.throws(()=>summarize([{...x,account_type:'PAPER'}]));
  console.log('closed-trade reference evidence self-test passed');
}
async function main(){
  if(process.argv.length===3&&process.argv[2]==='--self-test')return selfTest();
  const args=process.argv.slice(2);
  if(args.length!==2||!args.every(x=>/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(x)))throw Error('EXPECTED_FIXED_UTC_WINDOW');
  const [from,to]=args.map(x=>Date.parse(x));
  if(!Number.isFinite(from)||!Number.isFinite(to)||from>=to||to>Date.now()||to-from>7*86400000)throw Error('INVALID_WINDOW');
  const fs=require('node:fs'),path=require('node:path');
  const api=path.resolve(__dirname,'../..');
  const e=require('dotenv').parse(fs.readFileSync(path.join(api,'.env')));
  if(!/^[0-9a-f-]{36}$/i.test(e.VPS_FOREX_SCANNER_USER_ID||''))throw Error('OWNER_NOT_CONFIGURED');
  const db=new(require('pg').Client)({host:e.DB_HOST,port:Number(e.DB_PORT||5432),database:e.DB_NAME,user:e.DB_USER,password:e.DB_PASSWORD,
    ssl:e.DB_SSL==='true'?{rejectUnauthorized:false}:false,statement_timeout:10000,connectionTimeoutMillis:4000,
    application_name:'irexpro_closed_reference_readonly'});
  try{
    await db.connect();await db.query('BEGIN READ ONLY');
    const rows=(await db.query(SQL,[e.VPS_FOREX_SCANNER_USER_ID,new Date(from),new Date(to),1001])).rows;
    if(rows.length>1000)throw Error('WINDOW_TOO_LARGE');
    console.log(JSON.stringify({from:args[0],cutoff:args[1],...summarize(rows)},null,2));
    await db.query('ROLLBACK');
  }finally{await db.end().catch(()=>{});}
}
if(require.main===module)main().catch(()=>{console.error('CLOSED_TRADE_REFERENCE_AUDIT_FAILED');process.exitCode=1;});
module.exports={SQL,summarize};
