import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {BridgeError} from "./bridge-client.mjs";
import {createDispatcher,validatePayload,RELEASE_REASONS,reasonOf} from "./dispatch-bridge.mjs";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,useTestPolicy} from "./test-policy.mjs";
import {WORKER_EXIT} from "./vercel-launcher.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {passingReceipt,prepareFake,fakeWrite} from "./test-support/validation.mjs";
import {planRun} from "./lifecycle.mjs";

const repo={name:"montymi/sesh",commit:"a".repeat(40)};
const title="Implement edit audit",description="Approved scope only";
const text_hash="sha256:"+createHash("sha256").update(JSON.stringify([title,description])).digest("hex");
const payload={id:30,ready_revision:1,text_hash};
const PR="https://github.com/montymi/sesh/pull/8";

// Models the Elixir side: live ticket plus an idempotent, nonce-bound claim.
function fakeElixir(){
 const s={status:"ready",claims:[],submits:[],claimedNonce:null,loseClaimResponse:false,refuseClaim:false,submitOk:true,revision:1,hash:text_hash};
 s.client={
  readTicket:async()=>({id:30,session:"Sesh",status:s.status,ready_revision:s.revision,title,description,text_hash:s.hash}),
  claimTicket:async b=>{
   s.claims.push(b);
   if(s.refuseClaim)throw new BridgeError("claim_refused","refused");
   if(s.claimedNonce&&s.claimedNonce!==b.nonce)throw new BridgeError("claim_refused","refused");
   s.status="doing";s.claimedNonce=b.nonce;
   if(s.loseClaimResponse){s.loseClaimResponse=false;throw new BridgeError("bridge_transport","uncertain");}
   return {service:"symphony",id:30,claim_id:8,ready_revision:b.revision,text_hash:b.textHash,nonce:b.nonce,expires_at:new Date(Date.now()+120000).toISOString()};
  },
  submit:async x=>{s.submits.push(x);return s.submitOk;}
 };
 return s;
}
function setup(t,over={}){
 const dir=mkdtempSync(join(tmpdir(),"bridge-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 const eng=fakeElixir(),events=[],logs=[];
 const seams={
  admission:{configured:true,admit:async(b,r,sc)=>{events.push("admit");return {...b,repo:r.name,commit:r.commit,fileScopeHash:sc.fileScopeHash,subject:"owner-1",userAuthorized:true,serviceAuthorized:true,
   ariadne:{status:"unavailable",reason:"user_not_entitled",sourceVerified:true}}}},
  scope:{configured:true,resolve:async()=>({repo,files:["a.py"],newFiles:[]})},
  validation:{configured:true,preflight:async()=>({passed:true,cleanup:"stopped",stage:"cleanup",category:null}),validate:async({plan})=>{events.push("validate");return passingReceipt(plan)}},
  runtime:{configured:true,build:async()=>({broker:"https://symphony.montymi.com",limits:{models:["m"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
   preparePR:async a=>prepareFake(store,a),verifyPR:async()=>true,
   create:async()=>({stop:async()=>events.push("stop")}),
   launch:async(vm,{config})=>{events.push("launch");return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"answer=2\n"}}},
   writePR:async a=>{events.push("pr");return fakeWrite(a,PR)}})},
  ...over
 };
 const make=(extra={})=>createDispatcher({requireContract:false,store,client:eng.client,seams,log:m=>logs.push(m),...extra});
 return {eng,events,logs,seams,make,get store(){return store},reopen(){store.close();store=openRunStore(path);}};
}
const finish=async r=>(await r.done);

test("payload carries only id, revision and hash",()=>{
 assert.deepEqual(validatePayload(payload),payload);
 assert.deepEqual(validatePayload({...payload,id:61}),{...payload,id:61}); // any ticket: which work is permitted is the signed statement's decision
 for(const bad of [null,[],"x",{},{...payload,title:"text"},{...payload,id:0},{...payload,id:-1},{...payload,id:1.5},{...payload,id:"30"},{...payload,id:2**31},{...payload,ready_revision:0},{...payload,ready_revision:2**31},{...payload,ready_revision:"1"},{...payload,text_hash:"sha256:x"},{id:30,ready_revision:1}])
  assert.throws(()=>validatePayload(bad),/invalid_payload/);
});

test("ready notification: live re-read, durable nonce claim, run, PR, submit, lock released",async t=>{
 const k=setup(t),d=k.make();
 const r=await d.handle(payload);
 assert.equal(r.status,"accepted");
 assert.deepEqual(await r.done,{outcome:"submitted"});
 assert.deepEqual(k.events,["admit","launch","stop","validate","pr"]);
 assert.equal(k.eng.claims.length,1);
 assert.equal(k.eng.claims[0].nonce,k.store.getPreclaim(30,1).nonce);
 assert.equal(k.eng.submits.length,1);assert.equal(k.eng.submits[0].pr,PR);
 assert.equal(k.store.unresolved().length,0);
 assert.deepEqual(k.logs,["SESH_DISPATCH submitted","SESH_TICKET t30 r1"]);
 // Sesh moved the ticket on; a repeat wake-up is a no-op and never a second PR.
 k.eng.status="review";
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"not_ready"});
 assert.equal(k.eng.claims.length,1);
});

