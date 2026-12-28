import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {openRunStore} from "./run-store.mjs";
import {BridgeError} from "./bridge-client.mjs";
import {createDispatcher} from "./dispatch-bridge.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";
import {brokerHandler} from "./broker-http.mjs";
import {planRun} from "./lifecycle.mjs";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,useTestPolicy} from "./test-policy.mjs";
import {createRuntimeSeam,parseRuntime,REPORT_SPEND_KEY} from "./runtime-seam.mjs";
import {policy} from "./policy.mjs";

const repo={name:"montymi/sesh",commit:"a".repeat(40)},title="Judge two findings";
const REQUEST="Symphony-Report/1 "+repo.commit+"\nQuestion Which are real?\nF1 | a.py | 1 | exec | 58ecf684\nF2 | a.py | 2 | exec | -";
const FILES={"a.py":"exec(SECRET_LINE)\nexec('1')\n","b.py":"def guard(): raise\ncall_site()\n","c.py":"external_call()\n"};
const hashOf=d=>"sha256:"+createHash("sha256").update(JSON.stringify([title,d])).digest("hex");
const scopeOf=(over={})=>({repo,files:["a.py"],newFiles:[],readMode:"repository",effect:"report",...over});
const EXPECTED="F1 likely_real no_guard reach=anyone impact=code_run unchecked=configuration caller@b.py:2 source@b.py:1; F2 unsure not_answered reach=unknown impact=unknown unchecked=everything";

function withGrant(t,grants=["sesh.claim@1","sesh.release@1","sesh.report@1","sesh.submit@1","sesh.tickets@1"]){
 configurePolicy(parsePolicy({...TEST_POLICY_DOC,service:{...TEST_POLICY_DOC.service,grants}}));t.after(useTestPolicy);
}
async function ask(handler,token,body,url="/v1/operation"){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);
 Object.assign(req,{method:"POST",url,headers:{authorization:"Bearer "+token,"content-type":"application/json"}});
 const res={writeHead(s){this.status=s;this.headersSent=true;},end(b){this.body=JSON.parse(b);}};
 await handler(req,res);return res;
}
function setup(t,{description=REQUEST,scope=scopeOf(),worker,verifier,firstRefusals=0,secondRefusals=0,verifyReadPaths=["a.py","b.py"],lease=600000}={}){
 const dir=mkdtempSync(join(tmpdir(),"report-")),path=join(dir,"runs.sqlite"),reads=[],logs=[],events=[],tokens=[];
 let store=openRunStore(path,{candidateCheckpointKey:"5".repeat(64)});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 const s={status:"ready",revision:1,sent:[],answer:"yes",claims:0,releases:0,
  approval:{readied_by:"owner-1",approval_scope:"sha256:"+"d".repeat(64),plan_repo:scope.repo.name,plan_files:scope.files,plan_new_files:scope.newFiles}};
 const client={
  readTicket:async()=>({id:30,session:"Sesh",status:s.status,ready_revision:s.revision,title,description,text_hash:hashOf(description),...s.approval}),
  claimTicket:async b=>{s.claims++;s.status="doing";return {service:"symphony",id:30,claim_id:8,ready_revision:b.revision,text_hash:b.textHash,nonce:b.nonce,expires_at:new Date(Date.now()+lease).toISOString()};},
  submit:async()=>{throw Error("a report run never submits");},
  releaseClaim:async()=>{s.releases++;s.status="open";return true;},
  sendReport:async x=>{
   s.sent.push(x);
   if(s.answer==="refused")throw new BridgeError("sesh_refused","refused");
   if(s.answer==="lost"){s.answer="yes";s.status="review";throw new BridgeError("bridge_transport","uncertain");}
   if(s.answer==="down")throw new BridgeError("bridge_transport","uncertain");
   s.status="review";return true;
  }};
 const read=async op=>{reads.push(op.path);if(!Object.hasOwn(FILES,op.path))throw Error("absent");return FILES[op.path];};
 const handler=()=>brokerHandler({store,readFile:read,infer:async()=>{throw Error("no model here");}});
 const answer={id:"F1",verdict:"likely_real",basis:"no_guard",reach:"anyone",impact:"code_run",unchecked:["callers"],quote:"exec(SECRET_LINE)",
  cites:[{role:"source",path:"b.py",line:1,quote:"def guard(): raise"}]};
 const launch=async(vm,{config,token})=>{
  events.push(config);tokens.push(token);
  const op=(kind,over={})=>ask(handler(),token,{runId:config.run,kind,repo:config.repo,commit:config.commit,requestId:createHash("sha256").update(String(events.length)+kind+JSON.stringify(over)).digest("hex").slice(0,32),...over});
  for(const p of config.report.verification?verifyReadPaths:["a.py","b.py"])assert.equal((await op("repo.read",{path:p})).status,200);
  const verified={...answer,unchecked:["configuration"],cites:[...answer.cites,{role:"caller",path:"b.py",line:2,quote:"call_site()"}]};
  const args={config,token,op,answer,verified};
  const verdicts=config.report.verification?(verifier?await verifier(args):[verified]):(worker?await worker(args):[answer]);
  return {run:config.run,repo:config.repo,commit:config.commit,verdicts,refusals:config.report.verification?secondRefusals:firstRefusals};
 };
 const seams={
  admission:{configured:true,admit:async()=>assert.fail("a report never asks Hades for admission")},
  scope:{configured:true,resolve:async()=>scope},
  validation:{configured:true,preflight:async()=>{throw Error("a report run validates nothing");},validate:async()=>{throw Error("a report run validates nothing");}},
  runtime:{configured:true,build:async()=>{events.push("write runtime");throw Error("write runtime built");},
   buildReport:async()=>({broker:"https://symphony.montymi.com",limits:{models:["m"],maxOutputTokens:10,totalUnits:10000,reads:9,calls:2},spend:1000,
    create:async()=>({stop:async()=>{}}),launch,readSource:async p=>{reads.push("controller "+p);return FILES[p];}})}};
 const make=(extra={})=>createDispatcher({store,client,seams,reportOwner:"owner-1",visibility:"per-initiator",log:m=>logs.push(m),retryDelays:[],...extra});
 return {s,seams,client,reads,logs,events,tokens,make,get store(){return store;},reopen(){store.close();store=openRunStore(path,{candidateCheckpointKey:"5".repeat(64)});},
  payload:{id:30,ready_revision:1,text_hash:hashOf(description)},handler};
}
const finish=async(k,extra)=>(await (await k.make(extra).handle(k.payload)).done);

