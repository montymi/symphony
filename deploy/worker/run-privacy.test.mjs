import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {createUi,parseRunVisibility} from "./ui-server.mjs";

const token="a".repeat(64),issuer="https://styx.example";
const alice={issuer,subject:"alice",admin:false},bob={issuer,subject:"bob",admin:false};
const principal=viewer=>Buffer.from(JSON.stringify(viewer)).toString("base64url");
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),"run-privacy-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path),id=0;
 const now=Date.now();
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 function reserve(owner,at=now){
  id++;
  const claim={service:"symphony",id,claim_id:id,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),
   nonce:id.toString(16).padStart(32,"0"),expires_at:new Date(now+300000).toISOString()};
  const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},at);
  store.reserve(plan,claim,at,owner);
  return {name:plan.name,plan,claim,at};
 }
 return {get store(){return store;},reserve,reopen(){store.close();store=openRunStore(path);}};
}
function call(ui,url,{viewer=alice,mode="per-initiator",headers={}}={}){
 const res={h:{},headersSent:false,setHeader(k,v){this.h[k]=v;},writeHead(s,h){this.s=s;Object.assign(this.h,h);},end(b){this.b=b;}};
 ui({url,method:"GET",headers:{authorization:`Bearer ${token}`,
  ...(mode===undefined?{}:{"x-symphony-run-visibility":mode}),
  ...(viewer===undefined?{}:{"x-symphony-viewer":principal(viewer)}),...headers}},res);
 return {...res,body:JSON.parse(res.b)};
}

test("ownership is atomic, immutable, and preserved across restart without assigning legacy runs",t=>{
 const f=fixture(t),legacy=f.reserve(),owned=f.reserve(alice);
 assert.equal(f.store.runOwner(legacy.name),undefined);
 assert.deepEqual({...f.store.runOwner(owned.name)},{issuer,subject:"alice"});
 assert.throws(()=>f.store.reserve(owned.plan,owned.claim,owned.at,bob));
 assert.deepEqual({...f.store.runOwner(owned.name)},{issuer,subject:"alice"});
 f.reopen();
 assert.equal(f.store.runOwner(legacy.name),undefined);
 assert.deepEqual({...f.store.runOwner(owned.name)},{issuer,subject:"alice"});
 assert.equal(f.store.unassignedRunCount(),1);
 assert.equal(f.store.canViewRun(owned.name,{...alice,issuer:"https://other.example"}),false);
 assert.equal(f.store.canViewRun(legacy.name,alice),false);
 const badClaim={...owned.claim,id:99,claim_id:99},badPlan=planRun(badClaim,owned.plan.repo,owned.at);
 assert.throws(()=>f.store.reserve(badPlan,badClaim,owned.at,{issuer,subject:""}),/invalid reservation/);
 assert.equal(f.store.hasRun(99,1),false);
});

test("private lists filter before the limit and every per-run read applies the same owner check",t=>{
 const f=fixture(t),owned=f.reserve(alice),foreign=f.reserve(bob),legacy=f.reserve();
 for(let n=0;n<35;n++)f.reserve(bob,Date.now()+n+1);
 f.store.recordTrace(owned.name,"private",{message:"alice trace"});
 f.store.recordTrace(foreign.name,"private",{message:"bob trace"});
 const ui=createUi({store:f.store,token,visibility:"per-initiator",issuer});
 const list=call(ui,"/ui/api/runs");
 assert.equal(list.s,200);
 assert.equal(list.h["x-symphony-run-visibility"],"per-initiator");
 assert.deepEqual(list.body.runs.map(r=>r.name),[owned.name]);
 assert.equal(list.body.visibility,"per-initiator");
 assert.equal(list.body.review,false);
 assert.equal("legacy_unassigned" in list.body,false);
 for(const tail of ["","/events","/usage"]){
  assert.equal(call(ui,`/ui/api/runs/${owned.name}${tail}`).s,200);
  for(const name of [foreign.name,legacy.name,"sesh-"+"0".repeat(64)]){
   const denied=call(ui,`/ui/api/runs/${name}${tail}`);
   assert.equal(denied.s,404);
   assert.deepEqual(denied.body,{error:"not found"});
  }
 }
 assert.equal(call(ui,`/ui/api/runs/${owned.name}/events`).body.events[0].data.message,"alice trace");
 assert.equal(f.store.listRuns(30,{...alice,issuer:"https://other.example"}).length,0);
});

