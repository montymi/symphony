import {createHash} from "node:crypto";
import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createUi,isUiPath} from "./ui-server.mjs";
const token="a".repeat(64),RUN="sesh-"+"b".repeat(64);
const store={listRuns:()=>[{name:RUN}],getRun:n=>n===RUN?{name:RUN,ticket_id:"30",revision:5,state:"running",updated_at:1,expires_at:2}:undefined,
 traceEvents:(n,a,l)=>[{seq:a+1,at:1,kind:"x",data:{}}],traceReasoning:(n,s)=>n===RUN&&s===7?"# thought\nall of it":undefined,usageForRun:()=>({calls:[],totals:{calls:0}})};
const call=(ui,url,{method="GET",auth=`Bearer ${token}`,headers={}}={})=>{
 const res={h:{},writeHead(s,h){this.s=s;this.h=h;},end(b){this.b=b;},headersSent:false};
 ui({url,method,headers:auth===null?headers:{...headers,authorization:auth}},res);return res;};
const issuer="https://styx.example";
const projected=(visibility,viewer={})=>({
 "x-symphony-run-visibility":visibility,
 "x-symphony-viewer":Buffer.from(JSON.stringify({issuer,subject:"alice",admin:true,...viewer})).toString("base64url")
});
for(const visibility of ["shared","per-initiator"]){
 test(`only projected admins see global release status in ${visibility} mode`,()=>{
  let reads=0;
  const release={open_run:false,dispatch_locked:true,draining:false,idle:false};
  const source={...store,canViewRun:()=>true,unassignedRunCount:()=>1,runOwner:()=>undefined,
   listRuns:(n,v)=>v&&!v.admin?[]:[{name:RUN}],
   releaseStatus(){reads++;return {...release,owner:"private"};}};
  const ui=createUi({store:source,token,visibility,issuer});
  const headers=projected(visibility);
  assert.equal(call(ui,"/ui/api/runs",{auth:null,headers}).s,401);
  for(const bad of [{...headers,"x-symphony-viewer":"invalid"},projected(visibility,{issuer:"https://other.example"}),
   projected(visibility,{admin:"true"}),{"x-symphony-run-visibility":visibility}]){
   const r=call(ui,"/ui/api/runs",{headers:bad});
   assert.equal(r.s,visibility==="shared"?200:401);
   assert.equal("release" in JSON.parse(r.b),false);
  }
  const player=JSON.parse(call(ui,"/ui/api/runs",{headers:projected(visibility,{admin:false})}).b);
  assert.equal("release" in player,false);
  assert.equal(player.runs.length,visibility==="shared"?1:0);
  assert.equal("release" in JSON.parse(call(ui,`/ui/api/runs/${RUN}`,{headers}).b),false);
  assert.equal(reads,0);
  const admin=JSON.parse(call(ui,"/ui/api/runs",{headers}).b);
  assert.equal(admin.review,visibility==="per-initiator");
  assert.equal(admin.legacy_unassigned,admin.review?1:undefined);
  assert.deepEqual(admin.release,release);
  assert.equal(reads,1);
 });
}
test("legacy shared reads and unconfigured issuers cannot expose the release snapshot",()=>{
 const source={...store,releaseStatus:()=>({open_run:false,dispatch_locked:false,draining:false,idle:true})};
 const headers=projected("shared");
 const ui=createUi({store:source,token,issuer});
 assert.equal("release" in JSON.parse(call(ui,"/ui/api/runs",{headers:{"x-symphony-viewer":headers["x-symphony-viewer"]}}).b),false);
 assert.equal("release" in JSON.parse(call(createUi({store:source,token}),"/ui/api/runs",{headers}).b),false);
 assert.equal(call(ui,"/ui/api/runs",{headers:projected("per-initiator")}).s,503);
});
test("missing, failed or inconsistent status leaves the list available without an idle signal",()=>{
 for(const releaseStatus of [undefined,()=>{throw Error("unavailable")},()=>({open_run:0,dispatch_locked:0,draining:false,idle:true}),
   ()=>({open_run:false,dispatch_locked:true,draining:false,idle:true}),()=>({open_run:false,dispatch_locked:false,idle:true}),
   ()=>({open_run:false,dispatch_locked:false,draining:true,idle:true})]){
  const ui=createUi({store:{...store,releaseStatus},token,issuer});
  const r=call(ui,"/ui/api/runs",{headers:projected("shared")});
  assert.equal(r.s,200);
  assert.equal("release" in JSON.parse(r.b),false);
 }
});
test("the API refuses without the token, whatever the path",()=>{
 const ui=createUi({store,token});
 for(const a of [null,"Bearer "+"c".repeat(64),"Bearer short","Basic x"])assert.equal(call(ui,"/ui/api/runs",{auth:a}).s,401);
 assert.equal(call(ui,"/ui/api/runs",{method:"POST"}).s,405);
});
test("lists runs, one run, its usage and its events; refuses every other shape",()=>{
 const ui=createUi({store,token});
 assert.equal(call(ui,"/ui/api/runs").s,200);
 assert.equal(call(ui,`/ui/api/runs/${RUN}`).s,200);
 assert.equal(call(ui,`/ui/api/runs/${RUN}/usage`).s,200);
 assert.equal(JSON.parse(call(ui,`/ui/api/runs/${RUN}/events?after=3`).b).last,4);
 for(const u of [`/ui/api/runs/sesh-${"d".repeat(64)}`,`/ui/api/runs/${RUN}/x`,`/ui/api/runs/${RUN}/events?limit=0`,`/ui/api/runs/${RUN}/events?after=-1`,"/ui/api/runs?x=1","/ui/api/other"])
  assert.notEqual(call(ui,u).s,200,u);
});
test("a bad token configuration is refused, and only /ui/api paths are the viewer's",()=>{
 assert.throws(()=>createUi({store,token:"x"}));
 assert.equal(isUiPath("/ui/api/runs"),true);assert.equal(isUiPath("/ui"),false);assert.equal(isUiPath("/v1/operation"),false);
});
test("one call's complete reasoning is served by event number, and only that",()=>{
 const ui=createUi({store,token});
 const r=call(ui,`/ui/api/runs/${RUN}/events/7/reasoning`);
 assert.equal(r.s,200);assert.deepEqual(JSON.parse(r.b),{seq:7,text:"# thought\nall of it"});
 for(const u of [`/ui/api/runs/${RUN}/events/8/reasoning`,`/ui/api/runs/sesh-${"d".repeat(64)}/events/7/reasoning`,`/ui/api/runs/${RUN}/events/0/reasoning`,
   `/ui/api/runs/${RUN}/events/x/reasoning`,`/ui/api/runs/${RUN}/events/1234567890/reasoning`,`/ui/api/runs/${RUN}/events/7/reasoning/more`,`/ui/api/runs/${RUN}/events/7/reasoning?x=1`])
  assert.notEqual(call(ui,u).s,200,u);
 assert.equal(call(ui,`/ui/api/runs/${RUN}/events/7/reasoning`,{auth:null}).s,401);
 assert.equal(call(ui,`/ui/api/runs/${RUN}/events/7/reasoning`,{method:"POST"}).s,405);
});

