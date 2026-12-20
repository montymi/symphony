import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {reconcileOrphans,reconcileOnBoot,reconcileDispatchLock} from "./reconcile.mjs";
import {configurePolicy,parsePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,useTestPolicy} from "./test-policy.mjs";

const OWNER="a".repeat(32);
function fixture(t,state){
  const dir=mkdtempSync(join(tmpdir(),"symphony-reconcile-"));
  const path=join(dir,"runs.sqlite");
  let store=openRunStore(path);
  const now=Date.now();
  const repo={name:"montymi/sesh",commit:"c".repeat(40)};
  const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+600000).toISOString()};
  assert.equal(store.acquireDispatchLock({ticketId:30,revision:1,owner:OWNER},now).acquired,true);
  const nonce=store.prepareClaim({ticketId:30,revision:1,textHash:claim.text_hash,repo:repo.name,commit:repo.commit,
   admissionDigest:"d".repeat(64),evidence:"{}"},now);
  claim.nonce=nonce;
  const plan=planRun(claim,repo,now);
  if(state!=="no_run")store.reserve(plan,claim,now);
  const states=["reserved","starting","running","stopping","stopped"];
  for(let i=1;i<=states.indexOf(state);i++)store.mark(states[i],plan.name,states[i-1],now);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;},plan,now,claim:{...claim,nonce},reopen(){store.close();store=openRunStore(path);return store;}};
}
const quiet=()=>{};
const openTicket={id:30,status:"open",ready_revision:1,text_hash:"sha256:"+"a".repeat(64)};
const recoveredClient={readTicket:async()=>({...openTicket}),claimTicket:()=>assert.fail("recovery must not claim"),
 releaseClaim:()=>assert.fail("already fenced"),submit:()=>assert.fail("recovery must not submit")};
const reconcile=store=>reconcileDispatchLock({store,client:recoveredClient,owner:"b".repeat(32),log:l=>assert.match(l,RELAYED)});

test("a stopping run is marked stopped only after the provider confirms, and its dispatch slot is given back",async t=>{
  const {store,plan}=fixture(t,"stopping");
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,false);
  const asked=[];
  const out=await reconcileOrphans({store,runs:store.unresolved(),stop:async n=>{asked.push(n);return "stopped";},log:quiet});
  assert.deepEqual(asked,[plan.name]);
  assert.deepEqual(out,{stopped:1,left:0,released:0});
  assert.equal(store.get(plan.name).state,"stopped");
  assert.equal(store.canReleaseClaim(30,1),true);
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,false);
  assert.deepEqual(await reconcile(store),{released:true,code:"claim_fenced"});
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,true);
});

test("a stop the provider does not confirm leaves the run stopping and the slot held",async t=>{
  const {store,plan}=fixture(t,"stopping");
  const lines=[];
  const out=await reconcileOrphans({store,runs:store.unresolved(),stop:async()=>{throw Object.assign(Error("provider said secret-token-123"),{code:"provider_down"});},log:l=>lines.push(l)});
  assert.deepEqual(out,{stopped:0,left:1,released:0});
  assert.equal(store.get(plan.name).state,"stopping");
  assert.equal(store.canReleaseClaim(30,1),false);
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,false);
  assert.match(lines.join("\n"),/SESH_RECONCILE left stopping provider_down/);
  assert.doesNotMatch(lines.join("\n"),/secret-token/);
});

test("a run left running goes through stopping before it is stopped",async t=>{
  const {store,plan}=fixture(t,"running");
  const seen=[];
  await reconcileOrphans({store,runs:store.unresolved(),stop:async()=>{seen.push(store.get(plan.name).state);return "gone";},log:quiet});
  assert.deepEqual(seen,["stopping"]);
  assert.equal(store.get(plan.name).state,"stopped");
});

test("the provider stop sweep leaves reserved runs for claim reconciliation",async t=>{
  const {store,plan}=fixture(t,"reserved");
  let called=0;
  const out=await reconcileOrphans({store,runs:store.unresolved(),stop:async()=>{called++;},log:quiet});
  assert.equal(called,0);
  assert.deepEqual(out,{stopped:0,left:0,released:0});
  assert.equal(store.get(plan.name).state,"reserved");
});

test("the slot is kept when a PR write was ever begun for the run",async t=>{
  const {store,plan,now}=fixture(t,"stopping");
  store.mark("stopped",plan.name,"stopping",now);
  store.beginDelivery(plan.name,now);
  assert.deepEqual(await reconcile(store),{released:false,code:"delivery_writing"});
  assert.equal(store.canReleaseClaim(30,1),false);
});

