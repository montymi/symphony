import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {holdRelease,openRunStore} from "./run-store.mjs";
import {planRun,withReservedWorker} from "./lifecycle.mjs";
function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),"symphony-store-"));
  const path=join(dir,"runs.sqlite");
  const now=Date.now();
  const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
  const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return {path,claim,plan,now};
}
test("unique revision and claim survive restart",t=>{
  const {path,claim,plan,now}=fixture(t);
  let db=openRunStore(path);
  assert.equal(db.reserve(plan,claim,now).state,"reserved");
  assert.equal(statSync(path).mode&0o777,0o600);
  db.close();
  db=openRunStore(path);
  try {
    assert.equal(db.get(plan.name).state,"reserved");
    assert.throws(()=>db.reserve(plan,claim,now));
    const other={...claim,claim_id:6};
    assert.throws(()=>db.reserve(planRun(other,plan.repo,now),other,now));
    assert.throws(()=>db.reserve({...plan,name:"sesh-"+"d".repeat(64)},claim,now));
    assert.equal(db.unresolved().length,1);
  }finally{db.close();}
});
test("independent handles enforce expected-state CAS and legal transitions",t=>{
  const {path,claim,plan,now}=fixture(t);
  const a=openRunStore(path),b=openRunStore(path);
  try{
    a.reserve(plan,claim,now);
    assert.equal(a.mark("starting",plan.name,"reserved",now).state,"starting");
    assert.throws(()=>b.mark("starting",plan.name,"reserved",now));
    assert.throws(()=>b.mark("stopped",plan.name,"starting",now));
    b.mark("running",plan.name,"starting",now);
    assert.throws(()=>a.mark("running",plan.name,"starting",now));
    a.mark("stopping",plan.name,["starting","running"],now);
    b.mark("stopped",plan.name,"stopping",now);
    assert.equal(a.unresolved().length,0);
    assert.throws(()=>b.mark("starting",plan.name,"stopped",now));
  }finally{a.close();b.close();}
});
test("expired leases cannot start or enter running",t=>{
  const {path,claim,plan,now}=fixture(t);
  const db=openRunStore(path);
  try{
    db.reserve(plan,claim,now);
    assert.throws(()=>db.mark("starting",plan.name,"reserved",plan.expiresAt));
    assert.equal(db.get(plan.name).state,"reserved");
    db.mark("starting",plan.name,"reserved",now);
    assert.throws(()=>db.mark("running",plan.name,"starting",plan.expiresAt));
    assert.equal(db.get(plan.name).state,"starting");
  }finally{db.close();}
});
test("lifecycle uses real durable reservation and reconciles failures explicitly",async t=>{
  const {path,claim,plan,now}=fixture(t);
  const db=openRunStore(path);
  try{
    const reservation=db.reserve(plan,claim,now);
    await assert.rejects(withReservedWorker({plan,reservation,mark:async(...args)=>db.mark(...args),create:async()=>{throw Error("ambiguous");},execute:async()=>assert.fail("no VM")}));
    assert.equal(db.get(plan.name).state,"starting");
    assert.equal(db.unresolved().length,1);
    await assert.rejects(withReservedWorker({plan,reservation,mark:async(...args)=>db.mark(...args),create:async()=>assert.fail("must not duplicate"),execute:async()=>0}));
  }finally{db.close();}
});

