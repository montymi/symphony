import "../use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "../run-store.mjs";
import {planRun} from "../lifecycle.mjs";
import {githubWriter} from "../github-writer.mjs";
import {reconcileDelivery} from "../reconcile.mjs";
import {fileScopeHash} from "../scope-policy.mjs";
import {passingReceipt} from "../test-support/validation.mjs";
import {createLoopbackBroker} from "../broker-http.mjs";
import {subconsciousInference} from "../provider-adapters.mjs";
import {request as httpRequest} from "node:http";
import {gitMock,commit} from "../test-support/github.mjs";

async function chargedCall(store,plan,t){
 assert.equal(typeof store.registerModelCall,"function","assemble #87 with #88/#89/#90 before running the batch release check");
 const token=store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits:1000000,reads:2,calls:3});store.grantSpend(plan.name,1000000);
 let entered,release,count=0;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 const completion={id:"one",model:"test",choices:[{message:{role:"assistant",content:"same answer"},finish_reason:"stop"}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}};
 const infer=subconsciousInference({token:"scripted-upstream",baseURL:"https://provider.example/v1",model:"test",tariff:{inputPerMillion:1000000,outputPerMillion:1000000,overheadTokens:64},
  reserveSpend:(...a)=>store.reserveSpend(...a),settleSpend:(...a)=>store.settleSpend(...a),fetcher:async()=>{count++;entered();await gate;return new Response(JSON.stringify(completion));}});
 const server=createLoopbackBroker({store,infer,readFile:()=>assert.fail("no file read")});await new Promise(r=>server.listen(0,"127.0.0.1",r));t.after(()=>new Promise(r=>server.close(r)));
 const endpoint=`http://127.0.0.1:${server.address().port}/runs/${plan.name}/v1/chat/completions`,id="a".repeat(32);
 const payload={model:"test",messages:[{role:"user",content:"hello"}],max_tokens:10,symphony_call_id:id};
 const send=p=>fetch(endpoint,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(p)});
 const first=await send(payload);assert.equal(first.status,202);await first.json();await started;
 await new Promise((resolve,reject)=>{const req=httpRequest(endpoint,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"}},res=>{res.destroy();resolve();});req.on("error",reject);req.end(JSON.stringify({symphony_call_id:id,symphony_poll:true}));});
 const retry=await send(payload);assert.equal(retry.status,202);await retry.json();assert.equal(count,1);release();
 const until=Date.now()+3000;while(store.readModelCall(token,plan.name,id)?.state!=="succeeded"){assert.ok(Date.now()<until);await new Promise(r=>setTimeout(r,5));}
 const recovered=await send({symphony_call_id:id,symphony_poll:true});assert.equal(recovered.status,200);assert.deepEqual(await recovered.json(),completion);
 const usage=store.usageForRun(plan.name);assert.equal(usage.calls.length,1);assert.equal(usage.totals.charged,3);assert.equal(count,1);
 console.log(JSON.stringify({phase:"model_reconnect",run:plan.name,upstreamCalls:count,settlements:usage.calls.length,charged:usage.totals.charged}));store.revokeBroker(plan.name);
}
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),"symphony-delivery-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const repo={name:"montymi/sesh",commit},scope={files:["a.py"],newFiles:[]},now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(now+600000).toISOString()};
 store.acquireDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)},now);
 claim.nonce=store.prepareClaim({ticketId:30,revision:1,textHash:claim.text_hash,repo:repo.name,commit,admissionDigest:"d".repeat(64),evidence:JSON.stringify({fileScopeHash:fileScopeHash(scope)})},now);
 const plan=planRun(claim,repo,now);store.reserve(plan,claim,now);
 store.mark("starting",plan.name,"reserved");store.mark("running",plan.name,"starting");await chargedCall(store,plan,t);
 store.mark("stopping",plan.name,"running");store.mark("stopped",plan.name,"stopping");
 store.beginDelivery(plan.name);
 const git=gitMock(),adapter=githubWriter({token:"write",readToken:"read",repo:repo.name,...scope,fetcher:git.fetcher});
 const write=async args=>{const prepared=await adapter.prepare(args),validation=passingReceipt(prepared);
  store.saveValidationReceipt(plan.name,prepared,validation);return adapter({...args,prepared,validation});};
 write.recover=adapter.recover;
 const journal={save:p=>store.saveDeliveryIntent(plan.name,p),attempt:()=>store.beginPRAttempt(plan.name)};
 let status="doing",pr,submits=0,transitions=0,dropSubmit=false;
 const client={readTicket:async()=>({id:30,ready_revision:1,text_hash:claim.text_hash,status}),
  submit:async receipt=>{
   assert.deepEqual(receipt.claim,claim);submits++;
   if(status==="review"){assert.equal(receipt.pr,pr);return true;}
   assert.equal(status,"doing");pr=receipt.pr;status="review";transitions++;
   if(dropSubmit)throw Error("lost submit response");return true;
  },claimTicket:()=>assert.fail("recovery claimed"),releaseClaim:()=>assert.fail("recovery released claim")};
 const runtime={recoverDelivery:write.recover};
 return {get store(){return store;},git,write,journal,claim,plan,runtime,client,
  args:{repo,claim,run:plan.name,title:"Approved ticket edit",session:"Sesh",replacements:{"a.py":"x=2\n"},journal},
  reopen(){store.close();store=openRunStore(path);},
  get submits(){return submits;},get transitions(){return transitions;},set status(s){status=s;},set dropSubmit(v){dropSubmit=v;},
  recover:options=>reconcileDelivery({store,client,runtime,log:()=>{},...options})};
}
const posts=k=>k.git.calls.filter(c=>c.method==="POST");
const crashAfter=(k,path)=>{
 let crashed=false;
 k.git.hook=(call)=>{
  if(call.method==="POST"&&call.path===path)crashed=true;
  if(crashed)throw Error("controller gone: secret provider text");
 };
};

