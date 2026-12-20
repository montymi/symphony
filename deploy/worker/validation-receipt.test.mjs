import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {fakePlan,passingReceipt} from "./test-support/validation.mjs";
import {validateReceipt,receiptBlock,receiptId} from "./validation-receipt.mjs";
import {gitMock,memoryJournal,commit} from "./test-support/github.mjs";
import {githubWriter} from "./github-writer.mjs";
const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(Date.now()+600000).toISOString()};
const args={repo:{name:"montymi/sesh",commit},claim,run:"sesh-"+"a".repeat(64),title:"Approved edit",session:"Sesh",replacements:{"a.py":"x=2\n"}};
const plan=fakePlan(args);

test("receipt requires all configured checks on base and exact candidate, with content-free bounded fields",()=>{
 const receipt=passingReceipt(plan);assert.equal(validateReceipt(receipt,plan),receipt);
 assert.match(receiptId(receipt),/^[0-9a-f]{64}$/);assert.ok(receiptBlock(receipt).includes('"head": "'+plan.head+'"'));
 const corruptions=[
  r=>{r.checks.pop();},r=>{r.checks[0].name="other";},r=>{r.checks[0].on="candidate";},
  r=>{r.checks.at(-1).commit=plan.base;},r=>{r.checks.at(-1).tree=plan.baseTree;},r=>{r.head="f".repeat(40);},
  r=>{r.checks[0].outcome="failed";},r=>{r.checks[0].durationMs=-1;},r=>{r.configHash="f".repeat(64);},
  r=>{r.cleanup="unconfirmed";},r=>{r.checks[0].output="secret";},r=>{r.error="secret";},r=>{r.finishedAt=r.startedAt-1;}
 ];
 for(const mutate of corruptions){const r=structuredClone(receipt);mutate(r);assert.throws(()=>validateReceipt(r,plan));}
});

test("a stored receipt stays valid under the config it was recorded with, but only a well-formed one",()=>{
 const receipt=passingReceipt(plan);
 const old=structuredClone(receipt);old.configHash="a".repeat(64);          // the profile gained a host since
 assert.throws(()=>validateReceipt(old,plan));
 assert.equal(validateReceipt(old,plan,{storedConfig:true}),old);
 for(const bad of ["f","A".repeat(64),undefined,7]){const r=structuredClone(receipt);r.configHash=bad;assert.throws(()=>validateReceipt(r,plan,{storedConfig:true}));}
 const other=structuredClone(old);other.checks[0].name="other";assert.throws(()=>validateReceipt(other,plan,{storedConfig:true}),"the checks are still compared");
 const head=structuredClone(old);head.head="f".repeat(40);assert.throws(()=>validateReceipt(head,plan,{storedConfig:true}));
});

test("missing or incomplete evidence blocks the first GitHub mutation",async()=>{
 const git=gitMock(),write=githubWriter({token:"write",readToken:"read",repo:args.repo.name,files:["a.py"],fetcher:git.fetcher}),prepared=await write.prepare(args);
 for(const validation of [undefined,true,{...passingReceipt(prepared),checks:[]}])
  await assert.rejects(write({...args,prepared,validation,journal:memoryJournal()}));
 assert.equal(git.calls.filter(c=>c.method==="POST").length,0);
});

test("a changed live head or missing receipt blocks final delivery verification",async()=>{
 const git=gitMock(),write=githubWriter({token:"write",readToken:"read",repo:args.repo.name,files:["a.py"],fetcher:git.fetcher}),prepared=await write.prepare(args);
 const journal=memoryJournal(),validation=passingReceipt(prepared),pr=await write({...args,prepared,validation,journal});
 assert.ok(pr);assert.ok(git.prs[0].body.includes(receiptId(validation)));assert.ok(git.prs[0].body.includes("## Validation receipt"));
 git.refs.set(journal.plan.branch,"f".repeat(40));
 await assert.rejects(write.recover(journal.plan,journal,{allowCreate:false}),e=>e.code==="delivery_branch_mismatch");
 await assert.rejects(write.recover({...journal.plan,validation:undefined},journal,{allowCreate:false}));
 assert.equal(git.prs.length,1);
});

test("a valid receipt that records a failed check is named as a failed check, with the stage",()=>{
 const base=passingReceipt(plan);
 const failedCandidate=structuredClone(base);failedCandidate.checks[failedCandidate.checks.length/2+1].outcome="failed";
 for(const c of failedCandidate.checks.slice(failedCandidate.checks.length/2+2)){c.outcome="not_run";c.commit=null;c.tree=null;c.durationMs=0;}
 assert.throws(()=>validateReceipt(failedCandidate,plan),e=>e.code==="validation_check_failed"&&e.detail==="candidate_checks");
 // it is still a good receipt when passing is not required, which is how the seam records it
 assert.equal(validateReceipt(failedCandidate,plan,{requirePassed:false}),failedCandidate);
 const failedBase=structuredClone(base);failedBase.checks[0].outcome="timeout";
 assert.throws(()=>validateReceipt(failedBase,plan),e=>e.code==="validation_check_failed"&&e.detail==="base_checks");
 const unconfirmed=structuredClone(base);unconfirmed.cleanup="unconfirmed";
 assert.throws(()=>validateReceipt(unconfirmed,plan),e=>e.code==="validation_cleanup_failed"&&e.detail==="cleanup");
 // a malformed receipt is still a mismatch
 const malformed=structuredClone(base);malformed.head="f".repeat(40);
 assert.throws(()=>validateReceipt(malformed,plan),e=>e.code==="validation_receipt_mismatch");
});
