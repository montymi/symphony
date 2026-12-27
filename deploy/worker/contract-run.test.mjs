import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as wait} from "node:timers/promises";
import {openRunStore} from "./run-store.mjs";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,TEST_POLICY} from "./test-policy.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {fitReport} from "./controller.mjs";
import {githubWriter} from "./github-writer.mjs";
import {digest} from "./contract.mjs";
import {gitMock,commit,blob} from "./test-support/github.mjs";
import {blobId,treeId} from "./git-objects.mjs";
import {passingReceipt} from "./test-support/validation.mjs";
import {qualityEvidence} from "./quality-review.mjs";
import {validationEvidence} from "./validation-evidence.mjs";

const ticket=(id,title,description)=>({id,session:"Sesh",title,description,status:"ready",ready_revision:1,
 text_hash:"sha256:"+digest(JSON.stringify([title,description]))});
const repo={name:"montymi/sesh",commit},scope={files:["a.py"],newFiles:["test_a.py"]};
const graph={repo:"sesh",commit,snapshot:"s1",focus:"a.py",results:{query:{rows:[{file:"a.py"}]},
 neighbors:{rows:[]},connections:{rows:[]},decisions:{rows:[]},repos:{rows:[{repo:"sesh",as_of:commit}]}}};
// A test that carries its row's words, as every mapped test has to.
const carrying=(check,then="show a choice",id="B1",given="two edits",when="one changes")=>
 `def test_SPEC_${id}():\n    # Given ${given}\n    # When ${when}\n    act()\n    # Then ${then}\n    ${check}\n`;
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),"spec-run-"));
 const path=join(dir,"runs.sqlite"),options={candidateCheckpointKey:"1a".repeat(32)};
 let store=openRunStore(path,options);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const git=gitMock(),claims=[];
 const writer=githubWriter({repo:repo.name,...scope,token:"write",readToken:"read",fetcher:async(url,opts)=>{
  if(url.endsWith("/git-receive-pack")){
   const [old,head]=opts.body.subarray(4).toString().split(" ");
   const pr=git.prs[0];assert.equal(pr.head.sha,old);
   git.refs.set(pr.head.ref,head);pr.head.sha=head;
   return new Response("ok");
  }
  if(opts.method==="PATCH"&&url.endsWith("/pulls/7")){
   Object.assign(git.prs[0],JSON.parse(opts.body));return Response.json(git.prs[0]);
  }
  return git.fetcher(url,opts);
 }});
 const parent=ticket(30,"Edit","Original requirements");
 const args={store,repo,...scope,broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
  readTicket:async()=>parent,readParent:async()=>({...parent,status:"review"}),
  admit:async(b,r,s)=>({...b,repo:r.name,commit:r.commit,fileScopeHash:s.fileScopeHash,subject:"owner",
   userAuthorized:true,serviceAuthorized:true,ariadne:{status:"available",serviceAuthorized:true,userRepoVisible:true,
    snapshot:"s1",asOf:commit,queries:Object.keys(graph.results),context:JSON.stringify(graph)}}),
  preflight:async()=>({passed:true,cleanup:"stopped",stage:"cleanup",category:null}),
  claimTicket:async b=>{claims.push(b.ticketId);return {id:b.ticketId,service:"symphony",ready_revision:b.revision,text_hash:b.textHash,
   nonce:b.nonce,claim_id:claims.length,expires_at:new Date(Date.now()+2200000).toISOString()};},
  create:async()=>({stop:async()=>{}}),readSource:async()=>"x=1\n",
  launch:async(vm,{config,token})=>{
   const {run,repo,commit}=config;
   const op=(kind,extra)=>store.proposalOperation(token,{kind,runId:run,repo,commit,...extra});
   const seed=op("proposal.resume");
   let marker;
   const save=(seq,proposal)=>{marker=op("proposal.save",{seq,proposal});};
   if(!seed.parent)save(1,{kind:"edit",path:"a.py",old:"x=1",new:"x=2"});
   else{
    assert.match(config.task,/Original requirements/);
    assert.equal(seed.state.edits[0].new,"x=2");
    assert.throws(()=>save(1,{kind:"edit",path:"a.py",old:"x=2",new:"x=3"}),/contract phase/);
    const content=carrying("assert x==3");
    save(1,{kind:"new_file",path:"test_a.py",content});
    const {id}=store.repairChecks.start(run,{edits:seed.state.edits,newFiles:{"test_a.py":content}});
    let result;
    do{await wait(2);result=store.repairChecks.poll(run,id);}while(result.status==="running");
    assert.match(result.report.text,/RED recorded/);
    save(2,{kind:"edit",path:"a.py",old:"x=2",new:"x=3"});
   }
   return {run,repo,commit,journal:marker};
  },
  validate:async({plan,replacements,onFailure})=>{
   const r=passingReceipt(plan);
   if(plan.target&&replacements["a.py"]==="x=2\n"){
    const step=r.checks.at(-1);step.outcome="failed";onFailure({...step,output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"});
   }
   return r;
  },
  preparePR:writer.prepare,verifyParent:writer.verifyParent,writePR:writer,
  verifyPR:async(p,pr)=>await writer.recover(p,{attempt:()=>false})===pr,submit:async()=>true};
 const original=await dispatchOnce({requireContract:false,...args});
 args.requireContract=true;
 const head=git.prs[0].head.sha;
 const child=ticket(31,"Refine",["Symphony-Spec/1 "+commit+" "+original.run+" 7 "+head,"PRD Safe edits","Design Display a choice","Technical Preserve both values",
  "B1 | a.py | test_a.py | Given two edits When one changes Then show a choice"].join("\n"));
 args.readTicket=async()=>child;
 function reopen({resumeProposals=true,modify}={}){
  if(modify){
   const db=new DatabaseSync(path);
   try{modify(db);}finally{db.close();}
  }
  store.close();
  args.store=store=openRunStore(path,{...options,resumeProposals});
 }
 return {args,original,git,head,claims,reopen};
}
test("approved child replays the exact tree, records red and green, keeps the parent receipt and submits the same PR",async t=>{
 const {args,original,git,head,claims}=await fixture(t);
 const child=await dispatchOnce({requireContract:false,...args});
 assert.deepEqual(claims,[30,31]);
 assert.equal(original.pr,child.pr);assert.equal(git.prs.length,1);
 const store=args.store,run=store.getRun(child.run);
 assert.equal(store.getDeliveryIntent(original.run).head,head);
 assert.equal(store.getDeliveryIntent(child.run).commit.parents[0],head);
 assert.equal(store.getDelivery(child.run).state,"submitted");
 const v=validationEvidence(store,run);
 const {matrix}=qualityEvidence(store,run,v);
 assert.equal(matrix.contract.parent,original.run);
 assert.equal(matrix.contract.green,v.id);
 assert.equal(matrix.contract.cases[0].failed,true);
 assert.equal(JSON.stringify(matrix).includes("Original requirements"),false);
});
test("changed owner, graph, PR, ticket, scope or seed tree stops before another claim",async t=>{
 const {args,claims,git}=await fixture(t);
 const admit=args.admit;
 for(const change of [{admit:async(...a)=>({...await admit(...a),subject:"other"})},
  {admit:async(...a)=>({...await admit(...a),ariadne:{status:"unavailable",sourceVerified:true,reason:"repo_not_indexed"}})},
  {readParent:async()=>({...await args.readParent(),status:"done"})},{files:["a.py","b.py"]},{readSource:async()=>"x=1 # different\n"}])
  await assert.rejects(dispatchOnce({requireContract:false,...args,...change}));
 git.prs[0].head.sha=commit;
 await assert.rejects(dispatchOnce({requireContract:false,...args}));
 assert.deepEqual(claims,[30]);
});

test("the trace separates expected red from final validation and omits unapproved IDs and raw data",async t=>{
 const {args}=await fixture(t);
 const validate=args.validate;
 args.validate=async opts=>{
  opts.onProgress?.({stage:"check",total:4,index:4,check:"backend-tests",on:"candidate",outcome:"running",durationMs:312,
   stats:{tests:11,secret:"private"},specs:["B1","B77","private"],output:"secret output",round:99,phase:"forged"});
  return validate(opts);
 };
 const child=await dispatchOnce({requireContract:false,...args});
 const trace=args.store.traceEvents(child.run,0,100).filter(e=>e.kind.startsWith("checks."));
 const progress=trace.filter(e=>e.kind==="checks.progress"&&e.data.stage==="check").map(e=>e.data);
 assert.deepEqual(progress.map(e=>[e.round,e.phase,e.stats,e.specs]),[[1,"red",{tests:11},["B1"]],[0,"delivery",{tests:11},["B1"]]]);
 const red=trace.find(e=>e.kind==="checks.finished").data;
 assert.deepEqual([red.passed,red.red,red.matched,red.missing],[false,"recorded",["B1"],[]]);
 assert.equal(trace.at(-1).data.stage,"complete");
 assert.doesNotMatch(JSON.stringify(trace),/private|secret|forged|B77|AssertionError|test_SPEC/);
});

const draft={kind:"new_file",path:"test_a.py",content:"# regression in progress\n"};
const regression={...draft,content:carrying("assert x==3")};
const fix={kind:"edit",path:"a.py",old:"x=2",new:"x=3"};
async function retries(t){
 const f=await fixture(t),{args}=f;
 const child=await args.readTicket(),validate=args.validate,checks=[];
 let revision=0;
 args.validate=async input=>{
  const {plan,replacements}=input;
  checks.push({run:plan.run,source:replacements["a.py"],test:replacements["test_a.py"]});
  return validate(input);
 };
 const attempt=async (work,description=child.description)=>{
  const current={...ticket(child.id,child.title,description),ready_revision:++revision};
  return dispatchOnce({requireContract:false,...args,readTicket:async()=>current,launch:async(vm,{config,token})=>{
   const {run,repo,commit}=config,{store}=args;
   const op=(kind,extra)=>store.proposalOperation(token,{kind,runId:run,repo,commit,...extra});
   const seed=op("proposal.resume"),state=structuredClone(seed.state);
   let journal={seq:seed.seq,head:seed.head};
   const save=proposal=>{
    journal=op("proposal.save",{seq:journal.seq+1,proposal});
    const {kind,...edit}=proposal;
    if(kind==="edit")state.edits.push(edit);
    else state.newFiles[edit.path]=edit.content;
   };
   const check=async()=>{
    const request=store.repairChecks.start(run,structuredClone(state));
    assert.equal(request.status,"started");
    let result;
    do{await wait(2);result=store.repairChecks.poll(run,request.id);}while(result.status==="running");
    assert.equal(result.status,"done");
    return result.report;
   };
   await work({run,seed,save,check,config});
   return {run,repo,commit,journal};
  }});
 };
 const interrupt=async work=>{
  let prior;
  await assert.rejects(attempt(async worker=>{
   prior=worker.run;
   await work(worker);
   throw Error("worker interrupted");
  }),/worker interrupted/);
  assert.equal(args.store.getRun(prior).state,"stopped");
  assert.equal(args.store.getDelivery(prior),undefined);
  return prior;
 };
 return {...f,child,checks,attempt,interrupt};
}

test("a refinement retry keeps partial tests in RED until their assertion fails",async t=>{
 const {interrupt,reopen,attempt,original}=await retries(t);
 const prior=await interrupt(({save})=>save(draft));
 reopen();
 const delivered=await attempt(async({seed,save,check})=>{
  assert.equal(seed.parent,prior);
  assert.equal(seed.phase,"red");
  assert.equal(seed.dropped,0);
  assert.equal(seed.state.newFiles[draft.path],draft.content);
  assert.throws(()=>save(fix),/contract phase/);
  save(regression);
  assert.match((await check()).text,/RED recorded/);
  save(fix);
 });
 assert.equal(delivered.pr,original.pr);
});

async function implemented({save,check},tests=regression){
 save(tests);
 assert.match((await check()).text,/RED recorded/);
 save(fix);
}
test("saved RED still resumes after the check policy changed, so a later policy edit cannot strand saved work",async t=>{
 const {args,interrupt,reopen,attempt}=await retries(t);
 const prior=await interrupt(async worker=>{
  await implemented(worker);
 });
 const doc=JSON.parse(JSON.stringify(TEST_POLICY_DOC));
 for(const p of Object.values(doc.profiles))for(const c of p.checks)c.args=[...c.args,"--parallel"];
 configurePolicy(parsePolicy(doc));
 t.after(()=>configurePolicy(TEST_POLICY));
 reopen();
 await interrupt(({seed})=>{
  assert.equal(seed.parent,prior,"resumed from the previous attempt, not from the submitted PR");
  assert.equal(seed.phase,"green");
 });
});
test("a crashed test runner is reported as a crash, not as a test that did not fail",async t=>{
 const {args,interrupt}=await retries(t);
 args.validate=async({plan,onFailure})=>{
  const r=passingReceipt(plan),step=r.checks.at(-1);
  step.outcome="failed";
  onFailure({...step,output:"test_SPEC_B1 failed:\nIn order to see the traceback, you should install tblib."});
  return r;
 };
 await interrupt(async({save,check})=>{
  save(regression);
  const {text}=await check();
  assert.match(text,/^RED missing\. The test runner crashed \(django_unpicklable_failure\) before it could report a failing assertion/);
  assert.doesNotMatch(text,/No matching assertion/);
 });
});
test("a RED proved by a candidate-only round resumes, even after the check policy changed",async t=>{
 const {args,interrupt,reopen,attempt}=await retries(t);
 const inner=args.validate,skipped=[];
 args.validate=async input=>{
  // The first round's candidate passes, so it proves the base but records no RED.
  const first=skipped.length===0,r=await inner(first?{...input,onFailure:()=>{}}:input);
  if(first)for(const c of r.checks)c.outcome="passed";
  skipped.push(input.skipBase===true);
  if(input.skipBase===true)for(const c of r.checks.filter(c=>c.on==="base"))Object.assign(c,{outcome:"not_run",durationMs:0,commit:null,tree:null});
  return r;
 };
 // Attempt 1 runs one full round (base proven, RED still missing); attempt 2 records RED on the candidate alone.
 await interrupt(async({save,check})=>{save(regression);assert.match((await check()).text,/RED missing/);});
 reopen();
 const red=await interrupt(async({save,check})=>{save(regression);assert.match((await check()).text,/RED recorded/);});
 assert.deepEqual(skipped,[false,true],"the second round reused the proven base");
 const doc=JSON.parse(JSON.stringify(TEST_POLICY_DOC));
 for(const p of Object.values(doc.profiles))for(const c of p.checks)c.args=[...c.args,"--parallel"];
 configurePolicy(parsePolicy(doc));
 t.after(()=>configurePolicy(TEST_POLICY));
 reopen();
 await interrupt(({seed})=>{
  assert.equal(seed.parent,red,"resumed from the candidate-only RED, not from the submitted PR");
  assert.equal(seed.phase,"green");
 });
});
test("a later attempt killed with a live grant does not strand an earlier verified RED",async t=>{
 const {args,interrupt,reopen,attempt}=await retries(t);
 const first=await interrupt(async worker=>{await implemented(worker);});
 reopen();
 // The next attempt resumes the first, then dies without cleanup: its grant stays live and nothing new is saved.
 const dead=await interrupt(({seed})=>{assert.equal(seed.parent,first);});
 reopen({modify:db=>db.prepare("UPDATE broker_grants SET revoked=0 WHERE run_name=?").run(dead)});
 await interrupt(({seed})=>{
  assert.equal(seed.parent,first,"skipped the dead attempt and resumed the verified RED, not the submitted PR");
  assert.equal(seed.phase,"green");
 });
});
test("a GREEN resume has its saved edits checked before the agent starts, and the agent reads the result",async t=>{
 const {args,interrupt,reopen,checks}=await retries(t);
 await interrupt(async worker=>{await implemented(worker);});
 const before=checks.length;
 reopen();
 await interrupt(({seed,config})=>{
  assert.equal(seed.phase,"green");
  assert.ok(checks.length>before,"a round ran before the agent started");
  assert.match(config.task,/already run on your saved edits \(round 1; 2 more rounds available/);
  assert.match(config.task,/Checks (passed|FAILED)/);
  assert.equal(config.repairRounds,2,"the controller's round counts against the agent's rounds");
 });
});
test("the resume report is trimmed to the worker's byte cap, or left out when no room remains",()=>{
 const head="\n\nhead\n",report="é".repeat(5000);
 const fit=fitReport("t".repeat(10000),head,report);
 assert.ok(Buffer.byteLength(fit)<=16384&&fit.endsWith("[report trimmed]"));
 assert.equal(fitReport("t".repeat(16300),head,report),undefined);
 assert.ok(fitReport("task",head,"short report").endsWith("short report"));
 assert.equal(fitReport("task",head,""),undefined);
});
test("a resume round that never finishes does not hold the agent back",async t=>{
 const {args,interrupt,reopen,checks}=await retries(t);
 await interrupt(async worker=>{await implemented(worker);});
 reopen();
 const inner=args.validate;
 args.validate=()=>new Promise(()=>{});
 args.resumeRoundWaitMs=50;
 const started=Date.now();
 await interrupt(({seed,config})=>{
  assert.equal(seed.phase,"green");
  assert.ok(Date.now()-started<5000,"the agent started after the bound");
  assert.ok(!/already run on your saved edits/.test(config.task),"no report to give");
 });
 args.validate=inner;
});
test("a first-time refinement run, with nothing saved, starts no round of its own",async t=>{
 const {interrupt,checks}=await retries(t);
 await interrupt(({config})=>{
  assert.equal(checks.length,0);
  assert.ok(!/already run on your saved edits/.test(config.task));
 });
});
test("reopening a GREEN refinement keeps the original tests and validates the unchanged implementation afresh",async t=>{
 const {args,interrupt,reopen,attempt,original,head,git,checks}=await retries(t);
 const prior=await interrupt(async worker=>{
  await implemented(worker);
  assert.equal((await worker.check()).passed,true);
 });
 const [red,oldGreen]=args.store.validationRounds(prior);
 reopen();
 const delivered=await attempt(({seed,save})=>{
  assert.equal(seed.parent,prior);
  assert.equal(seed.phase,"green");
  assert.equal(seed.dropped,0);
  assert.equal(seed.state.newFiles[regression.path],regression.content);
  assert.deepEqual(seed.state.edits.map(e=>e.new),["x=2","x=3"]);
 });
 const {store}=args,run=store.getRun(delivered.run);
 const v=validationEvidence(store,run),{matrix}=qualityEvidence(store,run,v);
 assert.deepEqual(checks.map(c=>[c.run,c.source]),[[prior,"x=2\n"],[prior,"x=3\n"],[run.name,"x=3\n"]]);
 assert.ok(checks.every(c=>c.test===regression.content));
 assert.equal(v.status,"passed");
 assert.notEqual(v.id,oldGreen.id);
 assert.equal(matrix.contract.redRun,prior);
 assert.equal(matrix.contract.red,red.id);
 assert.equal(matrix.contract.parent,original.run);
 assert.equal(matrix.contract.green,v.id);
 assert.equal(git.prs.length,1);
 assert.equal(delivered.pr,original.pr);
 assert.deepEqual(store.getDeliveryIntent(run.name).commit.parents,[head]);
 assert.equal(store.getDeliveryIntent(run.name).target.run,original.run);
});

test("a failed fresh GREEN keeps the PR unchanged even after a passing round in the prior attempt",async t=>{
 const {args,interrupt,reopen,attempt,head,git}=await retries(t);
 await interrupt(async worker=>{
  await implemented(worker);
  assert.equal((await worker.check()).passed,true);
 });
 reopen();
 let retry;
 args.validate=async({plan})=>{
  const receipt=passingReceipt(plan);
  receipt.checks.at(-1).outcome="failed";
  return receipt;
 };
 await assert.rejects(attempt(({run,seed})=>{
  retry=run;
  assert.equal(seed.phase,"green");
 }),{code:"validation_check_failed"});
 assert.equal(args.store.getDelivery(retry),undefined);
 assert.equal(args.store.getDeliveryIntent(retry),undefined);
 assert.equal(git.prs.length,1);
 assert.equal(git.prs[0].head.sha,head);
});

for(const reason of ["changed spec","resume disabled","corrupt newest journal"]){
 test("refinement starts at the exact submitted parent when retry is ineligible: "+reason,async t=>{
  const {child,attempt,interrupt,reopen,original}=await retries(t);
  await interrupt(({save})=>save(draft));
  let description=child.description;
  if(reason==="changed spec")description=description.replace("show a choice","show a different choice");
  if(reason==="corrupt newest journal"){
   // There is still an older, well-formed journal. Never search past the damaged one.
   const latest=await interrupt(({save})=>save({...draft,content:"# newer work\n"}));
   reopen({modify:db=>{
    assert.equal(db.prepare("UPDATE proposal_journals SET head=? WHERE run_name=?").run("0".repeat(64),latest).changes,1);
   }});
  }else reopen({resumeProposals:reason!=="resume disabled"});
  const delivered=await attempt(async worker=>{
   const {seed,save}=worker;
   assert.equal(seed.parent,original.run);
   assert.equal(seed.phase,undefined);
   assert.equal(seed.dropped,0);
   assert.deepEqual(seed.state.edits,[{path:"a.py",old:"x=1",new:"x=2"}]);
   assert.deepEqual(Object.keys(seed.state.newFiles),[]);
   assert.throws(()=>save(fix),/contract phase/);
   await implemented(worker,reason==="changed spec"?{...draft,content:carrying("assert x==3","show a different choice")}:regression);
  },description);
  assert.equal(delivered.pr,original.pr);
 });
}

test("a legacy retry with source edits proves RED again on the submitted sources before restoring implementation",async t=>{
 const {args,attempt,interrupt,reopen,checks}=await retries(t);
 const prior=await interrupt(implemented);
 const [oldRed]=args.store.validationRounds(prior);
 reopen({modify:db=>{
  assert.equal(db.prepare("DELETE FROM proposal_red WHERE run_name=?").run(prior).changes,1);
 }});
 const delivered=await attempt(({run,seed,save})=>{
  assert.deepEqual(checks.map(c=>[c.run,c.source]),[[prior,"x=2\n"],[run,"x=2\n"]]);
  assert.equal(seed.parent,prior);
  assert.equal(seed.phase,"green");
  assert.equal(seed.state.newFiles[regression.path],regression.content);
  assert.deepEqual(seed.state.edits.map(e=>e.new),["x=2","x=3"]);
 });
 const {store}=args,run=store.getRun(delivered.run);
 assert.deepEqual(checks.at(-1),{run:run.name,source:"x=3\n",test:regression.content});
 assert.ok(checks.every(c=>c.test===regression.content));
 const [red]=store.validationRounds(run.name);
 const {matrix}=qualityEvidence(store,run,validationEvidence(store,run));
 assert.equal(matrix.contract.redRun,undefined);
 assert.equal(matrix.contract.red,red.id);
 assert.notEqual(red.id,oldRed.id);
});

test("multiple retries use the latest edits but keep the original RED round and submitted parent",async t=>{
 const {args,interrupt,attempt,reopen,original,checks}=await retries(t);
 const first=await interrupt(implemented);
 reopen();
 const second=await interrupt(({seed,save})=>{
  assert.equal(seed.parent,first);
  assert.equal(seed.phase,"green");
  save({...fix,old:"x=3",new:"x=4"});
 });
 reopen();
 const delivered=await attempt(({seed,save})=>{
  assert.equal(seed.parent,second);
  assert.equal(seed.phase,"green");
  assert.deepEqual(seed.state.edits.map(e=>e.new),["x=2","x=3","x=4"]);
 });
 const {store}=args,run=store.getRun(delivered.run);
 // The second resume checks its saved edits before the agent starts; the third reuses that kind of round at delivery.
 assert.deepEqual(checks.map(c=>[c.run,c.source]),[[first,"x=2\n"],[second,"x=3\n"],[run.name,"x=4\n"]]);
 const {matrix}=qualityEvidence(store,run,validationEvidence(store,run));
 assert.equal(matrix.contract.redRun,first);
 assert.equal(matrix.contract.parent,original.run);
 const resume=store.traceEvents(run.name).find(e=>e.kind==="proposal.resumed").data;
 assert.deepEqual([resume.sourceRun,resume.redRun,resume.phase,resume.redRound],[second,first,"green",1]);
});

test("a new Ariadne snapshot requires a fresh RED before restoring implementation",async t=>{
 const {args,interrupt,attempt,reopen,checks}=await retries(t);
 const old=await interrupt(implemented);
 reopen();
 const admit=args.admit;
 args.admit=async(...a)=>{
  const next=await admit(...a);
  next.ariadne.snapshot="s2";
  next.ariadne.context=JSON.stringify({...graph,snapshot:"s2"});
  return next;
 };
 const child=await attempt(({seed})=>{
  assert.equal(seed.phase,"green");
  assert.equal(seed.parent,old);
 });
 assert.deepEqual(checks.map(c=>[c.run,c.source]),[[old,"x=2\n"],[child.run,"x=2\n"],[child.run,"x=3\n"]]);
});

test("an interruption immediately after RED keeps the proven tests without requiring any implementation edits",async t=>{
 const {interrupt,reopen,attempt,checks}=await retries(t);
 const prior=await interrupt(async({save,check})=>{
  save(regression);
  assert.match((await check()).text,/RED recorded/);
 });
 reopen();
 const delivered=await attempt(({seed,save})=>{
  assert.equal(seed.parent,prior);
  assert.equal(seed.phase,"green");
  save(fix);
 });
 assert.deepEqual(checks.map(c=>[c.run,c.source]),[[prior,"x=2\n"],[delivered.run,"x=3\n"]]);
});

test("failed proof reconstruction withholds implementation and preserves tests for repair",async t=>{
 const {args,interrupt,reopen,git,head}=await retries(t);
 const prior=await interrupt(implemented);
 reopen({modify:db=>db.prepare("DELETE FROM proposal_red WHERE run_name=?").run(prior)});
 args.validate=async({plan,replacements})=>{
  assert.equal(replacements["a.py"],"x=2\n");
  return passingReceipt(plan); // all green on the old behavior cannot establish RED
 };
 const retry=await interrupt(({seed,save})=>{
  assert.equal(seed.parent,prior);
  assert.equal(seed.phase,"red");
  assert.deepEqual(seed.state.edits.map(e=>e.new),["x=2"]);
  assert.equal(seed.state.newFiles[regression.path],regression.content);
  assert.throws(()=>save(fix),/contract phase/);
  save(draft);
 });
 assert.equal(args.store.traceEvents(retry).find(e=>e.kind==="proposal.resumed").data.implementationWithheld,true);
 assert.equal(git.prs[0].head.sha,head);
});

for(const kind of ["altered receipt","altered encrypted proof","live previous grant"]){
 test("no inherited implementation with "+kind,async t=>{
  const {interrupt,reopen,original}=await retries(t),prior=await interrupt(implemented);
  reopen({modify:db=>{
   const sql={"altered receipt":"UPDATE validation_rounds SET receipt='{}' WHERE run_name=?",
    "altered encrypted proof":"UPDATE proposal_red SET envelope=zeroblob(length(envelope)) WHERE run_name=?",
    "live previous grant":"UPDATE broker_grants SET revoked=0 WHERE run_name=?"};
   assert.equal(db.prepare(sql[kind]).run(prior).changes,1);
  }});
  await interrupt(({seed,save})=>{
   assert.equal(seed.parent,original.run);
   assert.equal(seed.phase,undefined);
   assert.deepEqual(seed.state.edits.map(e=>e.new),["x=2"]);
   assert.throws(()=>save(fix),/contract phase/);
  });
 });
}

test("when the first suite matches, the worker sees the missing behavior and the unmatched suite diagnostic",async t=>{
 const {args,child,attempt}=await retries(t);
 args.validate=async({plan,onFailure})=>{
  const receipt=passingReceipt(plan);
  const [first,second]=receipt.checks.slice(-2);
  first.outcome=second.outcome="failed";
  onFailure({...first,output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"});
  onFailure({...second,output:"  ● SPEC_B8 draft\n    TypeError: invalid fixture"});
  return receipt;
 };
 await assert.rejects(attempt(async({save,check})=>{
  save({...regression,content:regression.content+carrying("assert y","preserve it","B8","padding","saving")});
  const report=await check();
  assert.match(report.text,/RED missing.*B8/);
  assert.match(report.text,/TypeError: invalid fixture/);
  assert.throws(()=>save(fix),/contract phase/);
  throw Error("test finished");
 },child.description+"\nB8 | a.py | test_a.py | Given padding When saving Then preserve it"),/test finished/);
});

test("a child signed on a newer main replays the parent's files, delivers a two-parent commit and keeps its lineage",async t=>{
 const {args,original,git,head}=await fixture(t);
 // Sesh main moves on to a commit that adds a file this contract never mentions
 const NEXT="9".repeat(40),kit=blobId("k=1\n");
 const entries=[{path:"a.py",mode:"100644",type:"blob",sha:blob},{path:"authkit.py",mode:"100644",type:"blob",sha:kit}];
 git.blobs.set(kit,"k=1\n");git.trees.set(treeId(entries),structuredClone(entries));
 git.commits.set(NEXT,{sha:NEXT,tree:{sha:treeId(entries)}});git.refs.set("main",NEXT);
 git.compare=(from,to)=>from===commit&&to===NEXT?{status:"ahead",behind_by:0,total_commits:1,files:[{filename:"authkit.py"}]}:undefined;
 const next={...graph,commit:NEXT,results:{...graph.results,repos:{rows:[{repo:"sesh",as_of:NEXT}]}}};
 args.repo={name:"montymi/sesh",commit:NEXT};
 const admit=args.admit;
 args.admit=async(b,r,sc)=>({...await admit(b,r,sc),ariadne:{status:"available",serviceAuthorized:true,userRepoVisible:true,snapshot:"s1",asOf:NEXT,
  queries:Object.keys(next.results),context:JSON.stringify(next)}});
 args.readTicket=async()=>ticket(31,"Refine",["Symphony-Spec/1 "+NEXT+" "+original.run+" 7 "+head,"PRD Safe edits","Design Display a choice",
  "Technical Preserve both values","B1 | a.py | test_a.py | Given two edits When one changes Then show a choice"].join("\n"));
 args.requireContract=true;
 const child=await dispatchOnce({requireContract:false,...args});
 const store=args.store,intent=store.getDeliveryIntent(child.run);
 assert.equal(child.pr,original.pr);assert.equal(git.prs.length,1);
 assert.deepEqual(intent.commit.parents,[head,NEXT]);
 assert.equal(intent.base,NEXT);assert.equal(intent.target.base,commit,"the parent's own base is recorded on the lineage");
 assert.equal(store.getDelivery(child.run).state,"submitted");
 assert.equal(git.prs[0].head.sha,intent.head);
 assert.deepEqual(git.commits.get(intent.head).parents.map(x=>x.sha),[head,NEXT]);
});
test("a child on a newer main is refused before any worker when the files it may write changed upstream",async t=>{
 const {args,original,git,head,claims}=await fixture(t);
 const NEXT="9".repeat(40);
 git.commits.set(NEXT,{sha:NEXT,tree:{sha:git.commits.get(commit).tree.sha}});git.refs.set("main",NEXT);
 git.compare=()=>({status:"ahead",behind_by:0,total_commits:1,files:[{filename:"a.py"}]});
 const next={...graph,commit:NEXT,results:{...graph.results,repos:{rows:[{repo:"sesh",as_of:NEXT}]}}};
 args.repo={name:"montymi/sesh",commit:NEXT};
 const admit=args.admit;
 args.admit=async(b,r,sc)=>({...await admit(b,r,sc),ariadne:{status:"available",serviceAuthorized:true,userRepoVisible:true,snapshot:"s1",asOf:NEXT,
  queries:Object.keys(next.results),context:JSON.stringify(next)}});
 args.readTicket=async()=>ticket(31,"Refine",["Symphony-Spec/1 "+NEXT+" "+original.run+" 7 "+head,"PRD Safe edits","Design Display a choice",
  "Technical Preserve both values","B1 | a.py | test_a.py | Given two edits When one changes Then show a choice"].join("\n"));
 args.requireContract=true;
 await assert.rejects(dispatchOnce({requireContract:false,...args}),e=>e.code==="delivery_base_changed");
 assert.deepEqual(claims,[30],"no claim was taken for the refused refinement");
 assert.equal(git.prs[0].head.sha,head,"the draft is untouched");
});

// A test may be corrected after RED. It counts only once it has failed again against the code as it was before the run.
const corrected={kind:"new_file",path:"test_a.py",content:carrying("assert x == 3  # corrected")};

test("a test corrected after RED is proven again without the implementation, then delivered",async t=>{
 const {args,attempt,checks}=await retries(t);
 const delivered=await attempt(async worker=>{
  await implemented(worker);
  worker.save(corrected);
  const report=await worker.check();
  assert.match(report.text,/^The corrected tests fail on the old code/);
  assert.equal(report.passed,true,"the same round tried the implementation");
 });
 assert.deepEqual(checks.map(c=>[c.source,c.test]),
  [["x=2\n",regression.content],["x=2\n",corrected.content],["x=3\n",corrected.content]]);
 assert.equal(args.store.getDelivery(delivered.run).state,"submitted");
});

test("a test changed after RED and never proven again is not delivered",async t=>{
 const {args,attempt}=await retries(t);
 let run;
 await assert.rejects(attempt(async worker=>{
  run=worker.run;
  await implemented(worker);
  worker.save(corrected);
 }));
 assert.equal(args.store.getDelivery(run),undefined);
});

test("a corrected test that does not fail on the old code does not replace the proven one",async t=>{
 const {args,attempt}=await retries(t);
 const validate=args.validate;
 args.validate=async o=>o.replacements["test_a.py"]===corrected.content?passingReceipt(o.plan):validate(o);
 let run;
 await assert.rejects(attempt(async worker=>{
  run=worker.run;
  await implemented(worker);
  worker.save(corrected);
  assert.match((await worker.check()).text,/RED missing.*do not count/);
 }));
 assert.equal(args.store.getDelivery(run),undefined);
});

test("a run refused at the end says which rule refused it",async t=>{
 const {attempt}=await retries(t);
 // The agent writes its test and stops, without ever seeing it fail.
 await assert.rejects(attempt(async({save})=>{save(regression);}),e=>e.code==="contract_refused"&&e.detail==="red_never_recorded");
});

// The code under test, played out: the old code says x=2, the fix x=3, and a test passes when it asserts what the code says.
const playing=async({plan,replacements,onFailure})=>{
 const r=passingReceipt(plan),x=/x=(\d)/.exec(replacements["a.py"])?.[1],wanted=/assert x==(\d)/.exec(replacements["test_a.py"]??"")?.[1];
 if(wanted!==undefined&&x!==wanted){const step=r.checks.at(-1);step.outcome="failed";onFailure({...step,output:"FAIL: test_SPEC_B1 (suite)\nAssertionError: "+x+" != "+wanted});}
 return r;
};
const asserting=(n,then,note="")=>({...draft,content:carrying("assert x=="+n+note,then)});
test("an edit is seen working, then broken by its edited test, then working, each in rounds of its own",async t=>{
 const {args,child,attempt,git}=await retries(t);
 args.validate=playing;
 const delivered=await attempt(async({save,check})=>{
  save(asserting(3,"show a choice"));
  assert.match((await check()).text,/only the tests of the rows that have a Was.*B1: the test does not carry its row/,"not before today's behavior is shown");
  save(asserting(4,"keep the last"));
  assert.match((await check()).text,/^BEFORE missing/);
  save(asserting(2,"keep the last"));
  assert.throws(()=>save(fix),/contract phase/);
  assert.match((await check()).text,/^BEFORE recorded/);
  assert.throws(()=>save(fix),/contract phase/);
  save(asserting(3,"show a choice"));
  assert.match((await check()).text,/^RED recorded/);
  save(fix);
  assert.equal((await check()).passed,true);
 },child.description+" Was keep the last");
 const {store}=args,run=store.getRun(delivered.run);
 const ends=store.traceEvents(run.name,0,200).filter(e=>e.kind==="checks.finished").map(e=>[e.data.phase,e.data.before??e.data.red??e.data.passed]);
 assert.deepEqual(ends.slice(1),[["before","missing"],["before","recorded"],["red","recorded"],["green",true]]);
 const {matrix}=qualityEvidence(store,run,validationEvidence(store,run));
 assert.equal(matrix.contract.cases[0].edit,true);
 assert.match(git.prs[0].body,/\| B1 \| `a\.py` \| `test_a\.py` \| passed on the old code as the old behavior, then failed on the old code, passes on the new \|/);
 assert.doesNotMatch(git.prs[0].body,/keep the last|show a choice|corrected/,"the approved words stay in Sesh");
});
test("a wrong test found while implementing is corrected and tried in one round, more than once, and the pull request says so",async t=>{
 const {args,attempt,git}=await retries(t);
 args.validate=playing;
 const delivered=await attempt(async({save,check})=>{
  // RED for the wrong reason: no implementation could pass this test.
  save(asserting(9,"show a choice"));
  assert.match((await check()).text,/^RED recorded/);
  save(fix);
  assert.match((await check()).text,/^Checks FAILED/);
  save(asserting(8,"show a choice"));
  const still=await check();
  assert.equal(still.passed,false);
  assert.match(still.text,/^The corrected tests fail on the old code, as they must\. Then your implementation was tried against them\. Checks FAILED/);
  save(asserting(3,"show a choice"));
  assert.equal((await check()).passed,true);
 });
 const {store}=args,run=store.getRun(delivered.run);
 assert.deepEqual(store.validationRounds(run.name).map(r=>r.round),[1,2,3,4,5,6],"every run of the checks keeps its receipt");
 const {matrix}=qualityEvidence(store,run,validationEvidence(store,run));
 assert.equal(matrix.contract.corrections,2);
 assert.equal(matrix.contract.round,5,"the RED behind the delivered tests, not the first one");
 assert.match(git.prs[0].body,/corrected 2 times after they first failed/);
});
test("after the last proven correction the tests are locked, so a stray edit cannot lose the run",async t=>{
 const {args,attempt}=await retries(t);
 args.validate=playing;
 const delivered=await attempt(async({save,check})=>{
  save(asserting(9,"show a choice"));await check();
  save(fix);
  for(const n of [8,7])  {save(asserting(n,"show a choice"));assert.equal((await check()).testsLocked,undefined);}
  save(asserting(3,"show a choice"));
  const last=await check();
  assert.deepEqual([last.passed,last.testsLocked],[true,true]);
  assert.throws(()=>save(asserting(3,"show a choice","  # tidy")),/contract phase/);
 });
 assert.equal(args.store.getDelivery(delivered.run).state,"submitted");
});
test("a last correction that proves nothing leaves the tests open, to be put back",async t=>{
 const {args,attempt}=await retries(t);
 args.validate=playing;
 const delivered=await attempt(async({save,check})=>{
  save(asserting(3,"show a choice"));await check();
  save(fix);
  for(const n of [1,2,3]){
   save(asserting(2,"show a choice","  # try "+n));
   const r=await check();
   assert.match(r.text,/^RED missing/);assert.equal(/no corrections left/.test(r.text),n===3);
  }
  save(asserting(3,"show a choice"));
 });
 assert.equal(args.store.getDelivery(delivered.run).state,"submitted");
});