const QA_BASE="c".repeat(40),QA_HEAD="d".repeat(40),QA_BT="e".repeat(40),QA_TREE="f".repeat(40);
const qaRun={...store.getRun(RUN),ticket_id:30,repo:"montymi/sesh",commit_sha:QA_BASE};
const check=(on,outcome="passed")=>({name:"unit",on,outcome,durationMs:outcome==="not_run"?0:500,
 commit:outcome==="not_run"?null:on==="base"?QA_BASE:QA_HEAD,tree:outcome==="not_run"?null:on==="base"?QA_BT:QA_TREE});
const receipt=(checks=[check("base"),check("candidate")])=>({version:1,run:RUN,repo:qaRun.repo,ticketId:30,revision:5,base:QA_BASE,baseTree:QA_BT,
 tree:QA_TREE,head:QA_HEAD,configHash:"1".repeat(64),startedAt:1,finishedAt:2000,cleanup:"stopped",checks});
const record=r=>({id:createHash("sha256").update(JSON.stringify(r)).digest("hex"),receipt:r,secret:"not public"});
const qa=(value,overrides={})=>createUi({store:{...store,getRun:()=>qaRun,getValidationReceipt:()=>value,...overrides},token});
const readQa=ui=>JSON.parse(call(ui,`/ui/api/runs/${RUN}`).b).validation;
test("QA projects only recorded operational evidence, never reviewer or requirement claims",()=>{
 const v=readQa(qa(record(receipt())));
 assert.equal(v.status,"passed");assert.equal(v.head,QA_HEAD);assert.equal(v.base,QA_BASE);
 assert.deepEqual(v.checks,[{name:"unit",on:"base",outcome:"passed",durationMs:500},{name:"unit",on:"candidate",outcome:"passed",durationMs:500}]);
 assert.equal("secret" in v,false);assert.equal("review" in v,false);
 for(const checks of [[check("base","failed"),check("candidate","not_run")],[check("base"),check("candidate","failed")]])
  assert.equal(readQa(qa(record(receipt(checks)))).status,"failed");
 assert.equal(readQa(qa(record(receipt([check("base"),check("candidate","not_run")])))).status,"incomplete");
 assert.equal(readQa(qa(record({...receipt(),cleanup:"unconfirmed"}))).status,"incomplete");
 assert.deepEqual(readQa(qa(undefined)),{status:"unrecorded"});
});
test("QA refuses tampered, cross-revision, stale-base, malformed or untrusted fields without disrupting the run",()=>{
 for(const invalid of [
  {...record(receipt()),id:"0".repeat(64)}, record({...receipt(),revision:6}),record({...receipt(),base:"0".repeat(40)}),
  record({...receipt(),run:"other"}),record({...receipt(),repo:"other/repo"}),record({...receipt(),privateNotes:"hidden"}),
  record(receipt([check("base"),{...check("candidate"),commit:QA_BASE}])),record(receipt([])),
  record(receipt([check("base"),{...check("candidate"),name:"<secret>"}])),
  record(receipt([check("base"),{...check("candidate"),output:"private stdout"}]))
 ]) assert.deepEqual(readQa(qa(invalid)),{status:"unavailable"});
 assert.deepEqual(readQa(qa(null,{getValidationReceipt(){throw Error("private failure")}})),{status:"unavailable"});
});
const readRounds=ui=>JSON.parse(call(ui,`/ui/api/runs/${RUN}`).b).rounds;
test("in-run check rounds are projected under the same rules as the final receipt, one damaged round never hides the others",()=>{
 const round=(n,r)=>({round:n,at:1000+n,...record(r)});
 const good=round(1,receipt([check("base"),check("candidate","failed")])),later=round(2,receipt());
 const out=readRounds(qa(undefined,{validationRounds:()=>[good,later,round(3,{...receipt(),privateNotes:"hidden"})]}));
 assert.deepEqual(out.map(r=>[r.round,r.status]),[[1,"failed"],[2,"passed"],[3,"unavailable"]]);
 assert.equal(out[0].head,QA_HEAD);assert.equal("secret" in out[0],false);assert.equal(out[0].at,1001);
 assert.deepEqual(readRounds(qa(undefined)),[]);
 assert.deepEqual(readRounds(qa(undefined,{validationRounds(){throw Error("private failure")}})),[]);
 assert.equal(readRounds(qa(undefined,{validationRounds:()=>Array.from({length:30},(_,i)=>later)})).length,10);
});
test("QA is read only and receipt access happens after run visibility authorization",()=>{
 let reads=0;
 const ui=createUi({store:{...store,getRun:()=>qaRun,canViewRun:(n,v)=>v.subject==="alice",
  unassignedRunCount:()=>0,runOwner:()=>({}),getValidationReceipt(){reads++;return record(receipt())}},
  token,visibility:"per-initiator",issuer});
 const path=`/ui/api/runs/${RUN}`;
 assert.equal(call(ui,path,{headers:projected("per-initiator",{subject:"bob",admin:false})}).s,404);
 assert.equal(call(ui,path,{method:"POST",headers:projected("per-initiator")}).s,405);
 assert.equal(call(ui,path,{auth:null,headers:projected("per-initiator")}).s,401);
 assert.equal(reads,0);
 assert.equal(JSON.parse(call(ui,path,{headers:projected("per-initiator")}).b).validation.status,"passed");
 assert.equal(reads,1);
});

