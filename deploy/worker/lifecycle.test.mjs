import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {planRun, withReservedWorker, MAX_SANDBOX_MS} from "./lifecycle.mjs";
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