test("verified app admin review includes preserved unknown-owner history without disclosing identity IDs",t=>{
 const f=fixture(t),legacy=f.reserve(),owned=f.reserve(bob);
 const ui=createUi({store:f.store,token,visibility:"per-initiator",issuer}),viewer={...alice,admin:true};
 const list=call(ui,"/ui/api/runs",{viewer});
 assert.equal(list.body.runs.length,2);
 assert.equal(list.body.review,true);
 assert.equal(list.body.legacy_unassigned,1);
 for(const [run,ownership] of [[legacy,"legacy-unassigned"],[owned,"assigned"]]){
  const detail=call(ui,`/ui/api/runs/${run.name}`,{viewer});
  assert.equal(detail.s,200);
  assert.equal(detail.body.run.ownership,ownership);
  assert.equal("issuer" in detail.body.run,false);
  assert.equal("subject" in detail.body.run,false);
 }
});

test("shared remains the default; a visibility mismatch refuses before any store read",t=>{
 const f=fixture(t);f.reserve(alice);f.reserve(bob);f.reserve();
 const ui=createUi({store:f.store,token});
 const list=call(ui,"/ui/api/runs",{viewer:undefined,mode:"shared"});
 assert.equal(list.s,200);assert.equal(list.body.runs.length,3);
 assert.equal(list.body.visibility,"shared");assert.equal(list.body.review,false);
 assert.equal("legacy_unassigned" in list.body,false);
 assert.equal(call(ui,"/ui/api/runs").s,503);
 const privateUi=createUi({store:f.store,token,visibility:"per-initiator",issuer});
 assert.equal(call(privateUi,"/ui/api/runs",{mode:"shared"}).s,503);
 assert.equal(call(privateUi,"/ui/api/runs",{headers:{"x-symphony-run-visibility":undefined}}).s,503);
});

test("private reads reject missing, malformed or foreign-authority principals before consulting data",()=>{
 const store={listRuns(){assert.fail("must not list");},canViewRun(){assert.fail("must not look");},
  runOwner(){assert.fail("must not read owner");},unassignedRunCount(){assert.fail("must not count");}};
 const ui=createUi({store,token,visibility:"per-initiator",issuer});
 for(const header of [undefined,"", "!",principal({}),principal({...alice,extra:true}),principal({...alice,admin:"true"}),
  principal({...alice,issuer:"https://other.example"}),principal({...alice,subject:""}),principal({...alice,subject:"a".repeat(201)}),
  principal({...alice,subject:"x\ny"}),Buffer.from([0xff]).toString("base64url")]){
  assert.equal(call(ui,"/ui/api/runs",{headers:{"x-symphony-viewer":header}}).s,401);
 }
});

test("visibility values are exact and private mode needs a trusted issuer",()=>{
 assert.equal(parseRunVisibility(undefined),"shared");
 for(const value of ["shared","per-initiator"])assert.equal(parseRunVisibility(value),value);
 for(const value of [null,"","private","SHARED"," shared",false,[]])assert.throws(()=>parseRunVisibility(value),/invalid run visibility/);
 assert.throws(()=>createUi({store:{listRuns(){}},token,visibility:"per-initiator"}),/invalid private run viewer/);
});

test("invalid visibility refuses controller startup before opening its persistent store",()=>{
 const entry=fileURLToPath(new URL("./controller-server.mjs",import.meta.url));
 for(const value of ["","invalid"]){
  const started=spawnSync(process.execPath,[entry],{encoding:"utf8",env:{SYMPHONY_RUN_VISIBILITY:value},timeout:10000});
  assert.equal(started.status,1);
  assert.match(started.stderr,/invalid run visibility: use shared or per-initiator/);
  assert.equal(started.stdout,"");
  assert.doesNotMatch(started.stderr,/private store|EACCES|BROKER_LISTENING/);
 }
});
