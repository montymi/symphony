import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {openRunStore} from "./run-store.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {githubWriter} from "./github-writer.mjs";
import {digest} from "./contract.mjs";
import {gitMock,commit} from "./test-support/github.mjs";
import {passingReceipt} from "./test-support/validation.mjs";
import {qualityEvidence} from "./quality-review.mjs";
import {validationEvidence} from "./validation-evidence.mjs";

const ticket=(id,title,description)=>({id,session:"Sesh",title,description,status:"ready",ready_revision:1,
 text_hash:"sha256:"+digest(JSON.stringify([title,description]))});
const repo={name:"montymi/sesh",commit},scope={files:["a.py"],newFiles:["test_a.py"]};
const graph={repo:"sesh",commit,snapshot:"s1",focus:"a.py",results:{query:{rows:[{file:"a.py"}]},
 neighbors:{rows:[]},connections:{rows:[]},decisions:{rows:[]},repos:{rows:[{repo:"sesh",as_of:commit}]}}};
async function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),"spec-run-"));
 const store=openRunStore(join(dir,"runs.sqlite"),{candidateCheckpointKey:"1a".repeat(32)});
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
   nonce:b.nonce,claim_id:b.ticketId,expires_at:new Date(Date.now()+2200000).toISOString()};},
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
    const content="def test_SPEC_B1(): assert x==3\n";
    save(1,{kind:"new_file",path:"test_a.py",content});
    const {id}=store.repairChecks.start(run,{edits:seed.state.edits,newFiles:{"test_a.py":content}});
    let result;
    do{await wait(2);result=store.repairChecks.poll(run,id);}while(result.status==="running");
    assert.match(result.report.text,/RED recorded/);
    assert.throws(()=>save(2,{kind:"new_file",path:"test_a.py",content:"weaken"}),/contract phase/);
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
 const original=await dispatchOnce(args);
 args.requireContract=true;
 const head=git.prs[0].head.sha;
 const child=ticket(31,"Refine",["Symphony-Spec/1 "+commit+" "+original.run+" 7 "+head,"PRD Safe edits","Design Display a choice","Technical Preserve both values",
  "B1 | a.py | test_a.py | Given two edits When one changes Then show a choice"].join("\n"));
 args.readTicket=async()=>child;
 return {args,original,git,head,claims};
}
test("approved child replays the exact tree, records red and green, keeps the parent receipt and submits the same PR",async t=>{
 const {args,original,git,head,claims}=await fixture(t);
 const child=await dispatchOnce(args);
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
  await assert.rejects(dispatchOnce({...args,...change}));
 git.prs[0].head.sha=commit;
 await assert.rejects(dispatchOnce(args));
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
 const child=await dispatchOnce(args);
 const trace=args.store.traceEvents(child.run,0,100).filter(e=>e.kind.startsWith("checks."));
 const progress=trace.filter(e=>e.kind==="checks.progress"&&e.data.stage==="check").map(e=>e.data);
 assert.deepEqual(progress.map(e=>[e.round,e.phase,e.stats,e.specs]),[[1,"red",{tests:11},["B1"]],[0,"delivery",{tests:11},["B1"]]]);
 const red=trace.find(e=>e.kind==="checks.finished").data;
 assert.deepEqual([red.passed,red.red,red.matched,red.missing],[false,"recorded",["B1"],[]]);
 assert.equal(trace.at(-1).data.stage,"complete");
 assert.doesNotMatch(JSON.stringify(trace),/private|secret|forged|B77|AssertionError|test_SPEC/);
});