test("invalid payloads are refused before any lock, read or claim",async t=>{
 const k=setup(t),d=k.make();
 for(const bad of [null,{...payload,text:"do anything"},{...payload,id:0}])
  assert.deepEqual(await d.handle(bad),{status:"refused",code:"invalid_payload"});
 assert.equal(k.eng.claims.length,0);
 assert.equal(k.store.acquireDispatchLock({ticketId:30,revision:1,owner:"1".repeat(32)}).acquired,true);
});

test("default seams refuse every run with explicit codes and leave no lock or nonce",async t=>{
 for(const [name,code] of [["admission","admission_not_configured"],["scope","scope_not_configured"],["validation","validation_not_configured"],["runtime","runtime_not_configured"]]){
  const k=setup(t);
  const seams={...k.seams};delete seams[name];
  const d=createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams});
  assert.deepEqual(await d.handle(payload),{status:"refused",code});
  assert.equal(k.eng.claims.length,0);assert.equal(k.store.getPreclaim(30,1),undefined);
  assert.equal(k.store.acquireDispatchLock({ticketId:30,revision:1,owner:"2".repeat(32)}).acquired,true);
 }
 const k=setup(t),d=createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams:{}});
 assert.equal((await d.handle(payload)).code,"admission_not_configured");
 assert.throws(()=>createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams:{admission:{configured:false}}}),/invalid_admission_seam/);
});

test("lock store failure fails closed",async t=>{
 const k=setup(t);
 const d=createDispatcher({requireContract:false,store:{...k.store,acquireDispatchLock(){throw Error("disk")}},client:k.eng.client,seams:k.seams});
 assert.deepEqual(await d.handle(payload),{status:"refused",code:"lock_unavailable"});
});

test("overlap: a second wake-up during an in-flight run never starts another worker",async t=>{
 const k=setup(t);let gate,entered;
 const wait=new Promise(r=>gate=r),inside=new Promise(r=>entered=r);
 const build=k.seams.runtime.build;
 const seams={...k.seams,runtime:{configured:true,build:async s=>{const rt=await build(s);return {...rt,launch:async(...a)=>{entered();await wait;return rt.launch(...a)}}}}};
 const d=createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams});
 const first=await d.handle(payload);await inside;
 assert.deepEqual(await d.handle(payload),{status:"busy",code:"in_flight"});
 assert.deepEqual(await d.handle({...payload,ready_revision:2}),{status:"busy",code:"in_flight"});
 gate();assert.deepEqual(await first.done,{outcome:"submitted"});
 assert.equal(k.events.filter(e=>e==="launch").length,1);assert.equal(k.eng.claims.length,1);
});

test("a second controller process sees the durable lock and unresolved runs",async t=>{
 const k=setup(t);
 assert.equal(k.store.acquireDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)}).acquired,true);
 // different revision while locked: manual reconciliation
 assert.deepEqual(await k.make().handle({...payload,ready_revision:2}),{status:"reconcile_required",code:"locked_other"});
 k.store.releaseDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)});
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash,nonce:"b".repeat(32),expires_at:new Date(Date.now()+120000).toISOString()};
 const {planRun}=await import("./lifecycle.mjs");
 const plan=planRun(claim,repo);k.store.reserve(plan,claim);
 assert.deepEqual(await k.make().handle(payload),{status:"reconcile_required",code:"unresolved_run"});
 assert.equal(k.eng.claims.length,0);
});

