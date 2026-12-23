import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {DatabaseSync} from "node:sqlite";
import {treeId,blobId,commitId} from "./git-objects.mjs";
import {executeApproved} from "./controller.mjs";
import {passingReceipt,prepareFake,fakeWrite} from "./test-support/validation.mjs";
import {validationRounds} from "./validation-evidence.mjs";
import {policy} from "./policy.mjs";
function setup(t,options){
 const dir=mkdtempSync(join(tmpdir(),"controller-")),path=join(dir,"runs.sqlite"),store=openRunStore(path,options);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 const events=[],repo={name:"montymi/sesh",commit:"c".repeat(40)},claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(Date.now()+120000).toISOString()};
 const args={store,repo,claim,task:"Change a.py",files:["a.py"],broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
 create:async()=>({stop:async()=>events.push("stop")}),
 launch:async(vm,{config,token})=>{events.push("launch");const read={runId:config.run,kind:"repo.read",repo:repo.name,commit:repo.commit,requestId:"1".repeat(32),path:"other.py"};assert.throws(()=>store.authorizeBroker(token,read));assert.equal(store.authorizeBroker(token,{...read,path:"a.py"}).path,"a.py");return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"answer=2\n"}};},
 preparePR:async a=>prepareFake(store,a),verifyPR:async()=>true,
 validate:async({plan})=>{events.push("validate");return passingReceipt(plan)},
 writePR:async a=>{events.push("pr");return fakeWrite(a,"https://github.com/montymi/sesh/pull/1")},
 submit:async()=>{events.push("submit");return true}};
 return {args,events,path};
}
test("approved scope enforced and ordered stop, validation, PR, submit",async t=>{const {args,events}=setup(t);const result=await executeApproved(args);assert.equal(result.pr,"https://github.com/montymi/sesh/pull/1");assert.deepEqual(events,["launch","stop","validate","pr","submit"]);assert.equal(args.store.get(result.run).state,"stopped");assert.equal(args.store.getDelivery(result.run).state,"submitted");});
test("verified admission attribution is stored before the worker starts and never sent as worker authority",async t=>{
 const {args}=setup(t),launch=args.launch;
 args.architecture={subject:"initiating-user",status:"unavailable",reason:"repo_not_indexed",sourceVerified:true};
 args.launch=async(vm,a)=>{
  assert.deepEqual({...args.store.runOwner(a.config.run)},{issuer:policy().connect.issuer,subject:"initiating-user"});
  assert.equal("subject" in a.config,false);assert.equal("issuer" in a.config,false);
  return launch(vm,a);
 };
 await executeApproved(args);
});
test("an admission without a usable subject fails before any worker operation",async t=>{
 const {args,events}=setup(t);
 args.architecture={status:"unavailable",reason:"repo_not_indexed",sourceVerified:true};
 await assert.rejects(executeApproved(args),/invalid reservation/);
 assert.deepEqual(events,[]);assert.equal(args.store.listRuns().length,0);
});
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
 args.validate=async({replacements,plan})=>{assert.equal(Object.keys(replacements).join(),"migration.py");return passingReceipt(plan);};
 assert.equal((await executeApproved(args)).pr,"https://github.com/montymi/sesh/pull/1");
});

test("ambiguous PR operation persists intent and never submits",async t=>{
 const {args,events}=setup(t);const {planRun}=await import("./lifecycle.mjs");const run=planRun(args.claim,args.repo).name;
 args.writePR=async()=>{assert.equal(args.store.getDelivery(run).state,"writing");throw Error("ambiguous network outcome")};
 await assert.rejects(executeApproved(args));assert.equal(args.store.getDelivery(run).state,"writing");assert.deepEqual(events,["launch","stop","validate"]);
 await assert.rejects(executeApproved(args));assert.deepEqual(events,["launch","stop","validate"]);
});

