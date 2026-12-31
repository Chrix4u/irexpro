/** TEST ONLY: replace only cTrader's socket transport with a shared synthetic
 * protocol server. The real client authenticates, correlates response IDs,
 * holds/disposes sessions and the real adapter constructs native proofs.
 * Never included in the production build, never opens a provider socket. */
'use strict';
const { createRequire } = require('node:module');
const { resolve, join } = require('node:path');
const { randomUUID } = require('node:crypto');
if (process.env.NODE_ENV !== 'test' ||
    process.env.IREXPRO_SYNTHETIC_NATIVE_TRANSPORT !== 'ci-disposable-only' ||
    process.env.DB_NAME !== 'irexpro_managed_boot_fixture' ||
    process.env.DB_HOST !== '127.0.0.1' ||
    process.env.DB_USER !== 'postgres' ||
    process.env.DB_PASSWORD !== 'ci_disposable_password' ||
    process.env.CTRADER_CLIENT_ID !== 'fixture-app-id' ||
    process.env.CTRADER_CLIENT_SECRET !== 'fixture-app-secret')
  throw Error('Synthetic cTrader transport requires disposable fixture');
const stagedRequire = createRequire(join(process.cwd(), 'package.json'));
stagedRequire('reflect-metadata');
const { Client } = stagedRequire('pg');
const native = resolve('dist/modules/broker/adapters/ctrader');
const {CTraderClientService} = stagedRequire(join(native,'ctrader-client.service.js'));
const {CTRADER_PAYLOAD_TYPE: T, CTRADER_ENVIRONMENT_URLS: URL} = stagedRequire(join(native,'ctrader-message-types.js'));