test("not ready, stale notification and already-claimed tickets never claim",async t=>{
 const k=setup(t),d=k.make();
 k.eng.status="open";assert.deepEqual(await finish(await d.handle(payload)),{outcome:"not_ready"});
 k.eng.status="doing";assert.deepEqual(await finish(await d.handle(payload)),{outcome:"already_claimed"});
 k.eng.status="ready";k.eng.revision=2;
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"failed",code:"stale_notification",retained:false});
 k.eng.revision=1;k.eng.hash="sha256:"+"0".repeat(64);
 assert.equal((await finish(await d.handle(payload))).code,"stale_notification");
 assert.equal(k.eng.claims.length,0);
 // Live text that does not hash to the advertised value is refused by the controller itself.
 k.eng.hash=text_hash;const real=k.eng.client.readTicket;
 k.eng.client.readTicket=async()=>({...await real(),description:"changed after approval"});
 assert.equal((await finish(await d.handle(payload))).code,"dispatch_failed");
 assert.equal(k.eng.claims.length,0);
});

test("definite claim refusal releases the lock but keeps the durable nonce for a retry",async t=>{
 const k=setup(t),d=k.make();k.eng.refuseClaim=true;
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"failed",code:"claim_refused",retained:false});
 const nonce=k.store.getPreclaim(30,1).nonce;
 k.eng.refuseClaim=false;
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"submitted"});
 assert.equal(k.eng.claims.at(-1).nonce,nonce);
});

test("admission refusal before the claim leaves nothing behind",async t=>{
 const k=setup(t,{admission:{configured:true,admit:async()=>{throw new Error("entitlement unknown")}}});
 assert.deepEqual(await finish(await k.make().handle(payload)),{outcome:"failed",code:"dispatch_failed",retained:false});
 assert.equal(k.eng.claims.length,0);assert.equal(k.store.getPreclaim(30,1),undefined);
});

test("ambiguous claim stops, keeps the lock, and recovers only after restart with the same nonce",async t=>{
 const k=setup(t),d=k.make();k.eng.loseClaimResponse=true;
 const first=await finish(await d.handle(payload));
 assert.deepEqual(first,{outcome:"failed",code:"bridge_transport",retained:true});
 assert.equal(k.eng.status,"doing");
 const nonce=k.store.getPreclaim(30,1).nonce;
 // Same process: no retry, no second worker.
 assert.deepEqual(await d.handle(payload),{status:"busy",code:"in_flight"});
 assert.equal(k.events.includes("launch"),false);
 // Restart: same durable nonce, exact receipt, then exactly one run and one PR.
 k.reopen();
 const d2=k.make();
 assert.deepEqual(await finish(await d2.handle(payload)),{outcome:"submitted"});
 assert.deepEqual(k.eng.claims.map(c=>c.nonce),[nonce,nonce]);
 assert.equal(k.events.filter(e=>e==="pr").length,1);
 assert.equal(k.store.unresolved().length,0);
 assert.equal(await d2.handle({...payload,ready_revision:3}).then(r=>r.status),"accepted");
});

test("restart recovery refused by Sesh (ticket doing under another claim) stops without a worker",async t=>{
 const k=setup(t),d=k.make();k.eng.loseClaimResponse=true;
 await finish(await d.handle(payload));
 k.eng.claimedNonce="f".repeat(32);k.reopen();
 const r=await finish(await k.make().handle(payload));
 assert.deepEqual(r,{outcome:"failed",code:"claim_refused",retained:true});
 assert.equal(k.events.includes("launch"),false);
 // still locked after another restart: operator must reconcile only when no run exists
 k.reopen();
 assert.equal((await finish(await k.make().handle(payload))).retained,true);
});