// The worker proposes edits; the controller applies them to the pinned commit's real files.
function proposeEdits(args,{edits,newFiles,extra={}}){
 const launch=args.launch;
 args.launch=async(...a)=>{const {replacements,...result}=await launch(...a);return {...result,edits,...(newFiles?{newFiles}:{}),...extra};};
}
test("edits to a large file are applied by the controller and reach validation and the PR as complete text",async t=>{
 const {args,events}=setup(t);
 const big="line\n".repeat(20000)+"target = 1\n"+"line\n".repeat(20000);   // 200 KB: far past the old 64 KiB result limit
 const read=[];args.readSource=async p=>{read.push(p);return big;};
 proposeEdits(args,{edits:[{path:"a.py",old:"target = 1",new:"target = 2"}]});
 let validated,written;
 args.validate=async({replacements,plan})=>{validated=replacements;events.push("validate");return passingReceipt(plan);};
 args.writePR=async a=>{written=a.replacements;events.push("pr");return fakeWrite(a,"https://github.com/montymi/sesh/pull/1");};
 assert.equal((await executeApproved(args)).pr,"https://github.com/montymi/sesh/pull/1");
 assert.deepEqual(read,["a.py"]);
 assert.equal(validated["a.py"],big.replace("target = 1","target = 2"));
 assert.equal(written["a.py"],validated["a.py"]);
 assert.deepEqual(events.filter(e=>e!=="submit"),["launch","stop","validate","pr"]);
});
test("edits and approved new files together; a new file outside the approval is refused",async t=>{
 const {args}=setup(t);args.newFiles=["migration.py"];args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);
 proposeEdits(args,{edits:[{path:"a.py",old:"x=1",new:"x=2"}],newFiles:{"migration.py":"y=1\n"}});
 let got;args.validate=async({replacements,plan})=>{got=replacements;return passingReceipt(plan);};
 await executeApproved(args);
 assert.deepEqual(got,{"a.py":"x=2\n","migration.py":"y=1\n"});
 const second=setup(t);second.args.newFiles=["migration.py"];second.args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);
 proposeEdits(second.args,{edits:[{path:"a.py",old:"x=1",new:"x=2"}],newFiles:{"other.py":"y=1\n"}});
 await assert.rejects(executeApproved(second.args),/invalid worker proposal/);
});
for(const [name,make] of Object.entries({
 "an edit to a file outside the approved scope":a=>({edits:[{path:"other.py",old:"x",new:"y"}]}),
 "an edit whose text is not in the file":a=>({edits:[{path:"a.py",old:"absent",new:"y"}]}),
 "an edit whose text is ambiguous":a=>({edits:[{path:"a.py",old:"x",new:"y"}],files:null}),
 "edits that change nothing":a=>({edits:[]}),
 "edits together with whole-file replacements":a=>({edits:[{path:"a.py",old:"x=1",new:"x=2"}],extra:{replacements:{"a.py":"x=2\n"}}}),
 "edits that are not a list":a=>({edits:{path:"a.py"}}),
})){
 test("refused before validation or any write: "+name,async t=>{
  const {args,events}=setup(t);const reads=[];
  args.readSource=async p=>{reads.push(p);return "x=1\nx=2\n";};
  proposeEdits(args,make(args));
  await assert.rejects(executeApproved(args),/invalid worker proposal/);
  assert.ok(!events.includes("validate")&&!events.includes("pr")&&!events.includes("submit"));
  assert.ok(reads.every(p=>p==="a.py"));   // never a read outside the approved files
 });
}
test("edits cannot be applied without the controller's own reader",async t=>{
 const {args,events}=setup(t);
 proposeEdits(args,{edits:[{path:"a.py",old:"x=1",new:"x=2"}]});
 await assert.rejects(executeApproved(args),/invalid worker proposal/);
 assert.ok(!events.includes("validate")&&!events.includes("pr"));
});
test("the worker is told the operator's output limit, the same number the broker grants",async t=>{
 const {args}=setup(t);let seen;
 const launch=args.launch;args.launch=async(vm,a)=>{seen=a.config.maxOutputTokens;return launch(vm,a);};
 args.limits={...args.limits,maxOutputTokens:32768};
 await executeApproved(args);
 assert.equal(seen,32768);
});