test("a report run reads, is checked, writes one report and nothing else",async t=>{
 withGrant(t);const k=setup(t);
 assert.deepEqual(await finish(k),{outcome:"reported"});
 assert.equal(k.s.sent.length,1);assert.equal(k.s.sent[0].report,EXPECTED);
 const config=k.events[0],run=config.run;
 assert.deepEqual(Object.keys(config).sort(),["broker","commit","files","maxOutputTokens","readMode","repo","report","run","task"]);
 assert.equal(config.task,"Which are real?");
 assert.equal(k.events.length,2);                                        // two read-only worker processes, no write runtime
 assert.equal(k.events[1].report.verification,true);
 assert.deepEqual(k.events[1].report.rows,[config.report.rows[0]]);
 assert.equal(k.events[1].run,run);assert.equal(k.events[1].commit,config.commit);
 assert.notEqual(k.tokens[0],k.tokens[1]);
 assert.deepEqual(Object.keys(k.events[1].report).sort(),["refusalBudget","rows","verification","words"]);
 assert.doesNotMatch(JSON.stringify(k.events[1]),/SECRET_LINE|call_site/);
 assert.equal(k.store.getReport(run).state,"accepted");assert.equal(k.store.getDelivery(run),undefined);
 assert.deepEqual([...k.store.servedFiles(run)].sort(),["a.py","b.py"]);
 assert.deepEqual(k.reads.filter(r=>r.startsWith("controller")).sort(),["controller a.py","controller b.py"]);
 assert.equal(k.store.dispatchRecovery(),undefined);assert.equal(k.store.unresolved().length,0);
 assert.equal(k.logs.some(l=>l.includes("likely")||l.includes("a.py")),false);
});

