import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {openRunStore} from "./run-store.mjs";
import {executeApproved} from "./controller.mjs";
import {planRun} from "./lifecycle.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {treeId,blobId,commitId} from "./git-objects.mjs";
import {policy} from "./policy.mjs";
import {passingReceipt,prepareFake,fakeWrite} from "./test-support/validation.mjs";
import {createLoopbackBroker} from "./broker-http.mjs";
const KEY="a1".repeat(32),scope={files:["a.py"],newFiles:["test_a.py"]},base="c".repeat(40),repo={name:"montymi/sesh",commit:base};
const textHash="sha256:"+"a".repeat(64),subject="owner-a",issuer=policy().connect.issuer;
const op=(run,kind,repo,fields={})=>({runId:run,kind,repo:repo.name,commit:repo.commit,...fields});
const edit=(old,newText)=>({kind:"edit",path:"a.py",old,new:newText});
function fixture(t,options={}){
 const dir=mkdtempSync(join(tmpdir(),"resume-continuity-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path,{candidateCheckpointKey:KEY,...options});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 function claim(revision,{repo:target=repo,scope:paths=scope,hash=textHash,owner=subject,now=Date.now()}={}){
  const nonce=store.prepareClaim({ticketId:30,revision,textHash:hash,repo:target.name,commit:target.commit,
   admissionDigest:revision.toString(16).padStart(64,"0"),evidence:JSON.stringify({subject:owner,fileScopeHash:fileScopeHash(paths)})},now);
  return {service:"symphony",id:30,claim_id:revision,ready_revision:revision,text_hash:hash,nonce,expires_at:new Date(now+180000).toISOString()};
 }
 function reserve(revision,opts={}){
  const now=opts.now??Date.now(),target=opts.repo??repo,cl=claim(revision,{...opts,now}),p=planRun(cl,target,now);
  store.reserve(p,cl,now,{issuer,subject:opts.owner??subject});
  return {run:p.name,claim:cl,now,target};
 }
 function start(revision,opts={}){
  const f=reserve(revision,opts);store.mark("starting",f.run,"reserved",f.now);store.mark("running",f.run,"starting",f.now);
  const token=store.grantBroker(f.run,{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2,files:(opts.scope??scope).files},f.now);
  store.grantSpend(f.run,1000,f.now);
  return {...f,token};
 }
 function stop(f){store.revokeBroker(f.run);store.mark("stopping",f.run,"running");store.mark("stopped",f.run,"stopping");}
 function prepared(args){
  const p=prepareFake(store,args),blobs=Object.values(args.replacements).map(content=>({content,sha:blobId(content)}));
  const tree=Object.entries(args.replacements).map(([path,content])=>({path,mode:"100644",type:"blob",sha:blobId(content)})),root=treeId(tree),commit={...p.commit,tree:root};
  return {...p,tree:root,head:commitId(commit),commit,payload:{blobs,trees:[{sha:root,tree}]}};
 }
 function args(revision,overrides={}){
  const cl=claim(revision);
  return {store,repo,claim:cl,...scope,task:"Modify app",session:"Sesh",architecture:{status:"unavailable",subject,reason:"repo_not_indexed",sourceVerified:true},
   broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
   readSource:async()=> "x=1\n",create:async()=>({stop:async()=>{}}),preparePR:async a=>prepared(a),verifyPR:async()=>true,
   validate:async({plan})=>passingReceipt(plan),writePR:async a=>fakeWrite(a,"https://github.com/montymi/sesh/pull/1"),submit:async()=>true,...overrides};
 }
 return {get store(){return store},path,claim,reserve,start,stop,prepared,args,reopen(){store.close();store=openRunStore(path,{candidateCheckpointKey:KEY,...options});}};
}
test("stream is ordered, idempotent, scope-bound and private through the existing broker",async t=>{
 const f=fixture(t),a=f.start(1);
 assert.equal(f.store.startProposalJournal(a.run,scope,undefined,a.now),true);
 const server=createLoopbackBroker({store:f.store,readFile:()=>assert.fail("provider read"),infer:()=>assert.fail("inference")});
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
 const post=(payload,token=a.token)=>fetch("http://127.0.0.1:"+server.address().port+"/v1/operation",{method:"POST",
  headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(payload)});
 const seed=await (await post(op(a.run,"proposal.resume",repo))).json();assert.equal(seed.seq,0);
 const req=op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","2")});
 const first=await (await post(req)).json();assert.equal(first.seq,1);assert.match(first.head,/^[0-9a-f]{64}$/);
 const retry=await (await post(req)).json();assert.equal(retry.head,first.head);assert.equal(retry.replayed,true);
 for(const invalid of [{...req,seq:3},{...req,proposal:edit("1","3")},{...req,seq:2,proposal:{...edit("1","3"),path:"outside.py"}},
  {...req,repo:"montymi/other"},{...req,commit:"d".repeat(40)},{...req,seq:2,proposal:{kind:"new_file",path:"a.py",content:"bad"}}])
  assert.equal((await post(invalid)).status,403);
 assert.equal((await post({...req,seq:2},"b".repeat(64))).status,403);
 assert.equal(f.store.traceEvents(a.run,0,10).filter(e=>e.kind==="proposal.saved").length,1);
 f.stop(a);assert.equal((await post({...req,seq:2})).status,403);
 assert.throws(()=>f.store.finishProposalJournal(a.run,{seq:0,head:seed.head}),/proposal_journal_refused/);
 assert.deepEqual(f.store.finishProposalJournal(a.run,first).edits,[{path:"a.py",old:"1",new:"2"}]);
});
test("killed worker resumes acknowledged work, validator failure saves candidate, next claim skips inference and independently validates",async t=>{
 const f=fixture(t);let run1,run2,run3,validation=0;
 await assert.rejects(executeApproved(f.args(1,{launch:async(vm,{config,token})=>{
  run1=config.run;assert.equal(config.proposalJournal,true);
  f.store.proposalOperation(token,op(run1,"proposal.resume",repo));
  f.store.proposalOperation(token,op(run1,"proposal.save",repo,{seq:1,proposal:edit("1","2")}));
  throw Error("synthetic lease boundary");
 },validate:()=>assert.fail("killed run cannot deliver")})),/lease boundary/);
 assert.equal(f.store.get(run1).state,"stopped");assert.equal(f.store.getDelivery(run1),undefined);
 f.reopen();
 await assert.rejects(executeApproved(f.args(2,{launch:async(vm,{config,token})=>{
  run2=config.run;const seed=f.store.proposalOperation(token,op(run2,"proposal.resume",repo));
  assert.equal(seed.parent,run1);assert.deepEqual(seed.state.edits,[{path:"a.py",old:"1",new:"2"}]);
  const ack=f.store.proposalOperation(token,op(run2,"proposal.save",repo,{seq:1,proposal:{kind:"new_file",path:"test_a.py",content:"assert True\n"}}));
  return {run:run2,repo:repo.name,commit:base,journal:{seq:ack.seq,head:ack.head}};
 },validate:async({replacements})=>{
  validation++;assert.deepEqual({...replacements},{"a.py":"x=2\n","test_a.py":"assert True\n"});throw Error("validator preflight unavailable");
 },writePR:()=>assert.fail("no validation, no PR")})),/validator preflight unavailable/);
 const db=new DatabaseSync(f.path);
 try{assert.ok(db.prepare("SELECT id FROM candidate_checkpoints WHERE run_name=?").get(run2));}finally{db.close();}
 f.reopen();
 const result=await executeApproved(f.args(3,{create:()=>assert.fail("checkpoint must skip worker"),launch:()=>assert.fail("no inference"),
  validate:async({plan,replacements})=>{run3=plan.run;validation++;assert.deepEqual({...replacements},{"a.py":"x=2\n","test_a.py":"assert True\n"});return passingReceipt(plan);}}));
 assert.equal(result.run,run3);assert.equal(validation,2);
 assert.equal(f.store.getDelivery(run3).state,"submitted");
 assert.ok(f.store.traceEvents(run3,0,50).some(e=>e.kind==="checkpoint.reused"));
});
test("fresh admission can rebase proposals onto a changed base, dropping conflicting exact anchors",async t=>{
 const f=fixture(t),a=f.start(1);f.store.startProposalJournal(a.run,scope,undefined,a.now);
 f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","2")}));
 f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:2,proposal:edit("2","3")}));
 f.stop(a);
 const changed={...repo,commit:"d".repeat(40)},b=f.start(2,{repo:changed});
 const prior=f.store.previousProposal(b.run,scope);assert.equal(prior.parent,a.run);
 const {rebaseProposal}=await import("./proposal-journal.mjs");
 const seed=await rebaseProposal(prior.state,scope,async()=> "y=2\n");
 assert.equal(seed.dropped,1);assert.deepEqual(seed.state.edits,[{path:"a.py",old:"2",new:"3"}]);
 assert.equal(f.store.startProposalJournal(b.run,scope,{...seed,parent:prior.parent,head:prior.head}),true);
 const read=f.store.proposalOperation(b.token,op(b.run,"proposal.resume",changed));assert.equal(read.dropped,1);assert.equal(read.state.edits.length,1);
});
test("new approval with changed owner, text or scope cannot inherit older data; intervening mismatch is not skipped",t=>{
 for(const opts of [{owner:"other"},{hash:"sha256:"+"b".repeat(64)},{scope:{files:["other.py"],newFiles:[]}}]){
  const f=fixture(t),a=f.start(1);f.store.startProposalJournal(a.run,scope,undefined,a.now);
  f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","2")}));f.stop(a);
  const b=f.start(2,opts);assert.equal(f.store.previousProposal(b.run,opts.scope??scope),undefined);
  f.stop(b);const c=f.start(3);assert.equal(f.store.previousProposal(c.run,scope),undefined);
 }
});
test("tampered journal is not restorable; encryption data is not emitted by viewer or stored in plaintext",t=>{
 const f=fixture(t),a=f.start(1);f.store.startProposalJournal(a.run,scope,undefined,a.now);
 f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","synthetic private source")}));
 f.stop(a);
 const db=new DatabaseSync(f.path);
 try{const row=db.prepare("SELECT envelope FROM proposal_journal_events").get();const bytes=Buffer.from(row.envelope);
  assert.equal(bytes.includes(Buffer.from("synthetic private source")),false);bytes[15]^=1;
  db.prepare("UPDATE proposal_journal_events SET envelope=?").run(bytes);
 }finally{db.close();}
 const b=f.start(2);assert.equal(f.store.previousProposal(b.run,scope),undefined);
});
test("resume off is a cold run but continues to preserve authenticated proposals",t=>{
 const f=fixture(t,{resumeProposals:false}),a=f.start(1);
 assert.equal(f.store.startProposalJournal(a.run,scope,undefined,a.now),true);
 f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","2")}));f.stop(a);
 const b=f.start(2);assert.equal(f.store.previousProposal(b.run,scope),undefined);
});