test("discovery grant meters listing and context reads but never authorizes context edits",async t=>{
 const {args,events}=setup(t);
 args.readMode="repository";
 args.launch=async(vm,{config,token})=>{
  events.push("launch");assert.equal(config.readMode,"repository");
  const op={runId:config.run,kind:"repo.read",repo:repoName(config),commit:config.commit,requestId:"1".repeat(32),path:"ctx.py"};
  for(const bad of [{...op,repo:"montymi/other"},{...op,commit:"e".repeat(40)},{...op,path:".env"},{...op,kind:"repo.write"},{...op,path:"../x"},{...op,kind:"repo.list",path:".ssh"}])
   assert.throws(()=>args.store.authorizeBroker(token,bad));
  const read=args.store.authorizeBroker(token,op);
  assert.equal(read.readMode,"repository");
  const list=args.store.authorizeBroker(token,{...op,kind:"repo.list",path:".",requestId:"2".repeat(32)});
  assert.equal(list.kind,"repo.list");
  // the read budget is the larger of the operator's 2 and the floor for a one-path scope (30), and is still metered
  let n=0;
  for(;n<100;n++){
   try{args.store.authorizeBroker(token,{...op,requestId:String(1000+n).padStart(32,"0")});}
   catch(e){assert.match(String(e),/budget/);break;}
  }
  assert.equal(n,28);
  return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"ctx.py":"unauthorized"}};
 };
 await assert.rejects(executeApproved(args),/invalid worker proposal/);
 assert.deepEqual(events,["launch","stop"]);
});
const repoName=config=>config.repo;
test("legacy grant cannot opt itself into repository discovery",async t=>{
 const {args}=setup(t);
 args.launch=async(vm,{config,token})=>{
  const op={runId:config.run,kind:"repo.read",repo:config.repo,commit:config.commit,requestId:"1".repeat(32),path:"ctx.py",readMode:"repository"};
  assert.throws(()=>args.store.authorizeBroker(token,op),/scope denied/);
  assert.throws(()=>args.store.authorizeBroker(token,{...op,kind:"repo.list",path:"."}));
  const read=args.store.authorizeBroker(token,{...op,path:"a.py"});
  assert.equal(read.readMode,undefined);
  return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"allowed"}};
 };
 await executeApproved(args);
});

test("candidate checkpoint can survive a validator failure without permitting delivery",async t=>{
 const {args,events,path}=setup(t,{candidateCheckpointKey:"a1".repeat(32)});
 args.preparePR=async a=>{
  const p=prepareFake(args.store,a),blobs=Object.values(a.replacements).map(content=>({content,sha:blobId(content)}));
  const tree=Object.entries(a.replacements).map(([path,content])=>({path,mode:"100644",type:"blob",sha:blobId(content)}));
  const root=treeId(tree),commit={...p.commit,tree:root};
  return {...p,tree:root,head:commitId(commit),commit,payload:{blobs,trees:[{sha:root,tree}]}};
 };
 args.validate=async()=>{events.push("validate");throw Error("validation unavailable");};
 await assert.rejects(executeApproved(args),/validation unavailable/);
 assert.deepEqual(events,["launch","stop","validate"]);
 const db=new DatabaseSync(path);
 try{
  const cp=db.prepare("SELECT run_name,id FROM candidate_checkpoints").get();
  assert.match(cp.id,/^[0-9a-f]{64}$/);
  assert.equal(args.store.getDelivery(cp.run_name),undefined);
  assert.equal(args.store.getValidationReceipt(cp.run_name),undefined);
  assert.equal(db.prepare("SELECT count(*) n FROM run_events WHERE kind='checkpoint.saved'").get().n,1);
 }finally{db.close();}
});