test("release status distinguishes a held slot before, during and after the sandbox",t=>{
 const {path,claim,plan,now}=fixture(t),store=openRunStore(path);
 t.after(()=>store.close());
 const lock={ticketId:claim.id,revision:claim.ready_revision,owner:"a".repeat(32)};
 const idle={open_run:false,dispatch_locked:false,draining:false,idle:true};
 const held={open_run:false,dispatch_locked:true,draining:false,idle:false};
 const active={open_run:true,dispatch_locked:true,draining:false,idle:false};
 assert.deepEqual(store.releaseStatus(),idle);
 assert.ok(store.acquireDispatchLock(lock,now).acquired);
 assert.deepEqual(store.releaseStatus(),held);
 store.reserve(plan,claim,now);
 assert.deepEqual(store.releaseStatus(),active);
 for(const [from,to] of [["reserved","starting"],["starting","running"],["running","stopping"]]){
  store.mark(to,plan.name,from,now);
  assert.deepEqual(store.releaseStatus(),active);
 }
 store.mark("stopped",plan.name,"stopping",now);
 assert.deepEqual(store.releaseStatus(),held);
 assert.ok(store.releaseDispatchLock(lock));
 assert.deepEqual(store.releaseStatus(),idle);
});

test("an open run outside the latest 30 still prevents idle without a lock",t=>{
 const {path,claim,plan,now}=fixture(t),store=openRunStore(path);
 t.after(()=>store.close());
 store.reserve(plan,claim,now);
 for(let i=1;i<=30;i++){
  const next={...claim,id:claim.id+i,claim_id:claim.claim_id+i,nonce:i.toString(16).padStart(32,"0")};
  const p=planRun(next,plan.repo,now+i);
  store.reserve(p,next,now+i);
  store.mark("starting",p.name,"reserved",now+i);
  store.mark("stopping",p.name,"starting",now+i);
  store.mark("stopped",p.name,"stopping",now+i);
 }
 const page=store.listRuns();
 assert.equal(page.length,30);
 assert.ok(page.every(r=>r.state==="stopped"));
 // A stopped worker whose work is being checked says so in the list, from the checks' own trace, until they end.
 const name=page[0].name,checking=()=>store.listRuns().find(r=>r.name===name).checking;
 assert.equal(checking(),null);
 store.recordTrace(name,"checks.started",{round:0});assert.equal(checking(),1);
 store.recordTrace(name,"checks.progress",{round:0,stage:"check",index:1});assert.equal(checking(),1);
 store.recordTrace(name,"checks.progress",{round:0,stage:"complete"});assert.equal(checking(),0);
 store.recordTrace(name,"checks.started",{round:0});assert.equal(checking(),1);
 store.recordTrace(name,"checks.progress",{round:0,stage:"incomplete"});assert.equal(checking(),0);
 store.recordTrace(name,"checks.started",{round:1});store.recordTrace(name,"checks.finished",{round:1});assert.equal(checking(),0);
 store.recordTrace(name,"checks.started",{round:0});store.recordTrace(name,"run.outcome",{outcome:"failed"});assert.equal(checking(),0);
 assert.deepEqual(store.releaseStatus(),{open_run:true,dispatch_locked:false,draining:false,idle:false});
});

