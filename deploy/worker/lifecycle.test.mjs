import test from "node:test";
import assert from "node:assert/strict";
import {planRun, withReservedWorker} from "./lifecycle.mjs";
const now=Date.now();
const claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
const repo={name:"montymi/sesh",commit:"c".repeat(40)};
test("binds exact revision and caps lease",()=>{
  const p=planRun(claim,repo,now);
  assert.equal(p.timeout,90000);
  assert.equal(p.name,"sesh-30-1-"+"b".repeat(32));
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