test("candidate can be revalidated under a fresh claim after the original claim expired",t=>{
 const f=fixture(t),a=f.start(1);f.stop(a);
 const replacements={"a.py":"x=2\n"},p=f.prepared({repo,claim:a.claim,run:a.run,...scope,replacements,title:"Modify app",session:"Sesh"});
 const checkpoint=f.store.saveCandidateCheckpoint(a.run,p,replacements);
 assert.match(checkpoint,/^[0-9a-f]{64}$/);
 const future=Date.parse(a.claim.expires_at)+1000,b=f.reserve(2,{now:future});
 const restored=f.store.restoreCandidate(b.run,scope,future);
 assert.equal(restored.id,checkpoint);assert.deepEqual({...restored.replacements},replacements);
 assert.equal(f.store.get(b.run).state,"stopped");
 assert.equal(f.store.getValidationReceipt(b.run),undefined);
 assert.equal(f.store.getDelivery(b.run),undefined);
});
test("candidate known to fail a candidate check requires a repair run, not automatic identical retry",t=>{
 const f=fixture(t),a=f.start(1);f.store.startProposalJournal(a.run,scope,undefined,a.now);
 f.store.proposalOperation(a.token,op(a.run,"proposal.save",repo,{seq:1,proposal:edit("1","2")}));f.stop(a);
 const replacements={"a.py":"x=2\n"},p=f.prepared({repo,claim:a.claim,run:a.run,...scope,replacements,title:"Modify app",session:"Sesh"});
 f.store.saveCandidateCheckpoint(a.run,p,replacements);
 const r=passingReceipt(p);r.checks.find(c=>c.on==="candidate").outcome="failed";
 f.store.saveValidationReceipt(a.run,p,r);
 const b=f.reserve(2);assert.equal(f.store.restoreCandidate(b.run,scope,b.now),undefined);
 assert.equal(f.store.get(b.run).state,"reserved");
 f.store.mark("starting",b.run,"reserved",b.now);f.store.mark("running",b.run,"starting",b.now);
 assert.equal(f.store.previousProposal(b.run,scope,b.now).parent,a.run);
});

