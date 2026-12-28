// Local functional fixtures exercise the real dispatcher, controller and SQLite
// records. The service/provider edges are fixtures; this does not run a live agent.
import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {dispatchReport} from "./report-run.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {authorityEvidence} from "./authority-evidence.mjs";
import {passingReceipt,fakePlan,fakeWrite} from "./test-support/validation.mjs";

const repo={name:"montymi/sesh",commit:"c".repeat(40)},pr="https://github.com/montymi/sesh/pull/8";
const title="Private approved title",description="Private work instructions",context="Private architecture context";
const text_hash="sha256:"+createHash("sha256").update(JSON.stringify([title,description])).digest("hex");
const ticket={id:30,session:"Sesh",status:"ready",ready_revision:19,title,description,text_hash};
async function fixture(t,{readMode}={}){
 const dir=mkdtempSync(join(tmpdir(),"authority-evidence-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const seen={};
 const result=await dispatchOnce({requireContract:false,store,repo,files:["a.py"],newFiles:["migration.py"],readMode,readTicket:async()=>ticket,
  preflight:async()=>({passed:true,cleanup:"stopped",stage:"cleanup",category:null}),
  admit:async(binding,r,scope)=>{
   seen.admission={binding,scope};
   return {...binding,repo:r.name,commit:r.commit,fileScopeHash:scope.fileScopeHash,readMode,subject:"private-initiator",
    userAuthorized:true,serviceAuthorized:true,ariadne:{status:"available",serviceAuthorized:true,userRepoVisible:true,
     snapshot:"private-graph-snapshot",asOf:r.commit,queries:["repos","query","neighbors","connections","decisions"],context}};
  },
  claimTicket:async binding=>{
   seen.claim=binding;
   return {service:"symphony",id:binding.ticketId,claim_id:8,ready_revision:binding.revision,text_hash:binding.textHash,
    nonce:binding.nonce,expires_at:new Date(Date.now()+120000).toISOString()};
  },
  broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
  create:async()=>({stop:async()=>{seen.stopped=true;}}),
  launch:async(vm,{config,token})=>{
   seen.worker=config;
   seen.read=store.authorizeBroker(token,{kind:"repo.read",runId:config.run,repo:config.repo,commit:config.commit,
    requestId:"1".repeat(32),path:"a.py"});
   return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"answer=2\n"}};
  },
  preparePR:async args=>fakePlan(args),validate:async({plan})=>passingReceipt(plan),
  writePR:async args=>fakeWrite(args,pr),verifyPR:async()=>true,
  submit:async args=>{seen.submission=args;return true;}});
 const run=store.getRun(result.run);
 const records={pre:store.getPreclaim(run.ticket_id,run.revision),intent:store.getDeliveryIntent(run.name),
  delivery:store.getDelivery(run.name),validation:store.getValidationReceipt(run.name)};
 return {store,run,records,seen};
}
const source=records=>({getPreclaim:()=>records.pre,getDeliveryIntent:()=>records.intent,getDelivery:()=>records.delivery,
 getValidationReceipt:()=>records.validation,getReportState:()=>records.report});
const changed=(records,change)=>{const copy=structuredClone(records);change(copy);return source(copy);};

