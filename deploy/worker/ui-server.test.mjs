import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createUi,isUiPath} from "./ui-server.mjs";
const token="a".repeat(64),RUN="sesh-"+"b".repeat(64);
const store={listRuns:()=>[{name:RUN}],getRun:n=>n===RUN?{name:RUN,ticket_id:"30",revision:5,state:"running",updated_at:1,expires_at:2}:undefined,
 traceEvents:(n,a,l)=>[{seq:a+1,at:1,kind:"x",data:{}}],usageForRun:()=>({calls:[],totals:{calls:0}})};
const call=(ui,url,{method="GET",auth=`Bearer ${token}`}={})=>{
 const res={h:{},writeHead(s,h){this.s=s;this.h=h;},end(b){this.b=b;},headersSent:false};
 ui({url,method,headers:auth===null?{}:{authorization:auth}},res);return res;};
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