// A candidate whose commit follows its content, as the real writer's does.
const byContent=args=>async a=>{
 const p=prepareFake(args.store,a),tree=createHash("sha1").update(JSON.stringify(a.replacements)).digest("hex"),commit={...p.commit,tree};
 return {...p,tree,commit,head:commitId(commit)};
};
const failedReceipt=plan=>{const r=passingReceipt(plan),k=r.checks.length/2;r.checks[k+1].outcome="failed";return r;};
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function ask(store,run,edits){
 const s=store.repairChecks.start(run,{edits,newFiles:{}});
 if(s.status!=="started")return s;
 for(;;){const p=store.repairChecks.poll(run,s.id);if(p.status!=="running")return p;await wait(2);}
}
test("a failed check sends the agent back to fix its work in the same run, and the passing round is the delivery's validation",async t=>{
 const {args,events}=setup(t);
 args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};
 args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);
 const seen=[];let calls=0;
 args.validate=async({plan,onFailure})=>{
  calls++;events.push("validate");
  if(calls===1){onFailure({on:"candidate",name:"backend-tests",outcome:"failed",output:"AssertionError: 3 != 4"});return failedReceipt(plan);}
  return passingReceipt(plan);
 };
 args.launch=async(vm,{config})=>{
  assert.equal(config.repairRounds,3);
  assert.equal(args.store.repairChecks.active(config.run),true);
  const first=await ask(args.store,config.run,[{path:"a.py",old:"x=1",new:"x=3"}]);
  seen.push(first);
  const second=await ask(args.store,config.run,[{path:"a.py",old:"x=1",new:"x=2"}]);
  seen.push(second);
  return {run:config.run,repo:config.repo,commit:config.commit,edits:[{path:"a.py",old:"x=1",new:"x=2"}],newFiles:{}};
 };
 const result=await executeApproved(args);
 assert.equal(result.pr,"https://github.com/montymi/sesh/pull/1");
 assert.equal(seen[0].report.passed,false);
 assert.ok(seen[0].report.text.includes("backend-tests")&&seen[0].report.text.includes("AssertionError: 3 != 4")&&seen[0].report.text.includes("2 more rounds"));
 assert.equal(seen[1].report.passed,true);
 assert.equal(calls,2,"delivery reused the passing round instead of validating again");
 assert.equal(args.store.repairChecks.active(result.run),false,"the registration ends with the worker");
 // each round's receipt is recorded for the viewer's evidence section, content-free, held to the same rules
 const stored=args.store.validationRounds(result.run);
 assert.deepEqual(stored.map(r=>r.round),[1,2]);
 assert.ok(!JSON.stringify(stored).includes("AssertionError"),"no output in a receipt");
 const shown=validationRounds(args.store,args.store.get(result.run));
 assert.deepEqual(shown.map(r=>[r.round,r.status]),[[1,"failed"],[2,"passed"]]);
 assert.equal(shown[0].checks.find(c=>c.outcome==="failed").name,"backend-tests");
 assert.equal(args.store.getValidationReceipt(result.run).receipt.checks.every(c=>c.outcome==="passed"),true,"delivery still has its own final receipt");
});
test("after one round proves the base, later rounds check only the candidate and delivery still validates both sides itself",async t=>{
 const {args}=setup(t);
 args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};
 args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);
 const asked=[];
 args.validate=async({plan,skipBase,onFailure})=>{
  asked.push(skipBase===true);
  const r=asked.length===1?failedReceipt(plan):passingReceipt(plan);
  if(asked.length===1)onFailure({on:"candidate",name:"backend-tests",outcome:"failed",output:"x"});
  if(skipBase)for(const c of r.checks.filter(c=>c.on==="base"))Object.assign(c,{outcome:"not_run",durationMs:0,commit:null,tree:null});
  return r;
 };
 args.launch=async(vm,{config})=>{
  const first=await ask(args.store,config.run,[{path:"a.py",old:"x=1",new:"x=3"}]);
  const second=await ask(args.store,config.run,[{path:"a.py",old:"x=1",new:"x=2"}]);
  assert.equal(first.report.passed,false);assert.equal(second.report.passed,true);
  return {run:config.run,repo:config.repo,commit:config.commit,edits:[{path:"a.py",old:"x=1",new:"x=2"}],newFiles:{}};
 };
 const result=await executeApproved(args);
 assert.deepEqual(asked,[false,true,false],"round 1 proves the base, round 2 skips it, delivery runs everything");
 assert.equal(args.store.getValidationReceipt(result.run).receipt.checks.every(c=>c.outcome==="passed"),true);
});
test("if the agent changes its edits after the last passing round, delivery validates the final candidate itself",async t=>{
 const {args}=setup(t);args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);let calls=0;
 args.validate=async({plan})=>{calls++;return passingReceipt(plan);};
 args.launch=async(vm,{config})=>{
  await ask(args.store,config.run,[{path:"a.py",old:"x=1",new:"x=2"}]);
  return {run:config.run,repo:config.repo,commit:config.commit,edits:[{path:"a.py",old:"x=1",new:"x=5"}],newFiles:{}};
 };
 await executeApproved(args);
 assert.equal(calls,2);
});
test("a proposal outside the approved files, or an unusable one, is reported to the agent without running any check",async t=>{
 const {args}=setup(t);args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);let calls=0;
 args.validate=async({plan})=>{calls++;return passingReceipt(plan);};
 args.launch=async(vm,{config})=>{
  const out=await ask(args.store,config.run,[{path:"other.py",old:"x=1",new:"x=2"}]);
  assert.equal(out.report.passed,false);assert.match(out.report.text,/could not be applied/);
  const bad=args.store.repairChecks.start(config.run,{edits:"nope"});
  for(;;){const p=args.store.repairChecks.poll(config.run,bad.id);if(p.status!=="running"){assert.match(p.report.text,/could not be applied/);break;}await wait(2);}
  return {run:config.run,repo:config.repo,commit:config.commit,edits:[{path:"a.py",old:"x=1",new:"x=2"}],newFiles:{}};
 };
 const result=await executeApproved(args);
 assert.equal(calls,1,"only the final candidate was ever checked");
 const rounds=args.store.traceEvents(result.run).filter(e=>e.kind==="checks.finished").map(e=>e.data);
 assert.deepEqual(rounds,[1,2].map(round=>({round,phase:"validation",passed:false,incomplete:true,reason:"proposal"})));
});
test("without the pinned source the run is exactly as before: no registration, no repairRounds",async t=>{
 const {args}=setup(t);
 args.launch=async(vm,{config})=>{assert.equal("repairRounds" in config,false);assert.equal(args.store.repairChecks.active(config.run),false);return {run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"x=2\n"}};};
 await executeApproved(args);
});

