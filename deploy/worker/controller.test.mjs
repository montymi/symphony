import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {executeApproved} from "./controller.mjs";
function setup(t){
 const dir=mkdtempSync(join(tmpdir(),"controller-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 const events=[],repo={name:"montymi/sesh",commit:"c".repeat(40)},claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(Date.now()+120000).toISOString()};
 const args={store,repo,claim,task:"Change a.py",files:["a.py"],broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
 create:async()=>({stop:async()=>events.push("stop")}),
 launch:async(vm,{config,token})=>{events.push("launch");const read={runId:config.run,kind:"repo.read",repo:repo.name,commit:repo.commit,requestId:"1".repeat(32),path:"other.py"};assert.throws(()=>store.authorizeBroker(token,read));assert.equal(store.authorizeBroker(token,{...read,path:"a.py"}).path,"a.py");return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"answer=2\n"}};},
 validate:async()=>{events.push("validate");return true},
 writePR:async()=>{events.push("pr");return "https://github.com/montymi/sesh/pull/1"},
 submit:async()=>{events.push("submit");return true}};
 return {args,events};
}
test("approved scope enforced and ordered stop, validation, PR, submit",async t=>{const {args,events}=setup(t);const result=await executeApproved(args);assert.equal(result.pr,"https://github.com/montymi/sesh/pull/1");assert.deepEqual(events,["launch","stop","validate","pr","submit"]);assert.equal(args.store.get(result.run).state,"stopped");assert.equal(args.store.getDelivery(result.run).state,"submitted");});
test("failed validation prevents PR and submit",async t=>{const {args,events}=setup(t);args.validate=async()=>false;await assert.rejects(executeApproved(args));assert.deepEqual(events,["launch","stop"]);});
test("unconfirmed submit fails closed",async t=>{const {args,events}=setup(t);args.submit=async({claim,pr})=>{const {planRun}=await import("./lifecycle.mjs");const run=planRun(claim,args.repo).name;assert.equal(args.store.getDelivery(run).pr,pr);assert.equal(args.store.getDelivery(run).state,"pr_recorded");return false};await assert.rejects(executeApproved(args));assert.deepEqual(events,["launch","stop","validate","pr"]);});
test("out-of-scope proposal never reaches validation",async t=>{const {args,events}=setup(t);const launch=args.launch;args.launch=async(...a)=>({...await launch(...a),replacements:{"other.py":"x"}});await assert.rejects(executeApproved(args));assert.deepEqual(events,["launch","stop"]);});

test("controller accepts only explicitly approved new paths without granting read access",async t=>{
 const {args}=setup(t);args.newFiles=["migration.py"];
 args.launch=async(vm,{config,token})=>{
  assert.deepEqual(config.newFiles,["migration.py"]);
  assert.throws(()=>args.store.authorizeBroker(token,{runId:config.run,kind:"repo.read",repo:config.repo,commit:config.commit,requestId:"1".repeat(32),path:"migration.py"}));
  return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"migration.py":"x=2\n"}};
 };
 args.validate=async({replacements})=>Object.keys(replacements).join()==="migration.py";
 assert.equal((await executeApproved(args)).pr,"https://github.com/montymi/sesh/pull/1");
});

test("ambiguous PR operation persists intent and never submits",async t=>{
 const {args,events}=setup(t);const {planRun}=await import("./lifecycle.mjs");const run=planRun(args.claim,args.repo).name;
 args.writePR=async()=>{assert.equal(args.store.getDelivery(run).state,"writing");throw Error("ambiguous network outcome")};
 await assert.rejects(executeApproved(args));assert.equal(args.store.getDelivery(run).state,"writing");assert.deepEqual(events,["launch","stop","validate"]);
 await assert.rejects(executeApproved(args));assert.deepEqual(events,["launch","stop","validate"]);
});
