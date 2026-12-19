import './use-test-policy.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {request as httpRequest} from 'node:http';
import {Readable} from 'node:stream';
import {DatabaseSync} from 'node:sqlite';
import {openRunStore} from './run-store.mjs';
import {planRun} from './lifecycle.mjs';
import {brokerHandler,createLoopbackBroker} from './broker-http.mjs';
import {subconsciousInference} from './provider-adapters.mjs';

const completion={id:'one',model:'test',choices:[{message:{role:'assistant',content:'same answer'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}};
const body={model:'test',messages:[{role:'user',content:'hello'}],max_tokens:10,symphony_call_id:'a'.repeat(32)};
function setup(t,budget=1000000){
 const dir=mkdtempSync(join(tmpdir(),'model-calls-')),path=join(dir,'runs.sqlite');
 let store=openRunStore(path);
 const now=Date.now(),claim={service:'symphony',id:30,claim_id:5,ready_revision:1,text_hash:'sha256:'+'a'.repeat(64),nonce:'b'.repeat(32),expires_at:new Date(now+600000).toISOString()};
 const plan=planRun(claim,{name:'montymi/sesh',commit:'c'.repeat(40)},now);
 store.reserve(plan,claim,now);store.mark('starting',plan.name,'reserved',now);store.mark('running',plan.name,'starting',now);
 const token=store.grantBroker(plan.name,{models:['test'],maxOutputTokens:10,totalUnits:1000000000,reads:5,calls:1000},now);
 store.grantSpend(plan.name,budget,now);
 const op={runId:plan.name,requestId:body.symphony_call_id,kind:'model.infer',model:'test',chat:{messages:body.messages},maxOutputTokens:10};
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {get store(){return store;},path,plan,now,token,op,reopen(){store.close();store=openRunStore(path);return store;}};
}
const poll=id=>({symphony_call_id:id,symphony_poll:true});
const url=k=>`/runs/${k.plan.name}/v1/chat/completions`;
async function call(handler,k,payload,token=k.token){
 const req=Readable.from([Buffer.from(JSON.stringify(payload))]);
 Object.assign(req,{method:'POST',url:url(k),headers:{authorization:'Bearer '+token,'content-type':'application/json'}});
 const res={headersSent:false,writeHead(s){this.status=s;this.headersSent=true;},end(b){this.body=b?JSON.parse(b):undefined;}};
 await handler(req,res);return res;
}
async function state(k,id,wanted){
 const until=Date.now()+2000;
 while(Date.now()<until){const r=k.store.readModelCall(k.token,k.plan.name,id);if(r?.state===wanted)return r;await new Promise(r=>setTimeout(r,5));}
 assert.fail('call did not reach '+wanted);
}
const provider=(k,fetcher)=>subconsciousInference({token:'fake-upstream',baseURL:'https://provider.example/v1',model:'test',
 tariff:{inputPerMillion:1000000,outputPerMillion:1000000,overheadTokens:64},
 reserveSpend:(...a)=>k.store.reserveSpend(...a),settleSpend:(...a)=>k.store.settleSpend(...a),fetcher});

test('disconnect mid-call, reconnect and duplicate submission recover one result with one dispatch and charge',async t=>{
 const k=setup(t);let release,entered,dispatches=0;
 const gate=new Promise(r=>release=r),started=new Promise(r=>entered=r);
 const infer=provider(k,async()=>{dispatches++;entered();await gate;return new Response(JSON.stringify(completion));});
 const server=createLoopbackBroker({store:k.store,readFile:()=>assert.fail('file read'),infer});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>new Promise(r=>server.close(r)));
 const endpoint=`http://127.0.0.1:${server.address().port}${url(k)}`;
 const send=p=>fetch(endpoint,{method:'POST',headers:{authorization:'Bearer '+k.token,'content-type':'application/json'},body:JSON.stringify(p)});
 const first=await send(body);assert.equal(first.status,202);assert.equal((await first.json()).symphony_call_id,body.symphony_call_id);
 await started;
 // Drop an actual client socket while the upstream call remains outstanding.
 await new Promise((resolve,reject)=>{
  const req=httpRequest(endpoint,{method:'POST',headers:{authorization:'Bearer '+k.token,'content-type':'application/json'}},res=>{res.destroy();resolve();});
  req.on('error',reject);req.end(JSON.stringify(poll(body.symphony_call_id)));
 });
 assert.equal((await send(body)).status,202);assert.equal(dispatches,1);
 release();await state(k,body.symphony_call_id,'succeeded');
 const recovered=await send(poll(body.symphony_call_id));assert.equal(recovered.status,200);assert.deepEqual(await recovered.json(),completion);
 const duplicate=await send(body);assert.equal(duplicate.status,200);assert.deepEqual(await duplicate.json(),completion);
 assert.equal(dispatches,1);
 const usage=k.store.usageForRun(k.plan.name);assert.equal(usage.calls.length,1);assert.equal(usage.totals.charged,3);assert.equal(usage.totals.remainingMicrodollars,999997);
 assert.equal(k.store.readModelCall(k.token,k.plan.name,body.symphony_call_id).request,null);
});

test('same id with a different request conflicts without another debit or upstream call',async t=>{
 const k=setup(t);let count=0;
 const handler=brokerHandler({store:k.store,infer:async()=>{count++;return JSON.stringify(completion);}});
 assert.equal((await call(handler,k,body)).status,202);
 const other={...body,messages:[{role:'user',content:'different'}]};
 const conflict=await call(handler,k,other);assert.equal(conflict.status,409);assert.equal(conflict.body.error,'call_conflict');
 await state(k,body.symphony_call_id,'succeeded');assert.equal(count,1);
});

test('registration atomically reserves budget and independent handles cannot dispatch the same call twice',t=>{
 const k=setup(t),other=openRunStore(k.path);t.after(()=>other.close());
 assert.equal(k.store.registerModelCall(k.token,k.op).state,'queued');
 assert.equal(other.registerModelCall(k.token,k.op).state,'queued');
 assert.throws(()=>other.authorizeBroker(k.token,k.op));
 assert.equal(k.store.startModelCall(k.plan.name,k.op.requestId).requestId,k.op.requestId);
 assert.equal(other.startModelCall(k.plan.name,k.op.requestId),undefined);
});

test('completed results survive restart without dispatch or settlement replay',async t=>{
 const k=setup(t),handler=brokerHandler({store:k.store,infer:provider(k,async()=>new Response(JSON.stringify(completion)))});
 await call(handler,k,body);await state(k,body.symphony_call_id,'succeeded');
 const before=k.store.usageForRun(k.plan.name),store=k.reopen();assert.equal(store.recoverModelCalls(),0);
 const restarted=brokerHandler({store,infer:()=>assert.fail('must not resend')});
 assert.deepEqual((await call(restarted,k,body)).body,completion);
 assert.deepEqual(k.store.usageForRun(k.plan.name),before);
});

test('restart after dispatch intent marks uncertainty and retains the spend reservation; no blind resend',async t=>{
 const k=setup(t);k.store.registerModelCall(k.token,k.op);
 const op=k.store.startModelCall(k.plan.name,k.op.requestId);k.store.reserveSpend(op,100);
 const store=k.reopen();assert.equal(store.recoverModelCalls(),1);assert.equal(store.recoverModelCalls(),0);
 const handler=brokerHandler({store,infer:()=>assert.fail('ambiguous request must not resend')});
 for(const payload of [poll(k.op.requestId),body]){
  const response=await call(handler,k,payload);assert.equal(response.status,409);assert.equal(response.body.error,'upstream_outcome_unknown');
 }
 assert.equal(store.usageForRun(k.plan.name).totals.heldMicrodollars,100);
 assert.equal(store.usageForRun(k.plan.name).totals.remainingMicrodollars,999900);
 assert.equal(store.finishModelCall(k.plan.name,k.op.requestId,{result:JSON.stringify(completion)}),false);
});

test('a queued call survives restart and is dispatched once when its authorized worker reconnects',async t=>{
 const k=setup(t);k.store.registerModelCall(k.token,k.op);const store=k.reopen();assert.equal(store.recoverModelCalls(),0);
 let n=0;const handler=brokerHandler({store,infer:async()=>{n++;return JSON.stringify(completion);}});
 assert.equal((await call(handler,k,poll(k.op.requestId))).status,202);
 assert.equal((await call(handler,k,body)).status,202);
 await state(k,k.op.requestId,'succeeded');assert.equal(n,1);
});

test('wrong run/token, revocation, stopped run and signed deadline deny result access',t=>{
 const k=setup(t);k.store.registerModelCall(k.token,k.op);
 assert.throws(()=>k.store.readModelCall('0'.repeat(64),k.plan.name,k.op.requestId));
 assert.throws(()=>k.store.readModelCall(k.token,'sesh-'+'f'.repeat(64),k.op.requestId));
 assert.throws(()=>k.store.readModelCall(k.token,k.plan.name,k.op.requestId,k.plan.expiresAt-30000));
 k.store.mark('stopping',k.plan.name,'running');assert.throws(()=>k.store.readModelCall(k.token,k.plan.name,k.op.requestId));
 k.store.revokeBroker(k.plan.name);assert.throws(()=>k.store.registerModelCall(k.token,k.op));
});

test('hard refusal is durable and does not retry; unknown transport outcomes stay unknown',async t=>{
 for(const [status,wanted,error] of [[400,'failed','upstream_refused'],[500,'unknown','upstream_outcome_unknown']]){
  const k=setup(t);let n=0;
  const handler=brokerHandler({store:k.store,infer:provider(k,async()=>{n++;return new Response('{}',{status});})});
  await call(handler,k,body);await state(k,k.op.requestId,wanted);
  const result=await call(handler,k,body);assert.equal(result.body.error,error);assert.equal(result.status,status===400?422:409);assert.equal(n,1);
 }
});

test('polls cannot create calls or spend; malformed ids and mixed poll/create shapes refuse',async t=>{
 const k=setup(t),handler=brokerHandler({store:k.store,infer:()=>assert.fail('no dispatch')});
 assert.equal((await call(handler,k,poll(k.op.requestId))).status,404);
 for(const invalid of [poll('bad'),{...poll(k.op.requestId),model:'test'},{...body,symphony_call_id:'bad'}])
  assert.equal((await call(handler,k,invalid)).status,403);
 assert.equal(k.store.usageForRun(k.plan.name).totals.remainingMicrodollars,1000000);
 assert.equal(k.store.readModelCall(k.token,k.plan.name,k.op.requestId),undefined);
});

test('queued request storage is bounded before consuming more budget',t=>{
 const k=setup(t),large={...k.op,chat:{messages:[{role:'user',content:'x'.repeat(4*1024*1024)}]}};
 for(let i=1;i<=3;i++)k.store.registerModelCall(k.token,{...large,requestId:String(i).padStart(32,'0')});
 assert.throws(()=>k.store.registerModelCall(k.token,{...large,requestId:'4'.padStart(32,'0')}),{code:'call_store_full'});
 assert.equal(k.store.readModelCall(k.token,k.plan.name,'4'.padStart(32,'0')),undefined);
});

test('a monetary refusal never dispatches upstream and remains a hard refusal on reconnect',async t=>{
 const k=setup(t,1);
 const handler=brokerHandler({store:k.store,infer:provider(k,()=>assert.fail('no money, no upstream'))});
 await call(handler,k,body);await state(k,k.op.requestId,'failed');
 const result=await call(handler,k,poll(k.op.requestId));assert.equal(result.status,422);assert.equal(result.body.error,'spend_denied');
 assert.equal(k.store.usageForRun(k.plan.name).totals.remainingMicrodollars,1);
});

test('stopping clears sensitive stored requests and results while preserving identity tombstones',async t=>{
 const k=setup(t),handler=brokerHandler({store:k.store,infer:async()=>JSON.stringify(completion)});
 await call(handler,k,body);await state(k,k.op.requestId,'succeeded');
 k.store.mark('stopping',k.plan.name,'running');
 const db=new DatabaseSync(k.path,{readOnly:true});
 try{
  const row=db.prepare('SELECT state,request,result,fingerprint FROM model_calls').get();
  assert.equal(row.state,'expired');assert.equal(row.request,null);assert.equal(row.result,null);assert.equal(row.fingerprint.length,64);
 }finally{db.close();}
 assert.throws(()=>k.store.readModelCall(k.token,k.plan.name,k.op.requestId));
});