async function reportFixture(t,{state="accepted"}={}){
 const dir=mkdtempSync(join(tmpdir(),"authority-report-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const title="Private report title",description=`Symphony-Report/1 ${repo.commit}\nQuestion Check the private finding.\nF1 | a.py | 1 | private.rule | -`;
 const text_hash="sha256:"+createHash("sha256").update(JSON.stringify([title,description])).digest("hex");
 const item={id:30,session:"Home",status:"ready",ready_revision:1,title,description,text_hash,
  readied_by:"private-initiator",approval_scope:"sha256:"+"b".repeat(64),plan_repo:repo.name,plan_files:["a.py"],plan_new_files:[]};
 let name;
 const execute=dispatchReport({store,ownerSubject:"private-initiator",repo,files:["a.py"],newFiles:[],readMode:"repository",effect:"report",
  readTicket:async()=>item,claimTicket:async b=>({service:"symphony",id:b.ticketId,claim_id:8,ready_revision:b.revision,text_hash:b.textHash,
   nonce:b.nonce,expires_at:new Date(Date.now()+600000).toISOString()}),
  broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
  create:async()=>({stop:async()=>{}}),readSource:async()=>assert.fail("no source quote is requested"),
  launch:async(vm,{config})=>{name=config.run;return {run:name,repo:config.repo,commit:config.commit,refusals:0,
   verdicts:[{id:"F1",verdict:"unsure",basis:"needs_callers",reach:"unknown",impact:"unknown",unchecked:["callers"],quote:"",cites:[]}]};},
  sendReport:async()=>state==="accepted"});
 if(state==="accepted")await execute;else await assert.rejects(execute,{code:"report_unconfirmed"});
 if(state==="refused")store.refuseReport(name);
 const run=store.getRun(name),records={pre:store.getPreclaim(run.ticket_id,run.revision),report:store.getReportState(name)};
 return {store,run,records};
}

test("the recorded approval, agent scope, candidate and submission retain one identity",async t=>{
 const {store,run,seen,records}=await fixture(t);
 const out=authorityEvidence(store,run);
 assert.equal(out.status,"matched");assert.equal(out.basis,"historical_records");
 assert.deepEqual(out.approval,{status:"recorded",ticketId:30,revision:19,textHash:text_hash,
  recordedAt:records.pre.created_at,method:"unrecorded"});
 assert.equal(out.claim.id,seen.submission.claim.claim_id);assert.equal(out.claim.run,seen.worker.run);
 assert.equal(out.claim.repo,seen.read.repo);assert.equal(out.claim.base,seen.read.commit);
 assert.equal(out.approval.textHash,seen.claim.textHash);assert.equal(out.approval.textHash,seen.submission.claim.text_hash);
 assert.equal(out.scope.hash,seen.admission.scope.fileScopeHash);
 assert.equal(out.scope.hash,fileScopeHash({files:seen.worker.files,newFiles:seen.worker.newFiles}));
 assert.deepEqual(out.scope,{status:"matched",hash:seen.admission.scope.fileScopeHash,readMode:"scoped",files:1,newFiles:1});
 assert.equal(out.validation.id,records.validation.id);assert.equal(out.validation.head,records.intent.head);
 assert.deepEqual(out.delivery,{status:"submitted",pr:seen.submission.pr,updatedAt:records.delivery.updated_at});
 assert.equal(out.admission.evidenceDigest,records.pre.admission_digest);
 assert.equal(out.admission.signatureProfile,"unrecorded");assert.equal(seen.stopped,true);
});

test("repository discovery remains explicit while paths and private payloads remain absent",async t=>{
 const {records,run}=await fixture(t,{readMode:"repository"});
 const reader={...source(records),getAdmissionEnvelope(){assert.fail("an envelope must not be read");},
  runOwner(){assert.fail("private attribution must not be read");},traceEvents(){assert.fail("trace text must not be read");}};
 const before=JSON.stringify(records),out=authorityEvidence(reader,run),encoded=JSON.stringify(out);
 assert.equal(out.status,"matched");assert.equal(out.scope.readMode,"repository");
 for(const privateValue of [title,description,context,"private-initiator","private-graph-snapshot",records.pre.nonce,
  "a.py","migration.py","answer=2",'"payload"','"body"','"subject"','"issuer"','"contextHash"'])
  assert.equal(encoded.includes(privateValue),false,privateValue);
 assert.ok(Buffer.byteLength(encoded)<2500);assert.equal(JSON.stringify(records),before);
});

test("legacy gaps are named without inventing an approval ceremony or admission signature",async t=>{
 const {records,run}=await fixture(t);
 for(const [missing,section] of [["pre","approval"],["validation","validation"],["delivery","delivery"]]){
  const out=authorityEvidence(changed(records,r=>{delete r[missing];if(missing==="delivery")delete r.intent;}),run);
  assert.equal(out.status,"partial");assert.deepEqual(out[section],{status:"unrecorded"});
 }
 const withoutIntent=authorityEvidence(changed(records,r=>delete r.intent),run);
 assert.equal(withoutIntent.status,"partial");assert.equal(withoutIntent.scope.status,"recorded");
 assert.equal("files" in withoutIntent.scope,false);
 const bare=authorityEvidence({},run);
 assert.equal(bare.status,"partial");assert.equal(bare.claim.status,"recorded");
 for(const key of ["approval","admission","scope","validation","delivery"])assert.deepEqual(bare[key],{status:"unrecorded"});
});

test("conflicting historical bindings never present a matched chain",async t=>{
 const {records,run}=await fixture(t);
 const conflicts=[
  r=>r.pre.ticket_id++,r=>r.pre.revision++,r=>r.pre.repo="montymi/other",r=>r.pre.commit_sha="a".repeat(40),
  r=>r.pre.text_hash="sha256:"+"a".repeat(64),r=>r.pre.evidence="invalid private data",
  r=>r.pre.evidence=JSON.stringify({fileScopeHash:"a".repeat(64)}),
  r=>r.pre.evidence=JSON.stringify({...JSON.parse(r.pre.evidence),readMode:"repository"}),
  r=>r.intent.claimId++,r=>r.intent.expiresAt++,r=>r.intent.head="a".repeat(40),
  r=>r.intent.scope.newFiles=[],r=>r.delivery.run_name="sesh-"+"a".repeat(64),
  r=>r.delivery.pr="https://github.com/montymi/other/pull/8",r=>r.delivery.state="writing",
  r=>delete r.delivery];
 for(const change of conflicts){
  const out=authorityEvidence(changed(records,change),run);
  assert.equal(out.status,"inconsistent");
  for(const key of ["approval","admission","claim","scope","validation","delivery"])assert.deepEqual(out[key],{status:"unavailable"});
 }
});

test("operational history stays distinct from the durable delivery state and current policy",async t=>{
 const {store,run,records}=await fixture(t);
 store.recordTrace(run.name,"run.outcome",{outcome:"failed",code:"delivery_github_refused"});
 assert.equal(authorityEvidence(store,run).delivery.status,"submitted");
 // A historical repository no longer in today's fixture policy is still a
 // record. The projection does not re-admit it or consult that policy.
 const older=structuredClone(records),oldRun={...run,repo:"historical/project"};
 older.pre.repo=older.intent.repo=older.validation.receipt.repo=oldRun.repo;
 older.delivery.pr="https://github.com/historical/project/pull/8";
 older.validation.id=createHash("sha256").update(JSON.stringify(older.validation.receipt)).digest("hex");
 assert.equal(authorityEvidence(source(older),oldRun).status,"matched");
});

test("read failures and unavailable receipts stay content-free",async t=>{
 const {records,run}=await fixture(t);
 const out=authorityEvidence({...source(records),getPreclaim(){throw Error("private database details");}},run);
 assert.equal(out.status,"unavailable");assert.equal(JSON.stringify(out).includes("private"),false);
 assert.equal(authorityEvidence(changed(records,r=>r.validation.id="a".repeat(64)),run).status,"unavailable");
});

test("a real owner-ready report records its own approval and accepted report delivery without Hades",async t=>{
 const {store,run}=await reportFixture(t);
 const reader={...store,getReport(){assert.fail("the projection must not read report words");}};
 const out=authorityEvidence(reader,run),encoded=JSON.stringify(out);
 assert.equal(out.status,"reported");assert.equal(out.approval.method,"sesh_owner_ready");
 assert.equal(out.approval.evidenceDigest,store.getPreclaim(30,1).admission_digest);
 assert.deepEqual(out.admission,{status:"not_required",reason:"sesh_owner_ready_report"});
 assert.deepEqual(out.validation,{status:"not_required",reason:"read_only_report"});
 assert.deepEqual(out.delivery,{kind:"report",status:"accepted",updatedAt:store.getReportState(run.name).updated_at});
 assert.deepEqual(Object.keys(store.getReportState(run.name)).sort(),["run_name","state","updated_at"]);
 for(const privateValue of ["Private report title","private finding","private.rule","private-initiator","needs_callers",'"text"','"subject"','"nonce"','"pr"'])
  assert.equal(encoded.includes(privateValue),false,privateValue);
 assert.ok(Buffer.byteLength(encoded)<2500);
});

test("pending and refused reports remain explicit without claiming delivery completed",async t=>{
 for(const state of ["pending","refused"]){
  const {store,run}=await reportFixture(t,{state});
  const out=authorityEvidence(store,run);
  assert.equal(out.status,"partial");assert.equal(out.delivery.kind,"report");assert.equal(out.delivery.status,state);
  assert.equal(out.validation.status,"not_required");assert.equal(out.admission.status,"not_required");
 }
});

test("historical Hades-backed reports preserve their recorded admission and missing records stay unknown",async t=>{
 const {records,run}=await reportFixture(t);
 const legacy=structuredClone(records),metadata=JSON.parse(legacy.pre.evidence);
 delete metadata.authorization;legacy.pre.evidence=JSON.stringify(metadata);
 const out=authorityEvidence(source(legacy),run);
 assert.equal(out.status,"reported");assert.equal(out.approval.method,"unrecorded");
 assert.equal(out.admission.status,"recorded");assert.equal(out.admission.signatureProfile,"unrecorded");
 assert.equal(out.delivery.status,"accepted");assert.equal(out.delivery.kind,"report");
 const missingMode=structuredClone(legacy),withoutMode=JSON.parse(missingMode.pre.evidence);
 delete withoutMode.readMode;missingMode.pre.evidence=JSON.stringify(withoutMode);
 assert.equal(authorityEvidence(source(missingMode),run).status,"inconsistent");
 const noPre=authorityEvidence(changed(records,r=>delete r.pre),run);
 assert.equal(noPre.status,"partial");assert.deepEqual(noPre.approval,{status:"unrecorded"});
 assert.deepEqual(noPre.admission,{status:"unrecorded"});assert.equal(noPre.delivery.status,"accepted");
 const noReport=authorityEvidence(changed(records,r=>delete r.report),run);
 assert.equal(noReport.status,"partial");assert.deepEqual(noReport.delivery,{status:"unrecorded"});
});

test("Sesh-only report markers cannot relabel write records or conflicting report delivery",async t=>{
 const {records,run}=await reportFixture(t);
 const conflicts=[
  r=>{const m=JSON.parse(r.pre.evidence);delete m.effect;r.pre.evidence=JSON.stringify(m);},
  r=>{const m=JSON.parse(r.pre.evidence);delete m.readMode;r.pre.evidence=JSON.stringify(m);},
  r=>{const m=JSON.parse(r.pre.evidence);m.authorization="unknown";r.pre.evidence=JSON.stringify(m);},
  r=>r.report.run_name="sesh-"+"a".repeat(64),r=>r.report.state="submitted",r=>r.report.updated_at=run.updated_at-1,
  r=>r.delivery={run_name:run.name,state:"submitted",pr,updated_at:Date.now()}
 ];
 for(const change of conflicts){
  const out=authorityEvidence(changed(records,change),run);
  assert.equal(out.status,"inconsistent");
  for(const key of ["approval","admission","claim","scope","validation","delivery"])assert.deepEqual(out[key],{status:"unavailable"});
 }
 const out=authorityEvidence({...source(records),getReportState(){throw Error("private report text");}},run);
 assert.equal(out.status,"unavailable");assert.equal(JSON.stringify(out).includes("private"),false);
 assert.equal(authorityEvidence(source(records),run,{status:"passed"}).status,"inconsistent");
});