test("recovery without a durable preclaim or after a run row exists is refused",async t=>{
 const k=setup(t);
 // stale lock from a dead process, ticket already doing, but we never persisted a nonce
 k.store.acquireDispatchLock({ticketId:30,revision:1,owner:"c".repeat(32)});
 k.eng.status="doing";
 const r=await finish(await k.make().handle(payload));
 assert.deepEqual(r,{outcome:"failed",code:"dispatch_failed",retained:true});
 assert.equal(k.eng.claims.length,0);
 // stale lock plus a stopped (non-delivered) run: never a second worker
 const k2=setup(t);
 k2.store.acquireDispatchLock({ticketId:30,revision:1,owner:"c".repeat(32)});
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash,nonce:"b".repeat(32),expires_at:new Date(Date.now()+120000).toISOString()};
 const {planRun}=await import("./lifecycle.mjs");
 const plan=planRun(claim,repo);k2.store.reserve(plan,claim);
 k2.store.mark("starting",plan.name,"reserved");k2.store.mark("stopping",plan.name,"starting");k2.store.mark("stopped",plan.name,"stopping");
 assert.deepEqual(await k2.make().handle(payload),{status:"reconcile_required",code:"reconcile_required"});
 assert.equal(k2.events.includes("launch"),false);
});

test("trusted validation refusal after the claim keeps the lock and writes no PR",async t=>{
 const k=setup(t,{validation:{configured:true,preflight:async()=>({passed:true,cleanup:"stopped",stage:"cleanup",category:null}),validate:async()=>false}});
 const r=await finish(await k.make().handle(payload));
 assert.deepEqual(r,{outcome:"failed",code:"validation_receipt_mismatch",retained:true});
 assert.equal(k.events.includes("pr"),false);assert.equal(k.eng.submits.length,0);
});

test("unconfirmed submit keeps the PR receipt and never repeats the PR",async t=>{
 const k=setup(t),d=k.make();k.eng.submitOk=false;
 const r=await finish(await d.handle(payload));
 assert.deepEqual(r,{outcome:"failed",code:"dispatch_failed",retained:true});
 const run=k.store.unresolved().length;assert.equal(run,0);
 k.reopen();k.eng.status="doing";
 assert.deepEqual(await k.make().handle(payload),{status:"reconcile_required",code:"reconcile_required"});
 assert.equal(k.events.filter(e=>e==="pr").length,1);
});

test("a dispatch that returns neither a PR nor not_ready is not treated as success",async t=>{
 const k=setup(t);
 const d=createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams:k.seams,dispatch:async()=>({})});
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"failed",code:"dispatch_unconfirmed",retained:false});
 const d2=createDispatcher({requireContract:false,store:k.store,client:k.eng.client,seams:k.seams,dispatch:async()=>({status:"not_ready"})});
 assert.deepEqual(await finish(await d2.handle(payload)),{outcome:"not_ready"});
});

test("dispatchOnce only accepts a doing ticket in explicit recovery mode",async t=>{
 const k=setup(t);
 const args={store:k.store,repo,files:["a.py"],readTicket:async()=>({id:30,session:"Sesh",status:"doing",ready_revision:1,title,description,text_hash}),admit:async()=>{throw Error("no")},claimTicket:async()=>{throw Error("no")}};
 assert.deepEqual(await dispatchOnce({requireContract:false,...args}),{status:"not_ready"});
 await assert.rejects(dispatchOnce({requireContract:false,...args,recover:true}),/durable preclaim/);
});

// Giving a claim back (docs/contracts/claim-release.md): only when the policy lists sesh.release@1, the store proves
// nothing external happened, and Sesh confirms it for exactly this claim.
const grantRelease=t=>{
 configurePolicy(parsePolicy({...TEST_POLICY_DOC,service:{...TEST_POLICY_DOC.service,grants:["sesh.claim@1","sesh.release@1","sesh.submit@1","sesh.tickets@1"]}}));
 t.after(useTestPolicy);
};
const failingWorker=(k,code)=>{
 const build=k.seams.runtime.build;
 k.seams.runtime.build=async(...a)=>({...await build(...a),launch:async()=>{throw Object.assign(Error("worker failed"),code?{code}:{});}});
};
const withRelease=(k,answer=true)=>{k.releases=[];k.eng.client.releaseClaim=async x=>{k.releases.push(x);if(answer instanceof Error)throw answer;return answer;};};