test("the repair-loop broker operations need this run's live grant, take only their own fields and never reach a provider",async t=>{
 const f=fixture(t),a=f.start(1),b=f.start(2);
 const server=createLoopbackBroker({store:f.store,readFile:()=>assert.fail("provider read"),infer:()=>assert.fail("inference")});
 await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));t.after(()=>server.close());
 const post=(payload,token=a.token)=>fetch("http://127.0.0.1:"+server.address().port+"/v1/operation",{method:"POST",
  headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(payload)});
 // nothing registered: refused, not an error
 const none=await post({kind:"checks.start",runId:a.run,state:{edits:[]}});
 assert.equal(none.status,200);assert.equal((await none.json()).reason,"unavailable");
 f.store.repairChecks.register(a.run,{deadline:Date.now()+3600000,check:async(state,round)=>({passed:true,text:"ok "+JSON.stringify(state)+" "+round})});
 const started=await (await post({kind:"checks.start",runId:a.run,state:{edits:[{path:"a.py"}],newFiles:{}}})).json();
 assert.equal(started.status,"started");assert.equal(started.round,1);assert.equal(started.roundsLeft,2);
 let done;for(let i=0;i<50;i++){done=await (await post({kind:"checks.poll",runId:a.run,id:started.id})).json();if(done.status!=="running")break;await new Promise(r=>setTimeout(r,5));}
 assert.equal(done.status,"done");assert.equal(done.report.passed,true);assert.match(done.report.text,/^ok .*"a.py".* 1$/);
 assert.equal(f.store.traceEvents(a.run,0,50).filter(e=>e.kind==="checks.started").length,1);
 // refusals
 for(const bad of [{kind:"checks.start",runId:a.run},{kind:"checks.start",runId:a.run,state:[]},{kind:"checks.start",runId:a.run,state:{},extra:1},
   {kind:"checks.poll",runId:a.run},{kind:"checks.poll",runId:a.run,id:"zz"},{kind:"checks.poll",runId:a.run,id:started.id,extra:1}])
  assert.equal((await post(bad)).status,400,JSON.stringify(bad));
 assert.equal((await post({kind:"checks.start",runId:b.run,state:{}})).status,403,"another run's id with this token");
 assert.equal((await post({kind:"checks.start",runId:a.run,state:{}},"c".repeat(64))).status,403,"an unknown token");
 assert.equal((await post({kind:"checks.poll",runId:"sesh-bad",id:started.id})).status,403);
 f.stop(a);
 assert.equal((await post({kind:"checks.start",runId:a.run,state:{}})).status,403,"a revoked grant");
});
