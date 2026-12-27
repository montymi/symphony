import "./use-test-policy.mjs";
import {test} from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {openRunStore} from "./run-store.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {githubWriter} from "./github-writer.mjs";
import {gitMock,commit} from "./test-support/github.mjs";
import {passingReceipt} from "./test-support/validation.mjs";
import {createUi} from "./ui-server.mjs";
import {createReviewReader} from "./quality-review.mjs";

const sha=x=>createHash("sha256").update(x).digest("hex");
const token="a".repeat(64);
async function fixture(t,{fail,pull,description="Owner can edit a.py\n\nAdd tests in test_new.py. PRIVATE_NOTE"}={}){
 const dir=mkdtempSync(join(tmpdir(),"qa-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const repo={name:"montymi/sesh",commit},git=gitMock(),files=["a.py"],newFiles=["test_new.py"];
 const writer=githubWriter({token:"write",readToken:"read",fetcher:git.fetcher,repo:repo.name,files,newFiles});
 const title="Revision history",text_hash="sha256:"+sha(JSON.stringify([title,description]));
 const ticket={id:30,session:"Sesh",status:"ready",ready_revision:19,title,description,text_hash};
 let name;
 const run=dispatchOnce({requireContract:false,store,repo,files,newFiles,readTicket:async()=>ticket,
  preflight:async()=>({passed:true,stage:"cleanup",category:null,cleanup:"stopped"}),
  admit:async(b,r,s)=>({...b,repo:r.name,commit:r.commit,fileScopeHash:s.fileScopeHash,subject:"user-1",
   userAuthorized:true,serviceAuthorized:true,ariadne:{status:"unavailable",reason:"user_not_entitled",sourceVerified:true}}),
  claimTicket:async b=>({id:30,service:"symphony",ready_revision:b.revision,text_hash:b.textHash,nonce:b.nonce,claim_id:8,
   expires_at:new Date(Date.now()+120000).toISOString()}),
  broker:"https://symphony.montymi.com",limits:{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2},spend:1000,
  create:async()=>({stop:async()=>{}}),
  launch:async(vm,{config})=>{
   name=config.run;
   assert.equal(config.approvedText,undefined);
   assert.equal(store.quality.get(name).hasCandidate,false);
   return {run:name,repo:repo.name,commit,replacements:{"a.py":"x=2\n","test_new.py":"SECRET_SOURCE"}};
  },
  validate:async({plan})=>{
   const r=passingReceipt(plan);
   if(fail){
    const check=r.checks.at(-1);
    check.outcome=fail;
    if(fail==="not_run")Object.assign(check,{commit:null,tree:null,durationMs:0});
   }
   return r;
  },
  preparePR:writer.prepare,writePR:writer,verifyPR:async()=>true,submit:async()=>true});
 if(fail)await assert.rejects(run,/validation_check_failed/);else await run;
 store.close();store=openRunStore(path);
 const pr={...git.prs[0],user:{id:5}},calls=[],reviews=[];
 const state={pr,reviews,now:Date.now(),calls,name,path,store,text_hash};
 const reader=createReviewReader({token:"private_read",now:()=>state.now,fetcher:async(url,options)=>{
  calls.push({url,options});
  if(url.endsWith("/reviews?per_page=100"))return state.response?.()??Response.json(state.reviews);
  return pull?.()??Response.json(state.pr);
 }});
 state.read=async(auth=token)=>{
  const ui=createUi({token,store,reviewReader:reader});
  let body;
  await ui({method:"GET",url:"/ui/api/runs/"+name,headers:{authorization:"Bearer "+auth}},
   {setHeader(){},writeHead(){},end(data){body=JSON.parse(data);}});
  return body;
 };
 return state;
}

test("approved coordinates, exact Git blobs and independent findings survive a restart without publishing content",async t=>{
 const f=await fixture(t);
 const {receipt:v,id}=f.store.getValidationReceipt(f.name);
 const review={id:7,commit_id:v.head,state:"APPROVED",user:{id:8,type:"User"},author_association:"MEMBER",
  submitted_at:"2026-12-20T00:00:00Z",body:"PRIVATE_BODY"};
 const note=(criterion,step="backend-tests")=>"Symphony-QA/1 "+id+" "+criterion+" a.py test_new.py "+step+" high open";
 f.reviews.push(review,{...review,id:8,state:"CHANGES_REQUESTED",user:{id:9,type:"User"},
  body:["PRIVATE_BODY",note("L1"),note("edge-concurrency"),note("inferred-recovery"),note("L2"),note("L1","fake"),note("L1")+" SECRET",
   note("L1").replace(id,"0".repeat(64)),note("L1").replace("a.py","other.py")].join("\n")},
  {...review,id:9,user:{id:5,type:"User"}},{...review,id:10,commit_id:commit},{...review,id:11,user:{id:12,type:"Bot"}},
  {...review,id:12,author_association:"NONE"},{...review,id:13,state:"DISMISSED"});
 assert.equal((await f.read("bad")).error,"unauthorized");assert.equal(f.calls.length,0);
 const [first,second]=await Promise.all([f.read(),f.read()]);
 assert.deepEqual(first,second);
 const {quality:q,validation}=first,m=q.matrix;
 assert.equal(validation.status,"passed");assert.equal(q.status,"matched");
 assert.equal(m.textHash,f.text_hash);assert.equal(m.hasCandidate,true);
 assert.deepEqual(m.criteria.map(c=>[c.id,c.refs]),[["T",[]],["L1",[0]],["L3",[1]]]);
 assert.deepEqual(m.criteria[1].topics,["authorization"]);
 assert.equal(m.files[1].added,true);assert.equal(m.files[1].test,true);assert.match(m.files[1].blob,/^[a-f0-9]{40}$/);
 assert.equal(q.conflict,true);assert.deepEqual(q.reviews.map(r=>r.id),[7,8]);
 assert.deepEqual(q.reviews[1].links.map(l=>l.criterion),["L1","edge-concurrency","inferred-recovery"]);
 assert.equal(validation.checks[q.reviews[1].links[0].step].on,"candidate");
 assert.doesNotMatch(JSON.stringify(first),/PRIVATE|SECRET|private_read|Owner can edit|user-1/);
 assert.equal(f.calls.length,2);
 for(const {url,options} of f.calls){
  assert.match(url,/^https:\/\/api.github.com\/repos\/montymi\/sesh\/pulls\/7(\/reviews\?per_page=100)?$/);
  assert.equal(options.method,"GET");assert.equal(options.redirect,"error");assert.equal(options.headers.Authorization,"Bearer private_read");
 }
});
test("freshness is bounded, changes discard old review links and never erase historical results",async t=>{
 const f=await fixture(t);
 const original=structuredClone(f.pr);
 for(const [edit,status] of [[()=>{},"matched"],[p=>p.head.sha=commit,"stale"],[p=>p.base.sha="0".repeat(40),"stale"],
  [p=>p.head.repo.full_name="other/repo","stale"],[p=>p.base.ref="other","stale"],[p=>p.state="closed","closed"],
  [p=>p.html_url="other","unavailable"]]){
  f.now+=60001;f.pr=structuredClone(original);edit(f.pr);
  const body=await f.read();assert.equal(body.quality.status,status);
  if(status!=="matched")assert.equal(body.quality.reviews,undefined);
  assert.equal(body.validation.status,"passed");
 }
});
test("unavailable, partial and oversized review lists never become clean reviews",async t=>{
 const f=await fixture(t);
 for(const response of [()=>Response.json([],{headers:{link:"more"}}),()=>Response.json([{}]),
  ()=>Response.json([],{status:206}),()=>new Response("x".repeat(262145)),()=>{throw Error("PRIVATE");}]){
  f.now+=60001;f.response=response;
  const q=(await f.read()).quality;
  assert.equal(q.status,"matched");assert.equal(q.reviews,undefined);
 }
});
test("a refused read of the pull request says so, apart from a failed one, and shows nothing else",async t=>{
 for(const [status,reason] of [[401,"github_refused"],[403,"github_refused"],[404,"github_refused"],[500,"github_failed"]]){
  const f=await fixture(t,{pull:()=>new Response("PRIVATE",{status})});
  const {quality,validation}=await f.read();
  assert.deepEqual([quality.status,quality.reason,quality.reviews],["unavailable",reason,undefined]);
  assert.equal(validation.status,"passed");assert.equal(quality.matrix.hasCandidate,true);
  assert.doesNotMatch(JSON.stringify(quality),/PRIVATE/);
 }
});
test("a failed or incomplete candidate keeps file evidence but triggers no GitHub requests",async t=>{
 for(const fail of ["failed","not_run"]){
  const f=await fixture(t,{fail});
  const {validation,quality}=await f.read();
  assert.equal(validation.status,fail==="failed"?"failed":"incomplete");
  assert.equal(quality.matrix.hasCandidate,true);assert.equal(quality.status,"no_pr");assert.equal(f.calls.length,0);
 }
});
test("a line that opens with [machine] or [person] is recorded as a gate, and nothing else is",async t=>{
 const description=["Owner can edit a.py","","- [machine] Editing a.py as a stranger is refused","* [Person] The wording reads well",
  "[machine]","the [person] tag mid-line is prose","[robot] is not a kind","  [PERSON]   spaces are fine"].join("\n");
 const f=await fixture(t,{description});
 const m=(await f.read()).quality.matrix;
 assert.deepEqual(m.criteria.map(c=>[c.id,c.gate]),
  [["T",undefined],["L1",undefined],["L3","machine"],["L4","person"],["L5",undefined],["L6",undefined],["L7",undefined],["L8","person"]]);
 // A stored gate outside the fixed vocabulary, or on the title, makes the whole record unavailable.
 const db=new DatabaseSync(f.path);t.after(()=>db.close());
 const row=db.prepare("SELECT data FROM quality_evidence WHERE kind='intent'").get();
 for(const edit of [d=>{d.rows[2].gate="robot";},d=>{d.rows[0].gate="machine";}]){
  const data=JSON.parse(row.data);edit(data);
  const text=JSON.stringify(data);
  db.prepare("UPDATE quality_evidence SET data=?,digest=? WHERE kind='intent'").run(text,sha(text));
  assert.deepEqual((await f.read()).quality,{status:"unavailable"});
 }
});
test("overlong matrices disclose truncation, and corrupt or superseded bindings invalidate links",async t=>{
 const f=await fixture(t,{description:"tests\n".repeat(70)});
 const db=new DatabaseSync(f.path);t.after(()=>db.close());
 const q=(await f.read()).quality;
 assert.equal(q.matrix.truncated,true);assert.equal(q.matrix.criteria.length,64);
 db.prepare("UPDATE quality_evidence SET data='{}' WHERE kind='candidate'").run();
 assert.deepEqual((await f.read()).quality,{status:"unavailable"});
 assert.equal(f.calls.length,2);
});

test("a changed check profile, commit, tree or approval cannot reuse a cached match",async t=>{
 const f=await fixture(t);
 const db=new DatabaseSync(f.path);t.after(()=>db.close());
 assert.equal((await f.read()).quality.status,"matched");
 const plan=f.store.getDeliveryIntent(f.name);
 for(const key of ["tree","baseTree","head","base","textHash","revision","run","repo"]){
  db.prepare("UPDATE delivery_intents SET metadata=?").run(JSON.stringify({...plan,[key]:"other"}));
  assert.equal((await f.read()).quality.status,"unavailable");
 }
 db.prepare("UPDATE delivery_intents SET metadata=?").run(JSON.stringify(plan));
 const receipt={...plan.validation,configHash:"1".repeat(64)};
 const data=JSON.stringify(receipt),id=sha(data);
 db.prepare("UPDATE validation_receipts SET receipt=?,digest=?").run(data,id);
 db.prepare("DELETE FROM quality_evidence WHERE kind='candidate'").run();
 assert.equal((await f.read()).quality.status,"policy_changed");
 assert.equal(f.calls.length,2);
});

test("a passed suite with unconfirmed delivery has no PR or independent review credit",async t=>{
 const f=await fixture(t);
 const db=new DatabaseSync(f.path);t.after(()=>db.close());
 db.exec("UPDATE deliveries SET state='writing',pr=NULL; UPDATE validation_receipts SET pr=NULL");
 const {quality,validation}=await f.read();
 assert.equal(validation.status,"passed");assert.equal(quality.status,"delivery_unconfirmed");
 assert.equal(quality.reviews,undefined);assert.equal(f.calls.length,0);
});

test("a refused write identifies only its stage and category, without copying provider text",async()=>{
 const git=gitMock();
 const writer=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],fetcher:git.fetcher});
 const args={repo:{name:"montymi/sesh",commit},run:"sesh-"+"a".repeat(64),title:"Test",session:"Sesh",
  claim:{id:30,claim_id:2,service:"symphony",ready_revision:19,text_hash:"sha256:"+"1".repeat(64),
   expires_at:new Date(Date.now()+120000).toISOString()},replacements:{"a.py":"changed"}};
 const prepared=await writer.prepare(args);
 git.hook=({method,path})=>method==="POST"&&path==="/git/commits"?new Response("PRIVATE_MESSAGE",{status:422}):undefined;
 await assert.rejects(writer({...args,prepared,validation:passingReceipt(prepared),journal:{save:p=>p,attempt:()=>true}}),e=>{
  assert.equal(e.code,"delivery_github_refused");assert.equal(e.detail,"write_commit_invalid");
  assert.doesNotMatch(JSON.stringify(e),/PRIVATE_MESSAGE/);return true;
 });
 assert.equal(git.prs.length,0);
});
