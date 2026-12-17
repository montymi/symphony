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
function setup(t,totalUnits=20){
 const dir=mkdtempSync(join(tmpdir(),"broker-")),path=join(dir,"runs.sqlite");
 const store=openRunStore(path),now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
 const token=store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits,reads:2,calls:2},now);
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
