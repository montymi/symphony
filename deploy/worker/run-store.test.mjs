import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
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
