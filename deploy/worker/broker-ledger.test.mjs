import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {brokerHandler,createBrokerServer} from "./broker-http.mjs";
import {Readable} from "node:stream";
import {DatabaseSync} from "node:sqlite";
function setup(t,totalUnits=20,scope={}){
 const dir=mkdtempSync(join(tmpdir(),"broker-")),path=join(dir,"runs.sqlite");
 const store=openRunStore(path),now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
 const token=store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits,reads:2,calls:2,...scope},now);
 const read={runId:plan.name,kind:"repo.read",repo:plan.repo.name,commit:plan.repo.commit,path:"a.txt",requestId:"1".repeat(32)};
 const model={runId:plan.name,kind:"model.infer",model:"test",input:"12345",maxOutputTokens:10,requestId:"2".repeat(32)};
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {store,token,read,model,plan,now,path};
}
test("wrong token and cross-run rejected; replay and budgets persist across handles",t=>{
 const {store,token,read,model,now,path}=setup(t);
 assert.throws(()=>store.authorizeBroker("0".repeat(64),read,now));
 assert.throws(()=>store.authorizeBroker(token,{...read,runId:"other"},now));
 assert.equal(store.authorizeBroker(token,model,now).reservedUnits,15);
 const other=openRunStore(path);
 try{
  assert.throws(()=>other.authorizeBroker(token,model,now));
  assert.throws(()=>other.authorizeBroker(token,{...model,requestId:"3".repeat(32)},now));
  assert.equal(other.authorizeBroker(token,read,now).path,"a.txt");
  assert.throws(()=>store.authorizeBroker(token,read,now));
  store.authorizeBroker(token,{...read,requestId:"4".repeat(32)},now);
  assert.throws(()=>other.authorizeBroker(token,{...read,requestId:"5".repeat(32)},now));
 }finally{other.close();}
});
test("expiry, state and revocation deny access",t=>{
 const {store,token,read,plan,now}=setup(t);
 assert.throws(()=>store.authorizeBroker(token,read,plan.expiresAt-30000));
 store.revokeBroker(plan.name);
 assert.throws(()=>store.authorizeBroker(token,read,now));
 assert.throws(()=>store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits:20,reads:2,calls:2},now));
});
test("stopping disables broker even without explicit revocation",t=>{
 const {store,token,read,plan,now}=setup(t);
 store.mark("stopping",plan.name,"running",now);
 assert.throws(()=>store.authorizeBroker(token,read,now));
});
async function call(handler,token,body,url="/v1/operation"){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);
 Object.assign(req,{method:"POST",url,headers:{authorization:"Bearer "+token,"content-type":"application/json"}});
 const res={headersSent:false,writeHead(status){this.status=status;this.headersSent=true;},end(body){this.body=JSON.parse(body);}};
 await handler(req,res);return res;
}
test("HTTP handler invokes only authorized provider and does not replay failures",async t=>{
 const {store,token,read,model}=setup(t);let count=0;
 const handler=brokerHandler({store,readFile:async op=>{count++;assert.equal(op.path,"a.txt");return "contents";},infer:async()=>{count++;throw Error("secret provider error");}});
 assert.equal((await call(handler,"0".repeat(64),read)).status,403);
 assert.equal((await call(handler,token,read)).body.result,"contents");
 assert.equal((await call(handler,token,model)).status,502);
 assert.equal((await call(handler,token,model)).status,403);
 assert.equal(count,2);
 assert.throws(()=>createBrokerServer({},{}));
});

test("monetary reservations are durable, unique and bounded",t=>{
 const {store,token,model,plan,now,path}=setup(t);
 store.grantSpend(plan.name,100,now);
 const op=store.authorizeBroker(token,model,now);
 store.reserveSpend(op,80,now);
 const other=openRunStore(path);
 try{
  assert.throws(()=>other.reserveSpend(op,1,now));
  const next=store.authorizeBroker(token,{...model,input:"",maxOutputTokens:5,requestId:"9".repeat(32)},now);
  assert.throws(()=>other.reserveSpend(next,21,now));
  other.reserveSpend(next,20,now);
  assert.throws(()=>other.grantSpend(plan.name,100,now));
 }finally{other.close();}
});