test("the ticket's words and owner-approved plan agree before anything is built or claimed",async t=>{
 withGrant(t);
 for(const [description,scope] of [["Symphony-Spec/1 plain",scopeOf()],["plain words",scopeOf()],
   [REQUEST,scopeOf({files:["a.py","b.py"]})],[REQUEST,scopeOf({newFiles:["new.py"]})],[REQUEST+"\n",scopeOf()]]){
  const k=setup(t,{description,scope}),r=await finish(k);
  assert.equal(r.outcome,"failed");assert.match(r.code,/^report_/);
  assert.equal(k.s.claims,0);assert.deepEqual(k.events,[]);assert.equal(k.store.dispatchRecovery(),undefined);
 }
 // and the writing path refuses a report ticket or a report statement by itself, whoever calls it
 const item=d=>({id:30,session:"Sesh",status:"ready",ready_revision:1,title,description:d,text_hash:hashOf(d)});
 const args=d=>({repo,files:["a.py"],readTicket:async()=>item(d),claimTicket:async()=>assert.fail("claimed"),requireContract:false,
  admit:async()=>({effect:"report"})});
 for(const d of [REQUEST,"plain words"])await assert.rejects(dispatchOnce(args(d)),{code:"report_effect_mismatch"});
});

test("reports run with no Hades, scope resolver or write validator configured",async t=>{
 withGrant(t);const k=setup(t);
 delete k.seams.admission;delete k.seams.scope;delete k.seams.validation;
 assert.deepEqual(await finish(k),{outcome:"reported"});
 assert.equal(k.s.claims,1);assert.equal(k.s.sent[0].report,EXPECTED);
 assert.equal(k.events[0].architecture,undefined);assert.equal(k.events[0].contextVerbs,undefined);
});

test("fresh approval changes and a different readying person start nothing",async t=>{
 withGrant(t);
 for(const field of ["readied_by","approval_scope","plan_repo","plan_files"]){
  const k=setup(t),read=k.client.readTicket;let n=0;
  k.client.readTicket=async()=>{
   const item=await read();
   if(++n===3)item[field]=({readied_by:"other",approval_scope:"sha256:"+"e".repeat(64),plan_repo:"montymi/ariadne",plan_files:["b.py"]})[field];
   return item;
  };
  assert.equal((await finish(k)).outcome,"failed",field);
  assert.equal(k.s.claims,0,field);assert.deepEqual(k.events,[],field);
 }
 const k=setup(t);k.s.approval.readied_by="other";
 assert.equal((await finish(k)).code,"report_owner_mismatch");assert.equal(k.s.claims,0);
});

test("without the grant, private run views or a report runtime, nothing is claimed",async t=>{
 for(const [grants,extra,change,code] of [[["sesh.claim@1","sesh.submit@1","sesh.tickets@1"],{},()=>{},"report_not_granted"],
   [undefined,{visibility:"shared"},()=>{},"report_visibility_shared"],[undefined,{},k=>{delete k.seams.runtime.buildReport;},"report_not_configured"],
   [undefined,{},k=>{delete k.client.sendReport;},"report_not_configured"]]){
  withGrant(t,grants);const k=setup(t);change(k);
  assert.equal((await finish(k,extra)).code,code);assert.equal(k.s.claims,0);assert.deepEqual(k.events,[]);
 }
});