test("without runtime credentials nothing is stopped or changed",async t=>{
  const {store,plan}=fixture(t,"stopping");
  const lines=[];
  const out=await reconcileOnBoot({env:{},store,runs:store.unresolved(),log:l=>lines.push(l)});
  assert.equal(out.skipped,true);
  assert.equal(store.get(plan.name).state,"stopping");
  assert.equal(lines[0],"SESH_RECONCILE skipped runtime_not_configured");
  assert.deepEqual(await reconcileOnBoot({env:{},store,runs:[],log:quiet}),{stopped:0,left:0,released:0,skipped:false});
});

const cfg={token:"t",teamId:"team",projectId:"proj",snapshotId:"snap_abc",broker:"https://broker.example.com"};
const NAME="sesh-"+"d".repeat(64);
test("vercelWorker.stop confirms a stop, treats an unknown sandbox as gone, and passes any other failure up",async()=>{
  let stopped=0;
  const ok=vercelWorker({...cfg,Sandbox:{create(){},async get(p){assert.equal(p.name,NAME);return {async stop(){stopped++;}};}}});
  assert.equal(await ok.stop(NAME),"stopped");assert.equal(stopped,1);
  const gone=vercelWorker({...cfg,Sandbox:{create(){},async get(){throw Object.assign(Error("nf"),{response:{status:404}});}}});
  assert.equal(await gone.stop(NAME),"gone");
  const down=vercelWorker({...cfg,Sandbox:{create(){},async get(){throw Object.assign(Error("x"),{response:{status:500}});}}});
  await assert.rejects(down.stop(NAME));
  const failing=vercelWorker({...cfg,Sandbox:{create(){},async get(){return {async stop(){throw Error("stop failed");}};}}});
  await assert.rejects(failing.stop(NAME));
  await assert.rejects(ok.stop("not-a-run"));
  await assert.rejects(vercelWorker({...cfg,Sandbox:{create(){}}}).stop(NAME));
});

test("a provider stop that never answers is cut off, logged, and leaves the run stopping with its slot held",async t=>{
  const {store,plan}=fixture(t,"stopping");
  const lines=[];
  const out=await reconcileOrphans({store,runs:store.unresolved(),stop:()=>new Promise(()=>{}),stopTimeoutMs:30,log:l=>lines.push(l)});
  assert.deepEqual(out,{stopped:0,left:1,released:0});
  assert.equal(store.get(plan.name).state,"stopping");
  assert.match(lines.join("\n"),/SESH_RECONCILE begin n1/);
  assert.match(lines.join("\n"),/SESH_RECONCILE left stopping stop_timeout/);
});

// The container's entrypoint (deploy/bootstrap_health.exs) forwards only controller lines of this shape to the service log
// and drops the rest. Every line recovery prints must survive that filter, or it is silent in production.
const RELAYED=/^SESH_[A-Z_]+( [a-z0-9_]+){0,4}$/;

test("every line boot recovery prints passes the entrypoint's log filter",async t=>{
  const lines=[];
  const log=l=>lines.push(l);
  {
    const {store}=fixture(t,"stopping");
    await reconcileOrphans({store,runs:store.unresolved(),stop:async()=>"stopped",log});
  }
  {
    const {store}=fixture(t,"stopping");
    await reconcileOrphans({store,runs:store.unresolved(),stop:async()=>{throw Object.assign(Error("x"),{code:"provider_down"});},log});
    await reconcileOrphans({store,runs:store.unresolved(),stop:()=>new Promise(()=>{}),stopTimeoutMs:20,log});
  }
  await reconcileOnBoot({store:{},runs:[],log});
  await reconcileOnBoot({env:{},store:{},runs:[{name:"x"}],log});
  assert.ok(lines.length>=6,lines.join("\n"));
  for(const l of lines)assert.match(l,RELAYED,l);
});

for(const state of ["no_run","reserved","starting","running","stopping","stopped"]){
 test(`restart after ${state}: fenced claim frees only the old slot, after stop confirmation`,async t=>{
  const k=fixture(t,state),store=k.reopen();
  const asked=[];
  await reconcileOrphans({store,runs:store.unresolved(),stop:async n=>asked.push(n),log:quiet});
  assert.equal(asked.length,["starting","running","stopping"].includes(state)?1:0);
  assert.deepEqual(await reconcile(store),{released:true,code:"claim_fenced"});
  if(state!=="no_run")assert.equal(store.get(k.plan.name).state,"stopped");
  assert.equal(store.unresolved().length,0);
  assert.deepEqual(await reconcile(store),{released:false,code:"no_lock"});
  assert.equal(store.getPreclaim(30,1).nonce,k.claim.nonce);
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,true);
  // An idempotent retry cannot release the next ticket's unrelated slot.
  assert.deepEqual(await reconcileDispatchLock({store,client:recoveredClient,owner:"c".repeat(32),log:quiet}),
   {released:false,code:"preclaim_missing"});
  assert.equal(store.dispatchRecovery().lock.ticket_id,31);
 });
}