test("only the verified available graph contributes tools to the per-run grant",async t=>{
 for(const available of [true,false]){
  const {args}=setup(t),launch=args.launch;
  args.architecture={subject:"owner",status:available?"available":"unavailable",queries:["query","neighbors","repos","context"],context:"signed"};
  args.launch=async(vm,a)=>{
   assert.deepEqual(a.config.contextVerbs,available?["query","neighbors"]:undefined);
   const request={runId:a.config.run,kind:"context.read",requestId:"9".repeat(32),verb:"query",name:"Ticket"};
   if(available)assert.equal(args.store.authorizeBroker(a.token,request).repo,args.repo.name);
   else assert.throws(()=>args.store.authorizeBroker(a.token,request));
   assert.throws(()=>args.store.authorizeBroker(a.token,{...request,requestId:"8".repeat(32),verb:"decisions"}));
   return launch(vm,a);
  };
  await executeApproved(args);
 }
});

test("an incomplete or mismatched round cannot tell the worker it passed or replace delivery validation",async t=>{
 for(const fault of ["not_run","other_head","cleanup"]){
  const {args}=setup(t);
  args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};
  args.readSource=async()=>"x=1\n";
  args.preparePR=byContent(args);
  let calls=0;
  args.validate=async({plan})=>{
   const receipt=passingReceipt(plan);
   if(++calls===1){
    if(fault==="not_run")Object.assign(receipt.checks.at(-1),{outcome:"not_run",commit:null,tree:null,durationMs:0});
    if(fault==="other_head")receipt.head="f".repeat(40);
    if(fault==="cleanup")receipt.cleanup="unconfirmed";
   }
   return receipt;
  };
  args.launch=async(vm,{config})=>{
   const edits=[{path:"a.py",old:"x=1",new:"x=2"}];
   const {report}=await ask(args.store,config.run,edits);
   assert.equal(report.passed,false,fault);
   assert.doesNotMatch(report.text,/Checks passed/);
   const results=args.store.traceEvents(config.run).filter(e=>e.kind==="checks.finished");
   assert.equal(results.length,1);
   assert.equal(results[0].data.passed,false);
   return {run:config.run,repo:config.repo,commit:config.commit,edits,newFiles:{}};
  };
  await executeApproved(args);
  assert.equal(calls,2,"delivery requested fresh evidence");
 }
});

test("a later failure on the same candidate supersedes a cached passing round",async t=>{
 const {args,events}=setup(t);
 args.claim={...args.claim,expires_at:new Date(Date.now()+3600000).toISOString()};
 args.readSource=async()=>"x=1\n";
 args.preparePR=byContent(args);
 let calls=0;
 args.validate=async({plan})=>++calls===1?passingReceipt(plan):failedReceipt(plan);
 args.launch=async(vm,{config})=>{
  const edits=[{path:"a.py",old:"x=1",new:"x=2"}];
  assert.equal((await ask(args.store,config.run,edits)).report.passed,true);
  assert.equal((await ask(args.store,config.run,edits)).report.passed,false);
  return {run:config.run,repo:config.repo,commit:config.commit,edits,newFiles:{}};
 };
 await assert.rejects(executeApproved(args),{code:"validation_check_failed"});
 assert.equal(calls,3);
 assert.ok(!events.includes("pr")&&!events.includes("submit"));
});