class SharedFixtureTransport {
  constructor() {
    this.id=randomUUID();
    this.transportGeneration=0;
    this.open=false;
    this.authenticated=false;
    this.accounts=new Set();
    this.queue=Promise.resolve();
  }
  async connect(url) {
    this.mode=Object.keys(URL).find(mode=>URL[mode]===url);
    if(!this.mode)throw Error('Fixture rejected provider host');
    this.connectedUrl=url;
    this.open=true;this.transportGeneration+=1;
    this.authenticated=false;this.accounts.clear();
  }
  isOpen(){return this.open;}
  onMessage(handler){this.onInbound=handler;}
  onClose(handler){this.closeHandler=handler;}
  onWriteFailure(handler){this.failureHandler=handler;}
  close(){this.open=false;this.accounts.clear();this.authenticated=false;}
  send(message){
    if(!this.open)throw Error('Fixture socket closed');
    if(message.payloadType===T.HEARTBEAT_EVENT)return;
    const generation=this.transportGeneration;
    this.queue=this.queue.then(async()=>{
      if(!this.open||generation!==this.transportGeneration)return;
      const response=await this.handle(message);
      if(this.open&&generation===this.transportGeneration)
        this.onInbound?.({...response,clientMsgId:message.clientMsgId});
    }).catch(()=>{
      if(this.open&&generation===this.transportGeneration)
        this.onInbound?.({clientMsgId:message.clientMsgId,payloadType:T.OA_ERROR_RES,payload:{errorCode:'INTERNAL_ERROR',description:'Synthetic transport refused'}});
    });
  }
  async handle(message){
    const body=message.payload??{};
    const payloadType=message.payloadType;
    const providerAccountId=body.ctidTraderAccountId??null;
    const db=new Client({host:'127.0.0.1',port:Number(process.env.DB_PORT??5432),database:'irexpro_managed_boot_fixture',user:'postgres',password:'ci_disposable_password'});
    await db.connect();
    let accepted=false;
    try{
      const respond=(type,payload)=>{accepted=true;return {payloadType:type,payload};};
      if(payloadType===T.APPLICATION_AUTH_REQ){
        if(this.authenticated||body.clientId!=='fixture-app-id'||body.clientSecret!=='fixture-app-secret')throw Error('Fixture app authentication refused');
        this.authenticated=true;
        return respond(T.APPLICATION_AUTH_RES,{});
      }
      if(!this.authenticated)throw Error('Fixture application session missing');
      if(payloadType===T.ACCOUNT_AUTH_REQ){
        const rows=(await db.query('SELECT account_id FROM trading.fixture_native_provider_accounts WHERE account_id=$1 AND mode=$2 AND synthetic_token=$3',[providerAccountId,this.mode,body.accessToken])).rows;
        if(rows.length!==1)throw Error('Fixture account authentication refused');
        this.accounts.add(providerAccountId);
        return respond(T.ACCOUNT_AUTH_RES,{ctidTraderAccountId:providerAccountId});
      }
      if(payloadType===T.GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ){
        const rows=(await db.query('SELECT account_id FROM trading.fixture_native_provider_accounts WHERE mode=$1 AND synthetic_token=$2',[this.mode,body.accessToken])).rows;
        if(rows.length!==1||!this.accounts.has(Number(rows[0].account_id)))throw Error('Fixture discovery refused');
        return respond(T.GET_ACCOUNTS_BY_ACCESS_TOKEN_RES,{ctidTraderAccount:rows.map(row=>({ctidTraderAccountId:Number(row.account_id),isLive:this.mode==='LIVE',brokerTitleShort:'Pepperstone'}))});
      }
      if(!this.accounts.has(providerAccountId))throw Error('Fixture account scope missing');
      const rows=(await db.query('SELECT positions,working_orders FROM trading.fixture_native_provider_accounts WHERE account_id=$1 AND mode=$2',[providerAccountId,this.mode])).rows;
      if(rows.length!==1)throw Error('Fixture provider account missing');
      switch(payloadType){
        case T.TRADER_REQ:
          return respond(T.TRADER_RES,{ctidTraderAccountId:providerAccountId,trader:{ctidTraderAccountId:providerAccountId,balance:1000000,moneyDigits:2,depositAssetId:1,leverageInCents:1000}});
        case T.ASSET_LIST_REQ:
          return respond(T.ASSET_LIST_RES,{ctidTraderAccountId:providerAccountId,asset:[{assetId:1,name:'USD'}]});
        case T.RECONCILE_REQ:
          if(body.returnProtectionOrders!==false)throw Error('Fixture proof must include raw non-protection working orders');
          return respond(T.RECONCILE_RES,{ctidTraderAccountId:providerAccountId,position:rows[0].positions,order:rows[0].working_orders});
        default:
          // All provider mutations are explicitly refused. Any attempted
          // order/cancel/modify/close will still be recorded and fail the test.
          throw Error('Fixture protocol operation refused');
      }
    }finally{
      try{
        await db.query('INSERT INTO trading.fixture_native_provider_observations(pid,transport_id,mode,payload_type,account_id,accepted) VALUES($1,$2,$3,$4,$5,$6)',[process.pid,this.id,this.mode,payloadType,providerAccountId,accepted]);
      }finally{await db.end();}
    }
  }
}
CTraderClientService.prototype.createTransport=function(){return new SharedFixtureTransport();};
// Even an unexpected credential-refresh path must never reach the internet.
CTraderClientService.prototype.exchangeToken=async()=>{throw Error('Fixture refuses any OAuth token mutation');};

// Disposable test-only event stimulus. Use the real DomainEventBus and
// projection/subscriber, rather than publishing a hand-built Redis envelope.
const { RealtimeService } = stagedRequire(resolve('dist/modules/realtime/realtime.service.js'));
const { DomainEventType } = stagedRequire(resolve('dist/modules/events/enums/domain-event-type.enum.js'));
const originalSetServer = RealtimeService.prototype.setServer;
RealtimeService.prototype.setServer = function (namespace) {
  originalSetServer.call(this, namespace);
  const service = this;
  namespace.on('connection', socket => {
    socket.on('fixture:notification', (body, ack) => {
      if (typeof ack !== 'function' || typeof socket.data.userId !== 'string' ||
          !socket.rooms.has('user:'+socket.data.userId) ||
          typeof body?.code !== 'string' || !/^[a-f0-9-]{36}$/.test(body.code)) return;
      service.eventBus.publish(DomainEventType.SYSTEM_NOTIFICATION, socket.data.userId, {
        title:'Synthetic notification',message:'Cross-process test only',severity:'INFO',code:body.code,
      });
      ack({status:'published'});
    });
  });
};