test("revision 18 shape preserves failed candidate backend and both unexecuted frontend steps",()=>{
 const names=["py-install","py-test-backend","js-install","js-test-frontend"];
 const checks=["base","candidate"].flatMap(on=>names.map((name,i)=>{
  const outcome=on==="base"||!i?"passed":i===1?"failed":"not_run";
  return {...check(on,outcome),name,...(outcome==="failed"?{durationMs:197600}:{})};
 }));
 const v=readQa(qa(record({...receipt(checks),finishedAt:205000})));
 assert.equal(v.status,"failed");
 assert.deepEqual(v.checks.map(c=>c.outcome),["passed","passed","passed","passed","passed","failed","not_run","not_run"]);
 assert.equal(v.checks[5].durationMs,197600);
});

test("authority projection reads only after the existing per-run visibility check",()=>{
 let reads=0;
 const run={...qaRun,claim_id:8};
 const pre={ticket_id:30,revision:5,repo:run.repo,commit_sha:run.commit_sha,text_hash:"sha256:"+"a".repeat(64),
  admission_digest:"d".repeat(64),evidence:JSON.stringify({fileScopeHash:"e".repeat(64),subject:"private-initiator"}),
  created_at:0,nonce:"private-nonce"};
 const ui=createUi({store:{...store,getRun:()=>run,canViewRun:(n,v)=>v.subject==="alice",runOwner:()=>({}),unassignedRunCount:()=>0,
  getPreclaim(){reads++;return pre;},getDeliveryIntent(){reads++;},getDelivery(){reads++;}},
  token,visibility:"per-initiator",issuer});
 const path=`/ui/api/runs/${RUN}`,headers=projected("per-initiator",{admin:false});
 assert.equal(call(ui,path,{headers:projected("per-initiator",{subject:"bob",admin:false})}).s,404);
 assert.equal(call(ui,path,{method:"POST",headers}).s,405);
 assert.equal(call(ui,path,{auth:null,headers}).s,401);
 assert.equal(reads,0);
 const response=call(ui,path,{headers}),body=JSON.parse(response.b);
 assert.equal(response.s,200);assert.equal(reads,3);
 assert.equal(body.authority.status,"partial");assert.equal(body.authority.approval.revision,5);
 assert.equal(body.authority.admission.signatureProfile,"unrecorded");
 assert.equal(response.b.includes("private-initiator"),false);assert.equal(response.b.includes("private-nonce"),false);
});

test("unavailable authority records do not hide the run or its validation receipt",()=>{
 const ui=qa(record(receipt()),{getRun:()=>({...qaRun,claim_id:8}),getPreclaim(){throw Error("private failure");}});
 const response=call(ui,`/ui/api/runs/${RUN}`),body=JSON.parse(response.b);
 assert.equal(response.s,200);assert.equal(body.run.name,RUN);assert.equal(body.validation.status,"passed");
 assert.equal(body.authority.status,"unavailable");assert.equal(response.b.includes("private failure"),false);
});