function releaseFixture(t) {
 const before=process.env.RAILWAY_DEPLOYMENT_ID,request={deploymentId:"outgoing",commit:"e".repeat(40)};
 process.env.RAILWAY_DEPLOYMENT_ID=request.deploymentId;
 t.after(()=>{
  if(before===undefined)delete process.env.RAILWAY_DEPLOYMENT_ID;
  else process.env.RAILWAY_DEPLOYMENT_ID=before;
 });
 const f=fixture(t),store=openRunStore(f.path),cli=new DatabaseSync(f.path);
 t.after(()=>{cli.close();store.close();});
 return {...f,store,cli,request,lock:{ticketId:f.claim.id,revision:1,owner:"a".repeat(32)}};
}
test("an operator hold fences lock acquisition and reservation across connections until expiry",t=>{
 const {store,cli,request,lock,plan,claim,now,path}=releaseFixture(t);
 const expires_at=now+30*60*1000;
 assert.deepEqual(holdRelease(cli,request,now),{held:true,expires_at});
 const restarted=openRunStore(path);
 t.after(()=>restarted.close());
 const draining={open_run:false,dispatch_locked:false,draining:true,idle:false};
 assert.deepEqual(store.releaseStatus(now),draining);
 assert.deepEqual(restarted.releaseStatus(expires_at-1),draining);
 for(const commit of [request.commit,"f".repeat(40)]){
  assert.deepEqual(holdRelease(cli,{...request,commit},now+1),{held:false,reason:"draining"});
 }
 assert.deepEqual(store.acquireDispatchLock(lock,expires_at-1),{acquired:false,reason:"draining"});
 assert.throws(()=>restarted.reserve(plan,claim,now),/release draining/);
 assert.equal(store.getRun(plan.name),undefined);
 assert.equal(store.releaseStatus(expires_at).idle,true);
 assert.ok(store.acquireDispatchLock(lock,expires_at).acquired);
});
test("dispatch and reservation win the race if they reach the store first",t=>{
 const {store,cli,request,lock,plan,claim,now}=releaseFixture(t);
 assert.ok(store.acquireDispatchLock(lock,now).acquired);
 assert.deepEqual(holdRelease(cli,request,now),{held:false,reason:"dispatch_locked"});
 assert.ok(store.releaseDispatchLock(lock));
 store.reserve(plan,claim,now);
 assert.deepEqual(holdRelease(cli,request,now),{held:false,reason:"open_run"});
 assert.equal(store.releaseStatus(now).draining,false);
});
test("the incoming deployment can work without clearing the outgoing deployment's hold",t=>{
 const {store,cli,request,lock,now,path}=releaseFixture(t);
 assert.ok(holdRelease(cli,request,now).held);
 process.env.RAILWAY_DEPLOYMENT_ID="incoming";
 const incoming=openRunStore(path);
 t.after(()=>incoming.close());
 assert.equal(incoming.releaseStatus(now).idle,true);
 assert.ok(incoming.acquireDispatchLock(lock,now).acquired);
 assert.ok(incoming.releaseDispatchLock(lock));
 assert.equal(store.releaseStatus(now).draining,true);
});
test("invalid, mismatched or unavailable release evidence never acquires a hold",t=>{
 const {store,cli,request,now}=releaseFixture(t);
 for(const bad of [{...request,deploymentId:"previous"},{...request,commit:"abc"}, {...request,commit:null}]){
  assert.throws(()=>holdRelease(cli,bad,now),/invalid release hold/);
 }
 assert.throws(()=>holdRelease(cli,request,Number.MAX_SAFE_INTEGER),/invalid release hold/);
 const empty=new DatabaseSync(":memory:");
 try{
  assert.throws(()=>holdRelease(empty,request,now),/no such table/);
  assert.equal(empty.prepare("SELECT count(*) AS n FROM sqlite_master").get().n,0);
 }finally{empty.close();}
 assert.equal(store.releaseStatus(now).idle,true);
});