test("a failed run whose claim is provably unused gives the claim back and frees the lock",async t=>{
 grantRelease(t);const k=setup(t);failingWorker(k,"worker_patch_budget");withRelease(k);
 const r=await finish(await k.make().handle(payload));
 assert.deepEqual(r,{outcome:"failed",code:"worker_patch_budget",retained:false,released:true});
 assert.equal(k.releases.length,1);
 assert.equal(k.releases[0].reason,"worker_patch_budget");
 assert.deepEqual(Object.keys(k.releases[0].claim).sort(),["claim_id","expires_at","id","nonce","ready_revision","service","text_hash"]);
 assert.equal(k.releases[0].claim.nonce,k.store.getPreclaim(30,1).nonce);   // the claim this run made, no other
 assert.deepEqual(k.logs,["SESH_DISPATCH failed worker_patch_budget claim_released","SESH_TICKET t30 r1"]);
 assert.equal(k.store.unresolved().length,0);
 // the lock is free: the next approval (a new revision) is accepted, not refused as locked_other
 k.eng.status="ready";k.eng.revision=2;k.eng.claimedNonce=null;
 assert.equal((await k.make().handle({...payload,ready_revision:2})).status,"accepted");
});

test("without sesh.release@1 in the policy a failed run keeps its claim and its lock, and Sesh is never asked",async t=>{
 const k=setup(t);failingWorker(k,"worker_patch_budget");withRelease(k);
 assert.deepEqual(await finish(await k.make().handle(payload)),{outcome:"failed",code:"worker_patch_budget",retained:true});
 assert.equal(k.releases.length,0);
 assert.deepEqual(k.logs,["SESH_DISPATCH failed worker_patch_budget lock_retained","SESH_TICKET t30 r1"]);
});

test("a release Sesh does not confirm, or that fails, keeps the lock",async t=>{
 for(const answer of [false,null,Error("bridge_transport")]){
  grantRelease(t);const k=setup(t);failingWorker(k,"worker_failed");withRelease(k,answer);
  assert.deepEqual(await finish(await k.make().handle(payload)),{outcome:"failed",code:"worker_failed",retained:true});
  assert.equal(k.releases.length,1);
  assert.deepEqual(k.logs,["SESH_DISPATCH failed worker_failed lock_retained","SESH_TICKET t30 r1"]);
 }
});

test("a code outside the contract's list is given as dispatch_failed, never passed on",async t=>{
 grantRelease(t);
 for(const code of [undefined,"something_else","worker_secret_leak"]){
  const k=setup(t);failingWorker(k,code);withRelease(k);
  await finish(await k.make().handle(payload));
  assert.equal(k.releases[0].reason,"dispatch_failed");
 }
});

test("a validator's refusal gives the claim back as validation_refused, whatever its exact code",async t=>{
 grantRelease(t);
 for(const code of ["validation_check_failed","validation_output_truncated","validation_timeout"]){
  const k=setup(t);failingWorker(k,code);withRelease(k);
  assert.equal((await finish(await k.make().handle(payload))).code,code);
  assert.equal(k.releases[0].reason,"validation_refused");
 }
});

test("a claim is never given back once a PR write was begun, for a recovered run, or when it was never made",async t=>{
 grantRelease(t);
 // a PR write was begun: the delivery row exists
 let k=setup(t);withRelease(k);
 const runtime=k.seams.runtime.build;
 k.seams.runtime.build=async(...a)=>({...await runtime(...a),writePR:async()=>{throw Error("ambiguous network outcome");}});
 assert.deepEqual(await finish(await k.make().handle(payload)),{outcome:"failed",code:"dispatch_failed",retained:true});
 assert.equal(k.releases.length,0);
 // a recovered run (restart after an ambiguous claim)
 k=setup(t);withRelease(k);k.eng.loseClaimResponse=true;
 await finish(await k.make().handle(payload));
 k.reopen();withRelease(k);failingWorker(k,"worker_failed");
 assert.equal((await finish(await k.make().handle(payload))).retained,true);
 assert.equal(k.releases.length,0);
 // the claim was refused: there is nothing to give back
 k=setup(t);withRelease(k);k.eng.refuseClaim=true;
 assert.equal((await finish(await k.make().handle(payload))).code,"claim_refused");
 assert.equal(k.releases.length,0);
});