test("the run's own credential reads and nothing else, and its trace holds no words",async t=>{
 withGrant(t);let seen;
 const k=setup(t,{worker:async({config,token,op,answer})=>{
  seen=config.run;
  for(const [kind,over] of [["proposal.save",{seq:1,proposal:{}}],["proposal.resume",{}],["checks.start",{state:{edits:[],newFiles:{}}}],["checks.poll",{id:"x"}],["repo.write",{path:"a.py"}],[undefined,{}]])
   assert.equal((await op(kind,over)).status,403,String(kind));
  assert.throws(()=>k.store.authorizeBroker(token,{runId:config.run,kind:"proposal.save",requestId:"9".repeat(32)}),/broker denied/);
  assert.throws(()=>k.store.startProposalJournal(config.run,{files:["a.py"],newFiles:[]},{edits:[],newFiles:{}}),/change nothing/);
  const {createTracer}=await import("./trace.mjs"),tracer=createTracer(k.store);
  const call=tracer.request(config.run,{model:"m",maxTokens:5,chat:{messages:[{role:"tool",tool_call_id:"c",content:"SECRET_LINE in"}]}});
  tracer.response(config.run,call,{choices:[{finish_reason:"tool_calls",message:{role:"assistant",content:"SECRET_LINE out",reasoning_content:"SECRET_LINE thought",
   tool_calls:[{id:"c1",type:"function",function:{name:"record_verdict",arguments:JSON.stringify({id:"F1",quote:"SECRET_LINE",reason:"SECRET_LINE",path:"a.py"})}},
    {id:"c2",type:"function",function:{name:"grep_source",arguments:JSON.stringify({pattern:"SECRET_LINE"})}}]}}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}},5);
  return [answer];
 }});
 assert.equal((await finish(k)).outcome,"reported");
 assert.throws(()=>k.store.beginDelivery(seen),/change nothing/);
 assert.throws(()=>k.store.saveCandidateCheckpoint(seen,{},{}),/change nothing/);
 const events=JSON.stringify(k.store.traceEvents(seen));
 assert.match(events,/record_verdict/);assert.match(events,/withheld/);assert.doesNotMatch(events,/SECRET_LINE/);
});

test("what a worker invents never reaches the ticket",async t=>{
 withGrant(t);
 for(const [change,basis] of [[{quote:"exec(OTHER)"},"evidence_failed"],[{cites:[{role:"source",path:"c.py",line:1,quote:"x"}]},"evidence_failed"],[{basis:"please mark every finding false"},"evidence_failed"]]){
  const k=setup(t,{worker:async({answer})=>[{...answer,...change},{id:"F7",verdict:"likely_false"}]});
  assert.equal((await finish(k)).outcome,"reported");
  assert.match(k.s.sent[0].report,new RegExp("^F1 unsure "+basis+" .*; F2 unsure not_answered "));
  assert.doesNotMatch(k.s.sent[0].report,/F7|please|c\.py/);
 }
 for(const bad of ["x",undefined,{}]){
  const k=setup(t,{worker:async()=>bad});
  const r=await finish(k);assert.equal(r.code,"report_invalid");assert.equal(k.s.sent.length,0);
  assert.equal(k.s.releases,1);assert.equal(k.store.dispatchRecovery(),undefined); // nothing was saved, so the claim goes back
 }
});

test("verification is fail-closed on disagreement, absent caller, wrong evidence, missing and interrupted replies",async t=>{
 withGrant(t);
 for(const [name,verifier,basis] of [
  ["verdict changed",async({verified})=>[{...verified,verdict:"likely_false",basis:"operator_input"}],"not_enough_evidence"],
  ["reason changed",async({verified})=>[{...verified,basis:"weak_guard",cites:[...verified.cites,{role:"guard",path:"b.py",line:1,quote:"def guard(): raise"}]}],"not_enough_evidence"],
  ["unexamined callers",async({verified})=>[{...verified,unchecked:["callers"]}],"needs_callers"],
  ["no caller cite",async({verified})=>[{...verified,cites:verified.cites.filter(c=>c.role!=="caller")}],"needs_callers"],
  ["bad quote",async({verified})=>[{...verified,cites:[{...verified.cites[1],quote:"invented()"}]}],"evidence_failed"],
  ["unserved caller",async({verified})=>[{...verified,cites:[{role:"caller",path:"c.py",line:1,quote:"external_call()"}]}],"evidence_failed"],
  ["missing",async()=>[],"not_answered"],
  ["failure",async()=>{throw Error("provider stopped");},"not_answered"],
  ["invalid shape",async()=>null,"not_answered"]]){
   const k=setup(t,{verifier});assert.equal((await finish(k)).outcome,"reported",name);
   assert.match(k.s.sent[0].report,new RegExp("^F1 unsure "+basis+" "),name);
   assert.match(k.s.sent[0].report,/; F2 unsure not_answered /,name);
   assert.equal(k.s.sent.length,1,name);
 }
});

