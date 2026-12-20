import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {planRun, withReservedWorker, MAX_SANDBOX_MS, maxSandboxMs, deliveryReserveMs} from "./lifecycle.mjs";
const now=Date.now();
const claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
const repo={name:"montymi/sesh",commit:"c".repeat(40)};
test("binds exact revision and caps lease",()=>{
  const p=planRun(claim,repo,now);
  assert.equal(p.timeout,90000);
  assert.match(p.name,/^sesh-[0-9a-f]{64}$/);
  assert.notEqual(p.name,planRun({...claim,claim_id:2},repo,now).name);
  assert.notEqual(p.name,planRun(claim,{...repo,commit:"d".repeat(40)},now).name);
  for(const c of [{...claim,service:"other"},{...claim,nonce:"bad"},{...claim,expires_at:new Date(now).toISOString()}]) assert.throws(()=>planRun(c,repo,now));
  assert.throws(()=>planRun(claim,{...repo,name:"other/sesh"},now));
  assert.throws(()=>planRun(claim,{...repo,commit:"main"},now));
});
test("records startup before creation and stops on execution failure",async()=>{
  const plan=planRun(claim,repo,now), events=[];
  await assert.rejects(withReservedWorker({plan,reservation:{name:plan.name,state:"reserved"},mark:async(s)=>events.push(s),create:async(o)=>{assert.equal(o.networkPolicy,"deny-all");events.push("create");return {stop:async()=>events.push("stop")};},execute:async()=>{throw Error("failed");}}));
  assert.deepEqual(events,["starting","create","running","stopping","stop","stopped"]);
});
test("ambiguous create and failed teardown never mark stopped",async()=>{
  const plan=planRun(claim,repo,now),events=[];
  const base={plan,reservation:{name:plan.name,state:"reserved"},mark:async(s)=>events.push(s),execute:async()=>0};
  await assert.rejects(withReservedWorker({...base,create:async()=>{throw Error("transport");}}));
  assert.deepEqual(events,["starting"]);
  events.length=0;
  await assert.rejects(withReservedWorker({...base,create:async()=>({stop:async()=>{throw Error("stop");}})}));
  assert.deepEqual(events,["starting","running","stopping"]);
});

test("expired plan does not reserve or provision",async()=>{
  const plan=planRun(claim,repo,now),events=[];
  await assert.rejects(withReservedWorker({plan:{...plan,expiresAt:Date.now()},reservation:{name:plan.name,state:"reserved"},mark:async()=>events.push("mark"),create:async()=>events.push("create"),execute:async()=>0}));
  assert.deepEqual(events,[]);
});
test("reservation conflict does not provision",async()=>{
  const plan=planRun(claim,repo,now);
  await assert.rejects(withReservedWorker({plan,reservation:{name:plan.name,state:"reserved"},mark:async(s,n,expected)=>{assert.equal(expected,"reserved");throw Error("conflict");},create:async()=>assert.fail("must not provision"),execute:async()=>0}));
});
test("a sandbox may live as long as the lease allows, up to the cap",()=>{
 const lease=ms=>planRun({...claim,expires_at:new Date(now+ms).toISOString()},repo,now).timeout;
 assert.equal(lease(30*60000),30*60000-30000);          // the real 30-minute lease: 29.5 minutes, no longer capped at 10
 assert.equal(lease(2*60*60000),MAX_SANDBOX_MS);        // a longer lease is capped
 assert.equal(MAX_SANDBOX_MS,2_400_000);
});
test("the sandbox cap and the delivery reserve are settings, bounded, and unset they are today's values",()=>{
 assert.equal(maxSandboxMs({}),2_400_000);assert.equal(deliveryReserveMs({}),0);
 assert.equal(maxSandboxMs({SYMPHONY_RUNTIME_MAX_SANDBOX_MS:"2640000"}),2_640_000);
 assert.equal(maxSandboxMs({SYMPHONY_RUNTIME_MAX_SANDBOX_MS:"86400000"}),86_400_000);
 for(const bad of ["","0","59999","86400001","-1","1.5","abc","1e6"," 5","9999999999"])assert.equal(maxSandboxMs({SYMPHONY_RUNTIME_MAX_SANDBOX_MS:bad}),2_400_000,bad);
 assert.equal(deliveryReserveMs({SYMPHONY_DELIVERY_RESERVE_MS:"600000"}),600_000);
 for(const bad of ["","-1","3600001","abc","1.5"])assert.equal(deliveryReserveMs({SYMPHONY_DELIVERY_RESERVE_MS:bad}),0,bad);
});
test("a longer lease and a reserve give the worker the cap, and leave the reserve for delivery",()=>{
 const was={cap:process.env.SYMPHONY_RUNTIME_MAX_SANDBOX_MS,res:process.env.SYMPHONY_DELIVERY_RESERVE_MS};
 try{
  process.env.SYMPHONY_RUNTIME_MAX_SANDBOX_MS="2640000";process.env.SYMPHONY_DELIVERY_RESERVE_MS="600000";   // 44 minutes, 10 minutes
  const lease=ms=>planRun({...claim,expires_at:new Date(now+ms).toISOString()},repo,now);
  assert.equal(lease(60*60000).timeout,2_640_000);                       // 60 minute lease: the 44 minute cap binds, 15.5 minutes are left for delivery
  assert.equal(lease(30*60000).timeout,30*60000-30000-600000);           // a 30 minute lease: 19.5 minutes for the worker, the rest reserved
  assert.throws(()=>lease(10*60000),/claim lease too short/);            // too short once the reserve is kept
  assert.ok(lease(60*60000).expiresAt-now-lease(60*60000).timeout>=600000+30000);   // delivery always has at least the reserve
 }finally{
  for(const [k,v] of [["SYMPHONY_RUNTIME_MAX_SANDBOX_MS",was.cap],["SYMPHONY_DELIVERY_RESERVE_MS",was.res]])v===undefined?delete process.env[k]:process.env[k]=v;
 }
});