test("structured chat charges full serialized message and tool schema budget",t=>{
 const {store,token,model,now}=setup(t,400);
 const {input,...base}=model;
 const chat={messages:[{role:"user",content:"hello"}],tools:[{type:"function",function:{name:"read",parameters:{type:"object"}}}]};
 const op=store.authorizeBroker(token,{...base,chat},now);
 assert.deepEqual(op.chat,chat);
 assert.equal(op.reservedUnits,Buffer.byteLength(JSON.stringify(chat))+10);
 assert.throws(()=>store.authorizeBroker(token,{...base,chat,input,requestId:"7".repeat(32)},now));
 assert.throws(()=>store.authorizeBroker(token,{...base,chat:{messages:[{role:"user",content:"x".repeat(400)}]},requestId:"8".repeat(32)},now));
});

test("run-bound OpenAI endpoint preserves completion and refuses unsupported requests",async t=>{
 const {store,token,plan}=setup(t,400);
 const url="/runs/"+plan.name+"/v1/chat/completions";
 const body={model:"test",messages:[{role:"user",content:"hello"}],max_tokens:10,stream:false};
 let count=0;
 const completion={id:"test",model:"test",object:"chat.completion",choices:[{message:{role:"assistant",content:"hello"},finish_reason:"stop",index:0}]};
 const handler=brokerHandler({store,readFile:async()=>assert.fail("not a read"),infer:async op=>{count++;assert.equal(op.runId,plan.name);assert.deepEqual(op.chat.messages,body.messages);return JSON.stringify(completion);}});
 assert.equal((await call(handler,"0".repeat(64),body,url)).status,403);
 assert.equal((await call(handler,token,{...body,stream:true},url)).status,403);
 assert.equal((await call(handler,token,{...body,model:"other"},url)).status,403);
 assert.equal((await call(handler,token,{...body,max_tokens:11},url)).status,403);
 assert.equal((await call(handler,token,{...body,base_url:"https://example.com"},url)).status,403);
 assert.equal((await call(handler,token,body,"/runs/sesh-"+"a".repeat(64)+"/v1/chat/completions")).status,403);
 assert.equal((await call(handler,token,{...body,max_completion_tokens:10},url)).status,403);
 const {max_tokens,...rest}=body;
 assert.equal((await call(handler,token,{...rest,max_completion_tokens:11},url)).status,403);
 assert.deepEqual((await call(handler,token,body,url)).body,completion);
 assert.deepEqual((await call(handler,token,{...rest,max_completion_tokens:10},url)).body,completion);
 assert.equal((await call(handler,token,body,url)).status,403);
 assert.equal(count,2);
});

// The public side takes megabytes, so a stranger holding any 64-hex string must not get a byte buffered.
const probe=(handler,token,path)=>new Promise(resolve=>{
 const req=Readable.from([]);req.method="POST";req.url=path;req.headers=token===null?{}:{authorization:"Bearer "+token};
 const res={writeHead(s){this.s=s;},end(){resolve(this.s);},headersSent:false};handler(req,res);
});
test("the token is checked before any body is read, for this run only",async t=>{
 const {store,token,plan}=setup(t);
 assert.equal(store.grantKnown(token),true);
 assert.equal(store.grantKnown(token,plan.name),true);
 assert.equal(store.grantKnown(token,"sesh-"+"0".repeat(64)),false);
 assert.equal(store.grantKnown("0".repeat(64)),false);
 assert.equal(store.grantKnown("short"),false);
 assert.equal(store.grantKnown(token,"nope"),false);
 const handler=brokerHandler({store,readFile:async()=>assert.fail("no read"),infer:async()=>assert.fail("no infer")});
 const chat="/runs/"+plan.name+"/v1/chat/completions";
 assert.equal(await probe(handler,token,"/v1/operation/probe"),204);
 assert.equal(await probe(handler,token,chat+"/probe"),204);
 assert.equal(await probe(handler,"0".repeat(64),chat+"/probe"),403);
 assert.equal(await probe(handler,token,"/runs/sesh-"+"0".repeat(64)+"/v1/chat/completions/probe"),403);
 assert.equal(await probe(handler,null,"/v1/operation/probe"),403);
 // an unknown token is refused before the body stream is touched
 let touched=false;
 const req=new Readable({read(){touched=true;this.push(null);}});req.method="POST";req.url="/v1/operation";
 req.headers={authorization:"Bearer "+"0".repeat(64),"content-type":"application/json"};
 const status=await new Promise(resolve=>{const res={writeHead(s){this.s=s;},end(){resolve(this.s);},headersSent:false};handler(req,res);});
 assert.equal(status,403);assert.equal(touched,false);
});