test("interrupted delivery reports only a known validation stage and never allows a PR",async t=>{
 for(const [detail,reason] of [["verify_tree","verify_tree"],["token_private","validation"]]){
  const {args,events}=setup(t);
  let run;
  args.validate=async({plan,onProgress})=>{
   run=plan.run;
   onProgress({stage:"checkout"});
   throw Object.assign(Error("private SDK error"),{detail});
  };
  await assert.rejects(executeApproved(args),/private SDK error/);
  const steps=args.store.traceEvents(run).filter(e=>e.kind==="checks.progress").map(e=>e.data);
  assert.deepEqual(steps.at(-1),{round:0,phase:"delivery",stage:"incomplete",total:4,reason});
  assert.doesNotMatch(JSON.stringify(steps),/private|token|SDK/);
  assert.deepEqual(events,["launch","stop"]);
 }
});

test("checks end with the worker's sandbox, not only the lease",async t=>{
 const {args}=setup(t);
 args.claim={...args.claim,expires_at:new Date(Date.now()+7200000).toISOString()}; // a lease far longer than the sandbox may live
 args.readSource=async()=>"x=1\n";args.preparePR=byContent(args);
 const register=args.store.repairChecks.register;let seen;
 args.store.repairChecks.register=(run,o)=>{seen=o.deadline;return register(run,o);};
 args.launch=async(vm,{config})=>({run:config.run,repo:config.repo,commit:config.commit,replacements:{"a.py":"x=2\n"}});
 const before=Date.now();await executeApproved(args);
 const lease=Date.parse(args.claim.expires_at);
 assert.ok(seen<lease-60000,"well before the lease ends");
 assert.ok(seen>=before&&seen<=Date.now()+2400000+5000,"at the sandbox's own end");
});
test("a predicted scope is recorded beside the run and each changed file is marked, without changing the run",async t=>{
 const {args,events}=setup(t),sha="c".repeat(40);
 const asked=[];
 args.predictScope=async a=>{asked.push(a);return {status:"available",asOf:sha,files:[{path:"b.py",ring:"named",confidence:0.3},{path:"c.py",ring:"near",confidence:0.1}]};};
 const result=await executeApproved(args);
 assert.deepEqual(asked,[{task:"Change a.py",repo:args.repo}]);
 assert.deepEqual(events,["launch","stop","validate","pr","submit"]);
 const of=kind=>args.store.traceEvents(result.run).find(e=>e.kind===kind).data;
 assert.deepEqual(of("scope.predicted"),{status:"available",asOf:sha,files:[{path:"b.py",ring:"named",confidence:0.3},{path:"c.py",ring:"near",confidence:0.1}],
  admitted:{count:1,predicted:0,unpredicted:["a.py"]},unadmitted:["b.py"]});
 // The only changed file is outside the prediction, and the run was delivered all the same.
 assert.deepEqual(of("scope.compared"),{asOf:sha,changed:[{path:"a.py",ring:"outside"}],inside:0,outside:1,share:1});
 assert.equal(args.store.getDelivery(result.run).state,"submitted");
});
for(const [name,predictScope,recorded] of [["throws",async()=>{throw Error("ariadne down");},[]],["is unavailable",async()=>({status:"unavailable"}),[{status:"unavailable"}]],
  ["is not granted",async()=>({status:"not_granted"}),[]],["is malformed",async()=>"nonsense",[{status:"unavailable"}]],["is absent",undefined,[]]])
 test("a prediction that "+name+" leaves the run exactly as it was",async t=>{
  const {args,events}=setup(t);
  if(predictScope)args.predictScope=predictScope;
  const result=await executeApproved(args);
  assert.deepEqual(events,["launch","stop","validate","pr","submit"]);
  const trace=args.store.traceEvents(result.run);
  assert.equal(trace.some(e=>e.kind==="scope.compared"),false);
  assert.deepEqual(trace.filter(e=>e.kind==="scope.predicted").map(e=>e.data),recorded);
 });