for(const boundary of ["/git/refs","/pulls"]){
 test("restart after committed "+boundary+" adopts exact identity without a duplicate",async t=>{
  const k=await fixture(t);
  crashAfter(k,boundary);
  await assert.rejects(k.write(k.args));
  const intent=k.store.getDeliveryIntent(k.plan.name);assert.ok(intent.head);assert.equal(intent.base,commit);
  assert.equal(k.store.getDelivery(k.plan.name).state,"writing");
  k.reopen();k.git.hook=undefined;
  assert.deepEqual(await k.recover(),{released:true,code:"delivery_submitted"});
  assert.equal(k.store.dispatchRecovery(),undefined);assert.equal(k.transitions,1);assert.equal(k.submits,1);
  for(const path of ["/git/commits","/git/refs","/pulls"])assert.equal(posts(k).filter(c=>c.path===path).length,1);
  assert.equal(k.store.getDeliveryIntent(k.plan.name).payload,null);
  assert.equal(k.store.getDeliveryIntent(k.plan.name).head,intent.head);
  assert.equal(k.git.prs.length,1);assert.equal(k.git.prs[0].draft,true);
 });
}

test("the entire immutable identity is committed before any GitHub mutation",async t=>{
 const k=await fixture(t);let checked=0;
 k.git.hook=call=>{
  if(call.method!=="POST")return;
  const p=k.store.getDeliveryIntent(k.plan.name);checked++;
  assert.equal(p.run,k.plan.name);assert.equal(p.ticketId,30);assert.equal(p.revision,1);assert.equal(p.base,commit);
  assert.ok(p.head&&p.tree&&p.branch&&p.commit&&p.scope&&p.payload);
  assert.ok(!JSON.stringify(p).includes(k.claim.nonce));
  if(call.path==="/pulls")assert.equal(p.prAttempted,true);
 };
 await k.write(k.args);assert.equal(checked,5);
 const p=k.store.getDeliveryIntent(k.plan.name);
 for(const changed of [{...p,head:"f".repeat(40)},{...p,title:"different"},{...p,scope:{files:["other.py"],newFiles:[]}}])
  assert.throws(()=>k.store.saveDeliveryIntent(k.plan.name,changed));
 assert.equal(k.store.beginPRAttempt(k.plan.name),false);
});

test("lost Sesh submit response is retried as the exact old receipt, once remotely",async t=>{
 const k=await fixture(t),pr=await k.write(k.args);k.store.recordPR(k.plan.name,pr);k.dropSubmit=true;
 await assert.rejects(k.client.submit({claim:k.claim,pr}));
 k.reopen();const before=posts(k).length;
 assert.deepEqual(await k.recover(),{released:true,code:"delivery_submitted"});
 assert.equal(posts(k).length,before);assert.equal(k.submits,2);assert.equal(k.transitions,1);
});