test("the store proves a claim unused only for no run, or a stopped run with no PR write begun",t=>{
 const dir=mkdtempSync(join(tmpdir(),"release-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 assert.equal(store.canReleaseClaim(30,1),true);                      // no run was ever started
 const claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash,nonce:"b".repeat(32),expires_at:new Date(Date.now()+600000).toISOString()};
 const plan=planRun(claim,repo);
 store.reserve(plan,claim);
 const step=(to,from)=>store.mark(to,plan.name,from);
 assert.equal(store.canReleaseClaim(30,1),false);                     // reserved: a worker may be about to start
 if(store.get(plan.name).state==="reserved")step("starting","reserved");
 assert.equal(store.canReleaseClaim(30,1),false);
 step("running","starting");
 assert.equal(store.canReleaseClaim(30,1),false);                     // running
 step("stopping",["starting","running"]);
 assert.equal(store.canReleaseClaim(30,1),false);                     // stopping: not yet confirmed
 step("stopped","stopping");
 assert.equal(store.canReleaseClaim(30,1),true);                      // stopped, nothing written
 assert.equal(store.canReleaseClaim(30,2),true);                      // a revision with no run
 store.beginDelivery(plan.name);
 assert.equal(store.canReleaseClaim(30,1),false);                     // a PR write was begun: never
});

test("every code the worker can fail with is one a claim can be released for",()=>{
 for(const code of Object.values(WORKER_EXIT))assert.ok(RELEASE_REASONS.includes(reasonOf(code)),code);
 // Sesh has no scope reason of its own: the claim goes back as a tool refusal and the run keeps the exact code.
 assert.equal(reasonOf("worker_scope_needed"),"worker_tool_refused");
 assert.ok(RELEASE_REASONS.includes("worker_failed")&&RELEASE_REASONS.includes("dispatch_failed"));
 assert.equal(RELEASE_REASONS.length,14);assert.equal(new Set(RELEASE_REASONS).size,14);
 assert.ok(RELEASE_REASONS.every(r=>/^[a-z_]{1,64}$/.test(r)));
});

test("the dispatch outcome is recorded in the run's trace as well as the log",async t=>{
 const k=setup(t);failingWorker(k,"worker_patch_budget");
 await finish(await k.make().handle(payload));
 const run=k.store.listRuns(1)[0];
 const outcome=k.store.traceEvents(run.name,0,20).filter(e=>e.kind==="run.outcome");
 assert.deepEqual(outcome.map(e=>e.data),[{outcome:"failed",code:"worker_patch_budget",retained:true,released:false}]);
 // and the run list says how the run ended, so the viewer needs no log access to show it
 assert.equal(run.outcome,"failed");assert.equal(run.outcome_code,"worker_patch_budget");assert.equal(run.outcome_detail,null);
});

test("a refusal with an HTTP status records the number in the log and the trace, and nothing else of it",async t=>{
 for(const [status,want] of [[402,402],[999,undefined],["402",undefined]]){
  const k=setup(t),build=k.seams.runtime.build;
  k.seams.runtime.build=async(...a)=>({...await build(...a),launch:async()=>{throw Object.assign(Error("secret text"),{code:"validation_failed",detail:"create_rejected",status});}});
  await finish(await k.make().handle(payload));
  const run=k.store.listRuns(1)[0];
  const data=k.store.traceEvents(run.name,0,20).filter(e=>e.kind==="run.outcome")[0].data;
  assert.equal(data.detail,"create_rejected");assert.equal(data.status,want);assert.equal(run.outcome_status,want??null);
  const line=k.logs.find(l=>l.startsWith("SESH_DISPATCH failed"));
  assert.equal(line.includes(" create_rejected http_402"),want===402);assert.ok(!line.includes("secret"));
 }
});

for(const restart of [false,true]){
 test(`a stopped failed run cannot block the next independently approved ticket (restart=${restart})`,async t=>{
  const k=setup(t),build=k.seams.runtime.build;
  let launches=0;
  k.seams.runtime.build=async s=>{
   const rt=await build(s);
   return {...rt,launch:async(...args)=>{
    if(++launches===1)throw Object.assign(Error("worker failure"),{code:"worker_failed"});
    return rt.launch(...args);
   }};
  };
  const d=k.make();
  assert.equal((await finish(await d.handle(payload))).retained,true);
  assert.equal(k.store.unresolved().length,0);
  assert.equal(k.store.dispatchRecovery().lock.ticket_id,30);
  assert.equal(k.eng.claims.length,1);
  // The owner recovered the old Sesh claim. Ticket 31 is separately readied/admitted; recovery is not approval.
  const read=k.eng.client.readTicket,claim=k.eng.client.claimTicket;
  k.eng.claimedNonce=null;
  k.eng.client.readTicket=async id=>({...await read(),id,status:id===30?"open":"ready"});
  k.eng.client.claimTicket=async b=>({...await claim(b),id:b.ticketId,claim_id:9});
  const next={...payload,id:31};
  if(restart)k.reopen();
  const dispatcher=restart?k.make():d;
  const blocked=k.make({seams:{...k.seams,admission:undefined}});
  assert.deepEqual(await blocked.handle(next),{status:"refused",code:"admission_not_configured"});
  assert.equal(k.store.dispatchRecovery().lock.ticket_id,30);
  const result=await dispatcher.handle(next);
  assert.equal(result.status,"accepted");
  assert.deepEqual(await result.done,{outcome:"submitted"});
  assert.equal(launches,2);
  assert.deepEqual(k.eng.claims.map(c=>c.ticketId),[30,31]);
  assert.equal(k.events.filter(e=>e==="admit").length,2);
  assert.equal(k.eng.submits.length,1);
  assert.equal(k.store.dispatchRecovery(),undefined);
  assert.ok(k.logs.includes("SESH_LOCK released t30 r1 claim_fenced"));
 });
}

test("dispatch waits for boot recovery and overlapping wake-ups cannot race the Sesh read",async t=>{
 const k=setup(t);let resume,reads=0;
 const bootRecovery=new Promise(r=>resume=r);
 const read=k.eng.client.readTicket;
 k.eng.client.readTicket=async(...args)=>{reads++;return read(...args);};
 const d=k.make({bootRecovery});
 const pending=d.handle(payload);
 assert.deepEqual(await d.handle(payload),{status:"busy",code:"recovery_in_flight"});
 assert.equal(reads,0);assert.equal(k.eng.claims.length,0);
 resume();
 assert.deepEqual(await finish(await pending),{outcome:"submitted"});
});

test("a failed or incomplete preflight cannot mint a nonce, claim, launch or deliver",async t=>{
 for(const result of [undefined,{passed:false},{passed:true,cleanup:"unconfirmed"},{passed:true,cleanup:"stopped",category:"test_failed",stage:"cleanup"}]){
  const k=setup(t);
  k.seams.validation.preflight=async r=>{assert.deepEqual(r,repo);return result;};
  const done=await finish(await k.make().handle(payload));
  assert.deepEqual(done,{outcome:"failed",code:"validation_preflight_failed",retained:false});
  assert.equal(k.store.getPreclaim(30,1),undefined);
  assert.equal(k.store.hasRun(30,1),false);
  assert.deepEqual([k.eng.claims,k.eng.submits,k.events],[[],[],["admit"]]);
 }
});

test("the live ticket is rechecked after a successful preflight",async t=>{
 const k=setup(t),pass=k.seams.validation.preflight;
 k.seams.validation.preflight=async()=>{k.eng.revision++;return pass();};
 const done=await finish(await k.make().handle(payload));
 assert.equal(done.code,"stale_notification");
 assert.deepEqual([k.eng.claims,k.eng.submits,k.events],[[],[],["admit"]]);
});

test("a failed delivery is retried by itself, without another wake-up",async t=>{
 const k=setup(t),build=k.seams.runtime.build;
 k.seams.runtime.build=async()=>({...await build(),writePR:async()=>{throw Object.assign(Error("delivery_pr_mismatch"),{code:"delivery_pr_mismatch"});}});
 const waits=[];let finished;const all=new Promise(r=>{finished=r;});
 const d=k.make({retryDelays:[1,2],wait:async ms=>{waits.push(ms);if(waits.length===2)setImmediate(()=>setImmediate(finished));}});
 assert.deepEqual(await finish(await d.handle(payload)),{outcome:"failed",code:"delivery_pr_mismatch",retained:true});
 await all;
 assert.deepEqual(waits,[1,2]);
 assert.equal(k.logs.filter(l=>l.startsWith("SESH_DELIVERY retained t30 r1")).length,2);
});