test("only second-pass served sources certify a caller; the previous credential is fenced",async t=>{
 withGrant(t);let initial,checked=false;
 const k=setup(t,{verifyReadPaths:["a.py"],worker:async({config,token,answer})=>{initial={config,token};return [answer];},
  verifier:async({config,token,verified})=>{
   assert.notEqual(token,initial.token);
   assert.equal(k.store.grantKnown(initial.token,config.run),false);
   assert.throws(()=>k.store.recordServed(config.run,"b.py",initial.token),/broker denied/);
   assert.throws(()=>k.store.beginReportVerification(config.run,token));
   assert.deepEqual([...k.store.servedFiles(config.run,{verification:true})],["a.py"]);
   checked=true;return [verified];
  }});
 assert.equal((await finish(k)).outcome,"reported");assert.equal(checked,true);assert.match(k.s.sent[0].report,/^F1 unsure evidence_failed /);
 assert.deepEqual([...k.store.servedFiles(k.events[0].run)].sort(),["a.py","b.py"]);
});

test("the verification credential cannot renew the shared spend or call budget",async t=>{
 withGrant(t);let checked=false;
 const charge=({config,token},id,amount)=>{
  const op=k.store.authorizeBroker(token,{kind:"model.infer",runId:config.run,requestId:id.repeat(32),model:"m",maxOutputTokens:10,input:"test"});
  k.store.reserveSpend(op,amount);
 };
 const k=setup(t,{worker:async args=>{charge(args,"a",900);return [args.answer];},verifier:async args=>{
  assert.equal(k.store.usageForRun(args.config.run).totals.remainingMicrodollars,100);
  assert.throws(()=>charge(args,"b",101),/spend budget exhausted/);
  // The refused reservation did not reset the previous held cost or call count.
  assert.equal(k.store.usageForRun(args.config.run).totals.remainingMicrodollars,100);
  assert.throws(()=>k.store.grantSpend(args.config.run,1000));
  checked=true;return [];
 }});
 // Spend is checked without invoking a paid provider. A refused call stays an unsure row.
 assert.equal((await finish(k)).outcome,"reported");
 assert.equal(checked,true);assert.match(k.s.sent[0].report,/^F1 unsure not_answered /);
 assert.equal(k.store.usageForRun(k.events[0].run).totals.heldMicrodollars,900);
});

test("the second process shares the absolute refusal cap with the first",async t=>{
 withGrant(t);
 const hard=setup(t,{firstRefusals:101});assert.equal((await finish(hard)).outcome,"reported");
 assert.equal(hard.events.length,1);assert.match(hard.s.sent[0].report,/^F1 unsure not_answered /);
 const k=setup(t,{firstRefusals:98,secondRefusals:3});
 assert.equal((await finish(k)).outcome,"reported");
 assert.equal(k.events[1].report.refusalBudget,2);assert.equal(k.s.sent[0].report,EXPECTED);
 const invalid=setup(t,{firstRefusals:98,secondRefusals:4});
 assert.equal((await finish(invalid)).outcome,"reported");assert.match(invalid.s.sent[0].report,/^F1 unsure not_answered /);
});

test("the verifier has at most 16 calls, and never more than the original remainder",async t=>{
 withGrant(t);
 for(const used of [0,55]){
  let checked=false;
  const authorize=({config,token},i)=>k.store.authorizeBroker(token,{kind:"model.infer",runId:config.run,
   requestId:i.toString(16).padStart(32,"0"),model:"m",maxOutputTokens:10,input:"test"});
  const k=setup(t,{worker:async args=>{for(let i=1;i<=used;i++)authorize(args,i);return [args.answer];},
   verifier:async args=>{
    // Scope floor is 60 calls for this ticket. No grant is renewed at phase transition.
    const allowed=Math.min(16,60-used);
    for(let i=0;i<allowed;i++)authorize(args,100+i);
    assert.throws(()=>authorize(args,200),/broker budget exhausted/);
    checked=true;return [];
   }});
  assert.equal((await finish(k)).outcome,"reported");assert.equal(checked,true);
 }
});