test("Sesh reopening is insufficient when the provider stop is unconfirmed",async t=>{
 const {store}=fixture(t,"stopping");
 assert.deepEqual(await reconcile(store),{released:false,code:"sandbox_stop_unconfirmed"});
 assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,false);
});

for(const delivery of ["writing","pr_recorded","submitted"]){
 test(`restart with ${delivery} delivery retains the slot even after Sesh recovery`,async t=>{
  const k=fixture(t,"stopped");
  k.store.beginDelivery(k.plan.name,k.now);
  const pr="https://github.com/montymi/sesh/pull/8";
  if(delivery!=="writing")k.store.recordPR(k.plan.name,pr,k.now);
  if(delivery==="submitted")k.store.markSubmitted(k.plan.name,pr,k.now);
  const store=k.reopen();
  assert.deepEqual(await reconcile(store),{released:false,code:"delivery_"+delivery});
  assert.equal(store.dispatchRecovery().lock.ticket_id,30);
 });
}

for(const [ticket,code] of [
 [{...openTicket,id:31},"sesh_binding_mismatch"],
 [{...openTicket,ready_revision:0},"sesh_binding_mismatch"],
 [{...openTicket,ready_revision:1.5},"sesh_binding_mismatch"],
 [{...openTicket,text_hash:"invalid"},"sesh_binding_mismatch"],
 [{...openTicket,status:"unknown"},"sesh_binding_mismatch"],
 [{...openTicket,status:"ready"},"claim_unresolved"],
 [{...openTicket,status:"doing",text_hash:"sha256:"+"b".repeat(64)},"sesh_binding_mismatch"],
 [{...openTicket,status:"review"},"claim_unresolved"],
 [{...openTicket,status:"done"},"claim_unresolved"]
]){
 test(`uncertain Sesh evidence ${JSON.stringify(ticket)} retains the slot`,async t=>{
  const {store}=fixture(t,"stopped");
  assert.deepEqual(await reconcileDispatchLock({store,client:{readTicket:async()=>ticket},log:quiet}),{released:false,code});
  assert.ok(store.dispatchRecovery());
 });
}

test("a new ready revision fences the old claim without running either revision",async t=>{
 const {store}=fixture(t,"stopped");
 const client={...recoveredClient,readTicket:async()=>({...openTicket,status:"ready",ready_revision:2,text_hash:"sha256:"+"c".repeat(64)})};
 assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:true,code:"claim_fenced"});
 assert.equal(store.hasRun(30,2),false);
 assert.equal(store.getPreclaim(30,2),undefined);
});

test("a claim with no durable receipt needs owner recovery, not a second claim",async t=>{
 const {store}=fixture(t,"no_run");
 assert.deepEqual(await reconcileDispatchLock({store,client:{...recoveredClient,readTicket:async()=>({...openTicket,status:"doing"})},log:quiet}),
  {released:false,code:"claim_receipt_missing"});
 assert.equal(store.hasRun(30,1),false);
});

test("an unavailable Sesh read is secret-free and retryable",async t=>{
 const {store}=fixture(t,"stopped"),lines=[];
 assert.deepEqual(await reconcileDispatchLock({store,client:{readTicket:async()=>{throw Error("secret-token-123");}},log:l=>lines.push(l)}),
  {released:false,code:"sesh_unavailable"});
 assert.deepEqual(lines,["SESH_LOCK read_failed unknown","SESH_LOCK retained t30 r1 sesh_unavailable"]);
 // a bridge failure names its fixed code, never its text
 const named=[];await reconcileDispatchLock({store,client:{readTicket:async()=>{throw Object.assign(Error("secret-token-123"),{code:"bridge_transport"});}},log:l=>named.push(l)});
 assert.equal(named[0],"SESH_LOCK read_failed bridge_transport");
 assert.deepEqual(await reconcile(store),{released:true,code:"claim_fenced"});
 for(const l of lines)assert.match(l,RELAYED);
});

test("a live controller's stopped run is not recovered while validation may still be running",async t=>{
 const {store}=fixture(t,"stopped");
 assert.deepEqual(await reconcileDispatchLock({store,client:{readTicket:()=>assert.fail("live run")},owner:OWNER,log:quiet}),
  {released:false,code:"in_flight"});
 assert.ok(store.dispatchRecovery());
});