test("dispatch lock validates input, is single-slot, and only same-revision stale locks are taken over",t=>{
 const dir=mkdtempSync(join(tmpdir(),"lock-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 const a="a".repeat(32),b="b".repeat(32);
 for(const bad of [{ticketId:0,revision:1,owner:a},{ticketId:30,revision:0,owner:a},{ticketId:30,revision:1,owner:"x"},{ticketId:30,revision:1,owner:a,now:1.5}])
  assert.throws(()=>store.acquireDispatchLock(bad,bad.now),/invalid dispatch lock/);
 assert.deepEqual(store.acquireDispatchLock({ticketId:30,revision:1,owner:a}),{acquired:true,recovered:false});
 assert.deepEqual(store.acquireDispatchLock({ticketId:30,revision:1,owner:a}),{acquired:false,reason:"in_flight"});
 assert.deepEqual(store.acquireDispatchLock({ticketId:30,revision:2,owner:b}),{acquired:false,reason:"locked_other"});
 assert.deepEqual(store.acquireDispatchLock({ticketId:30,revision:1,owner:b}),{acquired:true,recovered:true});
 assert.equal(store.releaseDispatchLock({ticketId:30,revision:1,owner:a}),false);
 assert.equal(store.releaseDispatchLock({ticketId:30,revision:1,owner:b}),true);
 assert.equal(store.hasRun(30,1),false);
});

test("recovery cannot delete a replacement lock for the same ticket and revision",t=>{
 const {path,now}=fixture(t),store=openRunStore(path);
 t.after(()=>store.close());
 const lock={ticketId:30,revision:1,owner:"a".repeat(32)};
 store.acquireDispatchLock(lock,now);
 const old=store.dispatchRecovery().lock;
 store.releaseDispatchLock(lock);
 // Even a reused owner token is a different acquisition.
 store.acquireDispatchLock(lock,now+1);
 assert.equal(store.releaseReconciledDispatchLock(old),false);
 assert.equal(store.dispatchRecovery().lock.acquired_at,now+1);
});

test("recovery rechecks that no run started after its snapshot",t=>{
 const {path,claim,plan,now}=fixture(t),store=openRunStore(path);
 t.after(()=>store.close());
 store.acquireDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)},now);
 const {lock}=store.dispatchRecovery();
 store.reserve(plan,claim,now);
 store.mark("starting",plan.name,"reserved",now);
 assert.equal(store.releaseReconciledDispatchLock(lock),false);
 assert.equal(store.get(plan.name).state,"starting");
 assert.ok(store.dispatchRecovery());
});

test("recovery cannot clear a slot while an unrelated run is unresolved",t=>{
 const {path,claim,plan,now}=fixture(t),store=openRunStore(path);
 t.after(()=>store.close());
 store.acquireDispatchLock({ticketId:31,revision:1,owner:"a".repeat(32)},now);
 const {lock}=store.dispatchRecovery();
 store.reserve(plan,claim,now);
 assert.equal(store.releaseReconciledDispatchLock(lock),false);
 assert.equal(store.get(plan.name).state,"reserved");
 assert.equal(store.dispatchRecovery().lock.ticket_id,31);
});
test("baseProven finds only a recent stopped round whose base checks all passed on this exact base tree and config",t=>{
  const {path,claim,plan,now}=fixture(t);
  const db=openRunStore(path);
  try{
    db.reserve(plan,claim,now);
    const base="c".repeat(40),baseTree="d".repeat(40),configHash="e".repeat(64);
    const check=(on,outcome)=>({name:"t",on,outcome,durationMs:1,commit:outcome==="not_run"?null:(on==="base"?base:"f".repeat(40)),tree:outcome==="not_run"?null:(on==="base"?baseTree:"1".repeat(40))});
    const receipt=(over={})=>({repo:"montymi/sesh",base,baseTree,configHash,cleanup:"stopped",checks:[check("base","passed"),check("candidate","failed")],...over});
    const raw=new DatabaseSync(path);
    let n=0;
    const put=(r,at)=>raw.prepare("INSERT INTO validation_rounds VALUES(?,?,?,?,?)").run(plan.name,++n,"x"+n,JSON.stringify(r),at);
    const key={repo:"montymi/sesh",base,baseTree,configHash,since:now-1000};
    assert.equal(db.baseProven(key),false);
    put(receipt({configHash:"0".repeat(64)}),now);put(receipt({baseTree:"9".repeat(40)}),now);put(receipt({cleanup:"unconfirmed"}),now);
    put(receipt({checks:[check("base","failed"),check("candidate","not_run")]}),now);
    put(receipt({checks:[check("base","not_run"),check("candidate","passed")]}),now);
    assert.equal(db.baseProven(key),false);
    put(receipt(),now-5000);assert.equal(db.baseProven(key),false);
    put(receipt(),now);assert.equal(db.baseProven(key),true);
    assert.equal(db.baseProven({...key,repo:"montymi/other"}),false);
    assert.equal(db.baseProven({...key,since:"yesterday"}),false);
    raw.close();
  }finally{db.close();}
});
