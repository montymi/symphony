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