function grantRelease(t){
 const doc=structuredClone(TEST_POLICY_DOC);
 doc.service.grants=["sesh.claim@1","sesh.release@1","sesh.submit@1","sesh.tickets@1"];
 configurePolicy(parsePolicy(doc));t.after(useTestPolicy);
}
test("an active claim is retained without an explicit release grant",async t=>{
 const {store}=fixture(t,"stopped");
 assert.deepEqual(await reconcileDispatchLock({store,client:{...recoveredClient,readTicket:async()=>({...openTicket,status:"doing"})},log:quiet}),
  {released:false,code:"claim_release_not_granted"});
});

for(const state of ["reserved","stopped"]){
 test(`release of a ${state} run uses only the stored receipt and fixed reason`,async t=>{
  grantRelease(t);
  const k=fixture(t,state),store=k.reopen();let calls=0;
  const client={...recoveredClient,readTicket:async()=>({...openTicket,status:"doing"}),releaseClaim:async({claim,reason})=>{
   calls++;assert.deepEqual(claim,k.claim);assert.equal(reason,"dispatch_failed");return true;
  }};
  assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:true,code:"claim_fenced"});
  assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:false,code:"no_lock"});
  assert.equal(calls,1);
 });
}

for(const outcome of ["refused","lost"]){
 test(`a ${outcome} release answer retains the lock, then reconciles idempotently`,async t=>{
  grantRelease(t);
  const k=fixture(t,"stopped");let fenced=false;
  const client={...recoveredClient,readTicket:async()=>({...openTicket,status:fenced?"open":"doing"}),releaseClaim:async()=>{
   if(outcome==="refused")return false;
   fenced=true;throw Error("secret response lost");
  }};
  assert.deepEqual(await reconcileDispatchLock({store:k.store,client,log:quiet}),{released:false,code:"claim_release_unconfirmed"});
  assert.ok(k.store.dispatchRecovery());
  const store=k.reopen();
  if(outcome==="refused")client.releaseClaim=async()=>true;
  assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:true,code:"claim_fenced"});
 });
}

test("a late Sesh response cannot release an unrelated replacement lock",async t=>{
 const {store}=fixture(t,"stopped");
 const client={readTicket:async()=>{
  store.releaseDispatchLock({ticketId:30,revision:1,owner:OWNER});
  store.acquireDispatchLock({ticketId:31,revision:1,owner:"c".repeat(32)});
  return openTicket;
 }};
 assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:false,code:"local_evidence_changed"});
 assert.equal(store.dispatchRecovery().lock.ticket_id,31);
});

test("a PR intent persisted during the Sesh read prevents release",async t=>{
 const {store,plan,now}=fixture(t,"stopped");
 const client={readTicket:async()=>{store.beginDelivery(plan.name,now);return openTicket;}};
 assert.deepEqual(await reconcileDispatchLock({store,client,log:quiet}),{released:false,code:"local_evidence_changed"});
 assert.equal(store.getDelivery(plan.name).state,"writing");
});

test("recovery refuses a run that does not match its durable preclaim scope",async t=>{
 const {store,claim,now}=fixture(t,"no_run");
 const plan=planRun(claim,{name:"montymi/other",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);
 assert.deepEqual(await reconcile(store),{released:false,code:"run_binding_mismatch"});
 assert.equal(store.get(plan.name).state,"reserved");
});

test("boot recovery asks again while Sesh is unavailable, and only for that answer",async()=>{
 const {retryWhileUnavailable}=await import("./reconcile.mjs");
 const waits=[],logs=[];
 const run=async answers=>{let n=0;const r=await retryWhileUnavailable(async()=>answers[Math.min(n++,answers.length-1)],{delays:[10,20,30],wait:async ms=>{waits.push(ms);},log:m=>logs.push(m)});return {r,calls:n};};
 const unavailable={released:false,code:"sesh_unavailable"};
 let out=await run([unavailable,unavailable,{released:true,code:"sesh_open"}]);
 assert.deepEqual(out.r,{released:true,code:"sesh_open"});assert.equal(out.calls,3);assert.deepEqual(waits,[10,20]);
 waits.length=0;out=await run([unavailable]);assert.equal(out.calls,4);assert.deepEqual(waits,[10,20,30]);assert.equal(out.r.code,"sesh_unavailable");
 waits.length=0;out=await run([{released:false,code:"sesh_binding_mismatch"}]);assert.equal(out.calls,1);assert.deepEqual(waits,[]);
 out=await run([undefined]);assert.equal(out.calls,1);assert.ok(logs.every(l=>/^SESH_LOCK retry after/.test(l)));
});