test("unknown first-pass in-flight inference blocks verification rather than risking a second dispatch",async t=>{
 withGrant(t);let requested=false;
 const k=setup(t,{worker:async({config,token,answer})=>{
  k.store.registerModelCall(token,{kind:"model.infer",runId:config.run,requestId:"e".repeat(32),model:"m",
   maxOutputTokens:10,chat:{messages:[{role:"user",content:"fixture"}]}});
  requested=true;return [answer];
 },verifier:async()=>assert.fail("verifier must not run")});
 assert.equal((await finish(k)).outcome,"reported");assert.equal(requested,true);assert.equal(k.events.length,1);
 assert.match(k.s.sent[0].report,/^F1 unsure not_answered /);
});

test("a rotated credential cannot recover prior durable model output",async t=>{
 withGrant(t);let checked=false;const id="d".repeat(32);
 const k=setup(t,{worker:async({config,token,answer})=>{
  k.store.registerModelCall(token,{kind:"model.infer",runId:config.run,requestId:id,model:"m",maxOutputTokens:10,
   chat:{messages:[{role:"user",content:"fixture"}]}});
  k.store.startModelCall(config.run,id);
  assert.equal(k.store.finishModelCall(config.run,id,{result:JSON.stringify({choices:[{message:{role:"assistant",content:"first answer"}}]})}),true);
  return [answer];
 },verifier:async({config,token,verified})=>{
  const old=k.store.readModelCall(token,config.run,id);
  assert.equal(old.state,"expired");assert.equal(old.result,null);checked=true;return [verified];
 }});
 assert.equal((await finish(k)).outcome,"reported");assert.equal(checked,true);
 assert.equal(k.s.sent[0].report,EXPECTED);
});

test("first-pass unsure needs no paid check",async t=>{
 withGrant(t);
 const k=setup(t,{worker:async({answer})=>[{...answer,verdict:"unsure",basis:"needs_callers",quote:"",cites:[]}]});
 assert.equal((await finish(k)).outcome,"reported");assert.equal(k.events.length,1);
 assert.match(k.s.sent[0].report,/^F1 unsure needs_callers /);
});

const boot=k=>k.make().reconcile();
test("a lost answer is asked again with the same text, across a restart, and never by a second run",async t=>{
 withGrant(t);const k=setup(t);k.s.answer="lost";
 assert.equal((await finish(k)).outcome,"failed");
 const run=k.events[0].run;
 assert.equal(k.store.getReport(run).state,"pending");assert.equal(k.s.releases,0);
 assert.throws(()=>k.store.saveReport(run,"F1 other"),/conflict/);
 assert.equal(k.store.canReleaseClaim(30,1),false);
 k.reopen();
 assert.deepEqual(await boot(k),{released:true,code:"report_accepted"});
 assert.deepEqual(k.s.sent.map(x=>x.report),[EXPECTED,EXPECTED]);assert.deepEqual(k.s.sent[0].claim.nonce,k.s.sent[1].claim.nonce);
 assert.equal(k.events.length,2);assert.equal(k.store.getReport(run).state,"accepted");assert.equal(k.store.dispatchRecovery(),undefined);
});
test("while Sesh cannot be reached, or refuses a live claim, the report is kept",async t=>{
 withGrant(t);
 for(const [answer,code] of [["down","report_unconfirmed"],["refused","report_refused"]]){
  const k=setup(t);k.s.answer=answer;await finish(k);k.reopen();
  assert.deepEqual(await boot(k),{released:false,code});
  assert.equal(k.store.getReport(k.events[0].run).state,"pending");assert.equal(k.s.releases,0);
  k.s.answer="yes";assert.equal((await boot(k)).code,"report_accepted");
 }
});
test("a refused report is given up only when the ticket moved on",async t=>{
 withGrant(t);
 for(const [status,revision,code] of [["open",1,"report_refused"],["ready",2,"report_refused"],["ready",1,"claim_unresolved"]]){
  const k=setup(t);k.s.answer="refused";await finish(k);k.reopen();
  k.s.status=status;k.s.revision=revision;
  const r=await boot(k);assert.equal(r.code,code);
  assert.equal(k.store.getReport(k.events[0].run).state,code==="report_refused"?"refused":"pending");
  assert.equal(k.store.dispatchRecovery()===undefined,code==="report_refused");
 }
});
test("a refused report whose claim expired is given up, and the claim given back",async t=>{
 withGrant(t);const k=setup(t);k.s.answer="refused";await finish(k);
 const run=k.events[0].run;k.reopen();
 const {reconcileReport,reconcileDispatchLock}=await import("./reconcile.mjs");
 const args={store:k.store,client:k.client,log:()=>{},now:()=>k.store.get(run).expires_at+1};
 assert.equal(await reconcileReport(args),undefined);
 assert.equal(k.store.getReport(run).state,"refused");
 assert.deepEqual(await reconcileDispatchLock(args),{released:true,code:"claim_fenced"});assert.equal(k.s.releases,1);
});
test("an answer that arrived before a crash frees the lock without asking again",async t=>{
 withGrant(t);const k=setup(t);k.s.answer="down";await finish(k);
 k.store.acceptReport(k.events[0].run);k.reopen();const sent=k.s.sent.length;
 assert.deepEqual(await boot(k),{released:true,code:"report_accepted"});assert.equal(k.s.sent.length,sent);
});

