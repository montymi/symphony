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
