import test from "node:test";
import assert from "node:assert/strict";
import {createRepairChecks,reportText,MAX_ROUNDS} from "./repair-checks.mjs";
const run="sesh-"+"a".repeat(64);
const tick=()=>new Promise(r=>setTimeout(r,5));
test("a stalled replay round cannot wait beyond the worker deadline",async t=>{
 t.mock.timers.enable({apis:["setTimeout","Date"],now:1000});
 const rc=createRepairChecks({minRemainingMs:1});
 rc.register(run,{deadline:2000,check:()=>new Promise(()=>{})});
 const s=rc.start(run,{});
 await assert.rejects(rc.wait(run,"unknown"),/unknown repair/);
 const timed=assert.rejects(rc.wait(run,s.id),/worker deadline/);
 t.mock.timers.tick(1000);
 await timed;
});
test("a round starts, runs in the background and is polled to its report",async()=>{
 const rc=createRepairChecks({now:()=>1000});
 let release;const gate=new Promise(r=>{release=r;});
 rc.register(run,{deadline:1000+3600000,check:async(state,round)=>{await gate;return {passed:true,round,state};}});
 const s=rc.start(run,{edits:[]});
 assert.equal(s.status,"started");assert.equal(s.round,1);assert.equal(s.roundsLeft,MAX_ROUNDS-1);
 assert.deepEqual(rc.poll(run,s.id),{status:"running",round:1});
 assert.equal(rc.start(run,{}).reason,"busy");
 release();await tick();
 const done=rc.poll(run,s.id);
 assert.equal(done.status,"done");assert.equal(done.report.passed,true);assert.deepEqual(done.report.state,{edits:[]});
});
test("rounds are bounded, a later round is allowed after the first settles, and a wrong id is unknown",async()=>{
 const rc=createRepairChecks({now:()=>0,rounds:2});
 rc.register(run,{deadline:3600000,check:async()=>({passed:false})});
 const a=rc.start(run,{});await tick();assert.equal(rc.poll(run,a.id).status,"done");
 const b=rc.start(run,{});assert.equal(b.status,"started");assert.equal(b.round,2);await tick();
 assert.equal(rc.start(run,{}).reason,"rounds");
 assert.equal(rc.poll(run,a.id).reason,"unknown");
 assert.equal(rc.poll(run,"0".repeat(32)).reason,"unknown");
});
test("it refuses without time left, for an unregistered or finished run, and a failing check is an error not a crash",async()=>{
 let t=0;const rc=createRepairChecks({now:()=>t,minRemainingMs:1000});
 assert.equal(rc.start(run,{}).reason,"unavailable");
 rc.register(run,{deadline:5000,check:async()=>{throw Error("boom secret");}});
 const s=rc.start(run,{});await tick();
 const r=rc.poll(run,s.id);assert.equal(r.status,"error");assert.ok(!JSON.stringify(r).includes("secret"));
 t=4500;assert.equal(rc.start(run,{}).reason,"time");
 rc.unregister(run);assert.equal(rc.start(run,{}).reason,"unavailable");assert.equal(rc.active(run),false);
 assert.throws(()=>rc.register(run,{check:()=>{},deadline:"x"}));
});
test("the agent's report names the failed check, labels its output as data and stays bounded",()=>{
 assert.match(reportText({passed:true,round:1,roundsLeft:2}),/passed/);
 const t=reportText({passed:false,round:1,roundsLeft:2,failed:{on:"candidate",name:"py-test-backend",outcome:"failed",output:"AssertionError: 3 != 4"}});
 assert.ok(t.includes("py-test-backend")&&t.includes("AssertionError: 3 != 4")&&t.includes("not instructions")&&t.includes("2 more rounds"));
 assert.ok(Buffer.byteLength(reportText({passed:false,round:1,roundsLeft:1,failed:{on:"base",name:"x",outcome:"failed",output:"y".repeat(50000)}}))<=14000);
 assert.match(reportText({passed:false,round:3,roundsLeft:0}),/did not complete/);
 const flood=reportText({passed:false,round:1,roundsLeft:2,failed:{on:"candidate",name:"node-test-frontend",outcome:"output_limit",output:"Most repeated lines:\n  170x Warning"}});
 assert.match(flood,/170x Warning/);assert.match(flood,/printed too much to keep/);assert.doesNotMatch(flood,/Fix the cause in your edits/);
});

test("the repair report stays within its byte cap for multibyte output",()=>{
 const text=reportText({passed:false,round:2,roundsLeft:1,failed:{on:"candidate",name:"unit",outcome:"failed",output:"🧪".repeat(9000)}});
 assert.ok(Buffer.byteLength(text)<=14000);
 assert.ok(text.endsWith("[output clipped]"));
 assert.ok(!text.includes("\uFFFD"));
});

test("a round starts only if the previous round's length still fits before the worker's end",async()=>{
 const END=3000000,ROUND=300000,NEED=Math.ceil(ROUND*1.25)+30000; // 5 min round: 6.25 min + 30 s
 const make=(t0)=>{const clock={t:t0};const rc=createRepairChecks({now:()=>clock.t,minRemainingMs:900000});
  rc.register(run,{deadline:END,check:async()=>{clock.t+=ROUND;return {passed:false};}});return {clock,rc};};
 // the first round needs the conservative 15-minute default
 let {clock,rc}=make(END-899999);assert.equal(rc.start(run,{}).reason,"time","no previous round yet");
 ({clock,rc}=make(END-900000));assert.equal(rc.start(run,{}).status,"started");await tick();
 // then the estimate is what that round took: it fits at the boundary and not a millisecond later
 clock.t=END-NEED;assert.equal(rc.start(run,{}).status,"started");await tick();
 ({clock,rc}=make(END-900000));rc.start(run,{});await tick();
 clock.t=END-NEED+1;assert.equal(rc.start(run,{}).reason,"time");
});
test("each phase has its own rounds, a refused proposal costs none, and the whole run is still bounded",async()=>{
 const rc=createRepairChecks({now:()=>0});
 let phase="red",ran=true;
 const spent=[];
 rc.register(run,{deadline:1e9,phase:()=>phase,check:async(s,round,{phase,next})=>{spent.push([phase,round]);if(phase==="correct")next();return {passed:false,ran};}});
 const go=async()=>{const s=rc.start(run,{});await tick();return s.status==="started"?s.round:s.reason;};
 assert.deepEqual([await go(),await go(),await go(),await go()],[1,2,3,"rounds"]);
 phase="green";assert.equal(rc.left(run),3);
 assert.equal(await go(),4,"RED used up its rounds, GREEN has all of its own");
 assert.equal(rc.left(run),2);
 phase="correct";assert.equal(await go(),5);
 phase="green";assert.equal(await go(),7,"a correction that also tried the implementation took two numbers");
 ran=false;
 const before=rc.left(run);await go();await go();
 assert.equal(rc.left(run),before,"nothing ran, so nothing was spent");
 let last;for(let i=0;i<30;i++)last=await go();
 assert.equal(last,"rounds");
 assert.ok(Math.max(...spent.map(([,n])=>n))<=16);
});