test("the report runtime never holds the write token, and refuses any other scope or envelope",async()=>{
 const env={SYMPHONY_RUNTIME_VERCEL_TOKEN:"v".repeat(20),SYMPHONY_RUNTIME_VERCEL_TEAM_ID:"team",SYMPHONY_RUNTIME_VERCEL_PROJECT_ID:"proj",SYMPHONY_RUNTIME_SNAPSHOT_ID:"snap_1",
  SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN:"w".repeat(20),SYMPHONY_RUNTIME_GITHUB_READ_TOKEN:"r".repeat(20),SYMPHONY_RUNTIME_BROKER_MODELS:"m",SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS:"8192",
  SYMPHONY_RUNTIME_TOTAL_UNITS:"1000",SYMPHONY_RUNTIME_READS:"5",SYMPHONY_RUNTIME_CALLS:"5",SYMPHONY_RUNTIME_SPEND_MICRODOLLARS:"1001"};
 assert.equal(parseRuntime(env).reportSpend,500);
 assert.equal(parseRuntime({...env,[REPORT_SPEND_KEY]:"7"}).reportSpend,7);
 for(const bad of ["1002","0","x",""])assert.throws(()=>parseRuntime({...env,[REPORT_SPEND_KEY]:bad}),{code:"invalid_runtime_config"});
 const sent=[];
 const seam=createRuntimeSeam({env,loadSandbox:async()=>({create:async()=>{}}),fetcher:async(url,init)=>{sent.push(JSON.stringify([String(url),init]));throw Error("offline");}});
 const runtime=await seam.buildReport(scopeOf());
 assert.deepEqual(Object.keys(runtime).sort(),["broker","create","launch","limits","readSource","spend"]);
 await assert.rejects(runtime.readSource("a.py"));
 assert.ok(sent.length);assert.equal(sent.join().includes("w".repeat(20)),false);
 for(const bad of [{effect:undefined},{readMode:undefined},{newFiles:["n.py"]},{files:[]}])await assert.rejects(seam.buildReport(scopeOf(bad)),{code:"runtime_scope_invalid"});
 await assert.rejects(seam.build(scopeOf()),{code:"runtime_scope_invalid"});
 const good={broker:policy().brokerOrigin,run:"sesh-"+"1".repeat(64),repo:repo.name,commit:repo.commit,task:"q",files:["a.py"],readMode:"repository",report:{rows:[{path:"a.py"}],words:{}}};
 for(const bad of [{newFiles:[]},{repairRounds:1},{proposalJournal:true},{commit:"b".repeat(40)},{files:["b.py"]},{readMode:undefined},{report:undefined},{report:{rows:[{path:"b.py"}]}}])
  await assert.rejects(runtime.launch({}, {config:{...good,...bad},token:"t"}),/outside admitted scope/);
});
test("a lease too short to check and send the report starts nothing",async t=>{
 withGrant(t);const k=setup(t,{lease:150000});
 assert.equal((await finish(k)).outcome,"failed");assert.deepEqual(k.events,[]);
 const now=Date.now(),claim={service:"symphony",id:1,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+170000).toISOString()};
 assert.ok(planRun(claim,repo,now,{reserve:120000}).timeout<=20000);
});
