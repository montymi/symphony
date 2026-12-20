import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {RESULT_MAX_BYTES,RESULT_BUDGET_BYTES,MAX_NEW_FILE_BYTES,ENVELOPE_IN_BYTES,runFloor,scopedLimits} from "./envelope.mjs";
import {workerWrapper} from "./vercel-launcher.mjs";
import {MAX_FILE_BYTES,MAX_REPLACEMENT_BYTES} from "./edits.mjs";

const py=name=>{const m=new RegExp("^"+name+"\\s*=\\s*(\\d+)\\s*$","m").exec(readFileSync(new URL("./deepagents_worker.py",import.meta.url),"utf8"));assert.ok(m,name);return Number(m[1]);};

test("the worker, the wrapper and the controller agree on the result bound (docs/contracts/run-envelope.md)",()=>{
 assert.equal(py("RESULT_BUDGET"),RESULT_BUDGET_BYTES);
 assert.equal(py("MAX_NEW_FILE"),MAX_NEW_FILE_BYTES);
 assert.equal(py("MAX"),ENVELOPE_IN_BYTES);
 // the worker's budget leaves headroom under what the wrapper allows, which equals what the controller accepts after edits
 assert.ok(RESULT_BUDGET_BYTES<=RESULT_MAX_BYTES*0.97);
 assert.equal(RESULT_MAX_BYTES,MAX_REPLACEMENT_BYTES);
 assert.equal(MAX_NEW_FILE_BYTES,MAX_FILE_BYTES);
 // the wrapper that goes into the sandbox carries exactly those numbers and no leftover 64 KiB result limit
 assert.ok(workerWrapper.includes(`RLIMIT_FSIZE,(${RESULT_MAX_BYTES},${RESULT_MAX_BYTES})`));
 assert.ok(workerWrapper.includes(`out.read(${RESULT_MAX_BYTES+1})`));
 assert.ok(workerWrapper.includes(`len(result)>${RESULT_MAX_BYTES}`));
 assert.ok(workerWrapper.includes(`len(data)>${ENVELOPE_IN_BYTES}`));
 assert.ok(!/\$\{|65537/.test(workerWrapper));
});

test("the minimum run size grows with the signed scope and only ever raises the operator's limits",()=>{
 assert.deepEqual({...runFloor(1)},{calls:60,reads:30});
 assert.deepEqual({...runFloor(6)},{calls:160,reads:80});
 assert.deepEqual({...runFloor(14)},{calls:320,reads:160});
 assert.deepEqual({...runFloor(16)},{calls:360,reads:180});
 for(const bad of [0,17,1.5,"3",NaN,undefined])assert.throws(()=>runFloor(bad),/invalid scope size/);
 const base={models:["m"],maxOutputTokens:131072,totalUnits:100000000,reads:200,calls:100};
 assert.deepEqual(scopedLimits(base,14),{...base,calls:320,reads:200});   // calls raised, reads already above the floor
 assert.deepEqual(scopedLimits(base,1),base);                              // never lowered
 assert.deepEqual(scopedLimits({...base,calls:5000},14).calls,5000);
 assert.equal(scopedLimits({models:["m"]},2).calls,80);                    // missing limits fall back to the floor
 assert.equal(base.calls,100);                                             // the operator's object is not changed
});

test("the real wrapper passes a large result and still refuses an oversized one",async()=>{
 const {mkdtempSync,writeFileSync,rmSync}=await import("node:fs");
 const {tmpdir}=await import("node:os");
 const {join}=await import("node:path");
 const {spawnSync}=await import("node:child_process");
 const run=(bytes)=>{
  const dir=mkdtempSync(join(tmpdir(),"wrap-"));
  try{
   writeFileSync(join(dir,"symphony-envelope.json"),"{}");
   writeFileSync(join(dir,"symphony-worker.py"),`import sys\nsys.stdout.write("x"*${bytes})\n`);
   const r=spawnSync("python3",["-I","-c",workerWrapper],{cwd:dir,maxBuffer:RESULT_MAX_BYTES*3});
   return {code:r.status,out:r.stdout?.length??0};
  }finally{rmSync(dir,{recursive:true,force:true});}
 };
 const ok=run(900000);                       // far past the old 64 KiB, inside the budget
 assert.equal(ok.code,0);assert.equal(ok.out,900000);
 const exact=run(RESULT_MAX_BYTES);          // exactly the bound still passes
 assert.equal(exact.code,0);assert.equal(exact.out,RESULT_MAX_BYTES);
 // over the bound the run fails and nothing partial is passed on (Python ignores the file-size signal, so the child's write
 // fails and it exits 1; the wrapper's 11 is for a child that is killed by it)
 for(const over of [RESULT_MAX_BYTES+1,5000000]){const r=run(over);assert.notEqual(r.code,0);assert.equal(r.out,0);}
});