// Rev 6 of #30 died before its first call: the operator limit had been raised to 131072 and the store still refused
// any grant above 100000. The largest value the operator can set must be a grant the store accepts.
test("the store grants the largest output limit the operator can set, and no more",t=>{
 const grantWith=(max,seed)=>{
  const dir=mkdtempSync(join(tmpdir(),"broker-")),store=openRunStore(join(dir,"runs.sqlite")),now=Date.now();
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  const claim={service:"symphony",id:30,claim_id:seed,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
  const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
  store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
  return ()=>store.grantBroker(plan.name,{models:["test"],maxOutputTokens:max,totalUnits:100000000,reads:200,calls:100},now);
 };
 assert.match(grantWith(131072,7)(),/^[0-9a-f]{64}$/);
 assert.throws(grantWith(131073,8));
});

test("HTTP discovery listing and read use the authenticated durable grant, shared read budget and no inference",async t=>{
 const {store,token,read}=setup(t,20,{files:["a.txt"],readMode:"repository"});
 const seen=[];
 const handler=brokerHandler({store,readFile:async op=>{seen.push(op);return op.kind==="repo.list"?"directory":"context";},infer:async()=>assert.fail("not inference")});
 const list={...read,kind:"repo.list",path:"."};
 assert.equal((await call(handler,token,{...list,repo:"montymi/other"})).status,403);
 assert.equal((await call(handler,token,{...list,path:".git"})).status,403);
 assert.equal((await call(handler,token,list)).body.result,"directory");
 assert.equal((await call(handler,token,{...read,path:"context.py",requestId:"2".repeat(32)})).body.result,"context");
 assert.equal((await call(handler,token,{...list,requestId:"3".repeat(32)})).status,403);
 assert.deepEqual(seen.map(op=>[op.kind,op.readMode]),[["repo.list","repository"],["repo.read","repository"]]);
});

const graph=(plan,i=1)=>({runId:plan.name,kind:"context.read",requestId:i.toString(16).padStart(32,"0"),verb:"query",name:"Ticket.save"});
test("graph reads need a run grant, have no worker-supplied scope and share the read budget",async t=>{
 const denied=setup(t);
 assert.throws(()=>denied.store.authorizeBroker(denied.token,graph(denied.plan)));
 const {store,plan,token,read}=setup(t,20,{contextVerbs:["query"],files:["a.txt"]});
 const op=graph(plan);
 for(const override of [{verb:"connections"},{verb:"access"},{verb:"repos"},{verb:"sesh.claim"},{repo:"sesh"},{commit:plan.repo.commit},
   {sentence:"query other"},{name:"x@branch"},{name:"other:name"},{name:"x\n"},{name:"a".repeat(121)},{name:42}]){
  assert.throws(()=>store.authorizeBroker(token,{...op,...override}));
 }
 let invoked=0;
 const handler=brokerHandler({store,readContext:async body=>{
  invoked++;
  assert.deepEqual(body,{repo:"sesh",commit:plan.repo.commit,verb:"query",name:"Ticket.save"});
  return {repo:"sesh",as_of:plan.repo.commit,data:"x".repeat(16000),clipped:true};
 }});
 const res=await call(handler,token,op);
 assert.equal(res.status,200);
 assert.match(res.body.result,/data only.*as_of c{40}.*clipped/);
 assert.ok(Buffer.byteLength(res.body.result)<=16384);
 assert.equal((await call(handler,token,op)).status,403);
 assert.throws(()=>store.authorizeBroker(token,{...read,path:"new.txt"}));
 store.authorizeBroker(token,read);
 assert.equal((await call(handler,token,graph(plan,2))).status,403);
 assert.equal(invoked,1);
 const trace=store.traceEvents(plan.name);
 assert.deepEqual(trace.map(t=>t.kind),["context.request","context.read"]);
 assert.equal(trace[1].data.bytes,Buffer.byteLength(res.body.result));
 assert.equal(trace[1].data.name,"Ticket.save");
 assert.doesNotMatch(JSON.stringify(trace),/xxxxx/);
});

test("graph calls have a durable 60 request ceiling and cannot fall through to inference",async t=>{
 const {store,plan,token,path}=setup(t,20,{reads:80,contextVerbs:["query"]});
 const handler=brokerHandler({store,readContext:async()=>{throw Error("secret");}});
 const failed=await call(handler,token,graph(plan));
 assert.equal(failed.status,502);
 assert.doesNotMatch(JSON.stringify([failed.body,store.traceEvents(plan.name)]),/secret/);
 for(let i=2;i<=60;i++)assert.equal(store.authorizeBroker(token,graph(plan,i)).kind,"context.read");
 const other=openRunStore(path);
 try{assert.throws(()=>other.authorizeBroker(token,graph(plan,61)));}finally{other.close();}
 assert.equal(store.listRuns()[0].reads,60);
});

test("malformed, oversized and wrong-graph results are withheld and charged",async t=>{
 const {store,plan,token}=setup(t,20,{reads:5,contextVerbs:["query"]});
 let n=0;
 for(const override of [{repo:"other"},{as_of:"a".repeat(40)},{as_of:"main"},{data:"€".repeat(6000)},{clipped:null}]){
  const handler=brokerHandler({store,readContext:async()=>({repo:"sesh",as_of:plan.repo.commit,data:"private",clipped:false,...override})});
  const r=await call(handler,token,graph(plan,++n));
  assert.equal(r.status,502);
  assert.doesNotMatch(JSON.stringify(r.body),/private/);
 }
 store.revokeBroker(plan.name);
 assert.throws(()=>store.authorizeBroker(token,graph(plan,++n)));
});

test("an in-flight graph answer is withheld if the grant is revoked",async t=>{
 const {store,plan,token}=setup(t,20,{contextVerbs:["query"]});
 const handler=brokerHandler({store,readContext:async()=>{
  store.revokeBroker(plan.name);
  return {repo:"sesh",as_of:plan.repo.commit,data:"private",clipped:false};
 }});
 const response=await call(handler,token,graph(plan));
 assert.equal(response.status,502);
 assert.doesNotMatch(JSON.stringify(response.body),/private/);
 assert.equal(store.traceEvents(plan.name).at(-1).kind,"context.failed");
});

test("stopping a run revokes its broker grant even when the controller never reached its own cleanup",t=>{
 const {store,plan,now,path}=setup(t);
 const grant=()=>{const db=new DatabaseSync(path);try{return db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(plan.name).revoked;}finally{db.close();}};
 assert.equal(grant(),0);
 store.mark("stopping",plan.name,"running",now);store.mark("stopped",plan.name,"stopping",now);
 assert.equal(grant(),1);
});

test("repository extensions are durable per run, charged and revocable, including reports",async t=>{
 const {parsePolicy,configurePolicy}=await import("./policy.mjs");
 const {TEST_POLICY_DOC:doc,useTestPolicy}=await import("./test-policy.mjs");
 const worker_context_grants=["ariadne.impact@1","ariadne.coverage@1"];
 const context_grants=[...doc.service.context_grants,...worker_context_grants];
 configurePolicy(parsePolicy({...doc,service:{...doc.service,context_grants,worker_context_grants}}));
 t.after(useTestPolicy);
 const {store,token,plan,path}=setup(t,20,{files:["a.txt"],readMode:"repository",effect:"report",contextVerbs:["impact"]});
 const op={...graph(plan),verb:"impact"};
 const second=openRunStore(path);
 try{
  assert.throws(()=>second.authorizeBroker(token,{...op,verb:"coverage",name:""}));
  const handler=brokerHandler({store:second,readContext:async body=>{
   assert.deepEqual(body,{name:"Ticket.save",repo:"sesh",commit:plan.repo.commit,verb:"impact",worker:true});
   return {repo:"sesh",as_of:plan.repo.commit,clipped:false,data:"[]"};
  }});
  assert.equal((await call(handler,token,op)).status,200);
  assert.equal(store.listRuns()[0].reads,1);
  useTestPolicy();
  assert.equal((await call(handler,token,{...op,requestId:"2".repeat(32)})).status,403);
 }finally{second.close();}
});
