import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {reconcileOrphans,reconcileOnBoot} from "./reconcile.mjs";

const OWNER="a".repeat(32);
function fixture(t,state){
  const dir=mkdtempSync(join(tmpdir(),"symphony-reconcile-"));
  const store=openRunStore(join(dir,"runs.sqlite"));
  const now=Date.now();
  const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+600000).toISOString()};
  const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
  assert.equal(store.acquireDispatchLock({ticketId:30,revision:1,owner:OWNER},now).acquired,true);
  store.reserve(plan,claim,now);
  const path=["reserved","starting","running","stopping"];
  for(let i=1;i<=path.indexOf(state);i++)store.mark(path[i],plan.name,path[i-1],now);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  return {store,plan,now};
}
const quiet=()=>{};

test("a stopping run is marked stopped only after the provider confirms, and its dispatch slot is given back",async t=>{
  const {store,plan}=fixture(t,"stopping");
  assert.equal(store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,false);
  const asked=[];
  const out=await reconcileOrphans({store,runs:store.unresolved(),stop:async n=>{asked.push(n);return "stopped";},log:quiet});
  assert.deepEqual(asked,[plan.name]);
  assert.deepEqual(out,{stopped:1,left:0,released:1});
  assert.equal(store.get(plan.name).state,"stopped");
  assert.equal(store.canReleaseClaim(30,1),true);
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

test("a run the process never started, or one that is already stopped, is not touched",async t=>{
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
  assert.equal(store.releaseLockOfStoppedRun(plan.name),false);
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
