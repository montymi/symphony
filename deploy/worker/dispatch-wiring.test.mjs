import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {createServer} from "node:http";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {SeamError,failClosedSeams,resolveSeams,firstUnconfigured} from "./dispatch-seams.mjs";
import {createBridgeClient,BridgeError} from "./bridge-client.mjs";
import {createDispatchServer} from "./dispatch-bridge.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
import {configurePolicy,parsePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,useTestPolicy} from "./test-policy.mjs";

const secret="ab".repeat(32);
const hash="sha256:"+"c".repeat(64);
const listen=(server,port=0)=>new Promise(r=>server.listen(port,"127.0.0.1",()=>r(server.address().port)));
const close=server=>new Promise(r=>server.close(r));

test("default seams refuse with explicit codes; injected seams must be configured and typed",async()=>{
 await assert.rejects(failClosedSeams.admission.admit(),{code:"admission_not_configured"});
 await assert.rejects(failClosedSeams.scope.resolve(),{code:"scope_not_configured"});
 await assert.rejects(failClosedSeams.validation.validate(),{code:"validation_not_configured"});
 await assert.rejects(failClosedSeams.runtime.build(),{code:"runtime_not_configured"});
 assert.equal(firstUnconfigured(resolveSeams()),"admission_not_configured");
 const real={configured:true,admit(){},resolve(){},preflight(){},validate(){},build(){}};
 const all=resolveSeams({admission:real,scope:real,validation:real,runtime:real});
 assert.equal(firstUnconfigured(all),null);
 assert.equal(firstUnconfigured(resolveSeams({admission:real,scope:real,validation:real})),"runtime_not_configured");
 for(const bad of [{admission:{admit(){}}},{admission:{configured:true}},{scope:null},{validation:{configured:"yes",validate(){}}},{validation:{configured:true,validate(){}}}])
  assert.throws(()=>resolveSeams(bad),SeamError);
 assert.throws(()=>resolveSeams({other:real}),{code:"unknown_seam"});
 assert.throws(()=>{failClosedSeams.admission.configured=true;"use strict"},TypeError);
});

async function fakeElixir(handler){
 const server=createServer((req,res)=>{
  const chunks=[];req.on("data",c=>chunks.push(c));
  req.on("end",()=>handler(req,Buffer.concat(chunks).toString(),res));
 });
 return {server,port:await listen(server)};
}
test("bridge client carries bearer, exact bodies, and classifies outcomes",async t=>{
 const seen=[];
 const {server,port}=await fakeElixir((req,body,res)=>{
  seen.push([req.url,req.headers.authorization,JSON.parse(body)]);
  const reply=(s,o)=>{res.writeHead(s,{"content-type":"application/json"});res.end(typeof o==="string"?o:JSON.stringify(o));};
  if(req.url.endsWith("/ticket"))return reply(200,{id:30,status:"ready"});
  if(req.url.endsWith("/claim"))return JSON.parse(body).nonce==="1".repeat(32)?reply(200,{id:30}):JSON.parse(body).nonce==="2".repeat(32)?reply(409,{error:"claim_refused",outcome:"refused"}):JSON.parse(body).nonce==="3".repeat(32)?reply(502,{error:"claim_uncertain",outcome:"uncertain"}):JSON.parse(body).nonce==="4".repeat(32)?reply(200,"[]"):JSON.parse(body).nonce==="5".repeat(32)?reply(500,"not json"):reply(200,"x".repeat(70000));
  return reply(200,{ok:body.includes("good")});
 });
 t.after(()=>close(server));
 const c=createBridgeClient({url:"http://127.0.0.1:"+port,secret});
 assert.deepEqual(await c.readTicket(30),{id:30,status:"ready"});
 const b=n=>({ticketId:30,revision:1,textHash:hash,nonce:n.repeat(32)});
 assert.deepEqual(await c.claimTicket(b("1")),{id:30});
 await assert.rejects(c.claimTicket(b("2")),e=>e instanceof BridgeError&&e.code==="claim_refused"&&e.outcome==="refused");
 await assert.rejects(c.claimTicket(b("3")),e=>e.outcome==="uncertain"&&e.code==="claim_uncertain");
 await assert.rejects(c.claimTicket(b("4")),e=>e.outcome==="uncertain");
 await assert.rejects(c.claimTicket(b("5")),e=>e.outcome==="uncertain"&&e.code==="bridge_refused");
 await assert.rejects(c.claimTicket(b("6")),e=>e.code==="bridge_response_too_large");
 assert.equal(await c.submit({claim:{x:1},pr:"good"}),true);
 assert.equal(await c.submit({claim:{x:1},pr:"bad"}),false);
 assert.deepEqual(seen[0],["/internal/v1/sesh/ticket","Bearer "+secret,{id:30}]);
 assert.deepEqual(seen[1][2],{id:30,ready_revision:1,text_hash:hash,nonce:"1".repeat(32)});
 const dead=createBridgeClient({url:"http://127.0.0.1:19",secret,timeoutMs:500});
 await assert.rejects(dead.readTicket(30),e=>e.code==="bridge_transport"&&e.outcome==="uncertain");
});
test("bridge client refuses non-loopback URLs and malformed secrets",()=>{
 for(const url of ["https://127.0.0.1:8083","http://localhost:8083","http://10.0.0.1:8083","http://127.0.0.1:8083/x",undefined])
  assert.throws(()=>createBridgeClient({url,secret}),/invalid bridge client/);
 assert.throws(()=>createBridgeClient({url:"http://127.0.0.1:8083",secret:"short"}),/invalid bridge client/);
});

test("dispatch listener: auth failures, bad routes, media, size, JSON, handler errors",async t=>{
 const calls=[];
 const dispatcher={handle:async b=>{calls.push(b);if(b.boom)throw Error("x");return b.invalid?{status:"refused",code:"invalid_payload"}:b.busy?{status:"busy",code:"in_flight"}:{status:"accepted",done:Promise.resolve()}}};
 assert.throws(()=>createDispatchServer({secret:"x",dispatcher}),/invalid dispatch server/);
 assert.throws(()=>createDispatchServer({secret,dispatcher:{}}),/invalid dispatch server/);
 const server=createDispatchServer({secret,dispatcher});t.after(()=>close(server));
 const port=await listen(server),url="http://127.0.0.1:"+port;
 const post=(body,{auth="Bearer "+secret,path="/internal/v1/sesh-dispatch",type="application/json",method="POST"}={})=>
  fetch(url+path,{method,headers:{...(auth?{authorization:auth}:{}),"content-type":type},...(method==="POST"?{body}:{})});
 for(const auth of [null,"Bearer "+"cd".repeat(32),secret,"Bearer"])assert.equal((await post("{}",{auth})).status,403);
 assert.equal((await post("{}",{auth:null,path:"/anything"})).status,403);
 assert.equal((await post("{}",{path:"/v1/operation"})).status,404);
 assert.equal((await post("",{method:"GET"})).status,404);
 assert.equal((await post("{}",{type:"text/plain"})).status,415);
 assert.equal((await post("x".repeat(2000))).status,413);
 assert.equal((await post("{not json")).status,400);
 assert.equal(calls.length,0);
 const ok=await post(JSON.stringify({id:30}));
 assert.equal(ok.status,202);assert.deepEqual(await ok.json(),{status:"accepted"});
 const invalid=await post(JSON.stringify({invalid:1}));assert.equal(invalid.status,400);
 const busy=await post(JSON.stringify({busy:1}));assert.equal(busy.status,200);assert.deepEqual(await busy.json(),{status:"busy",code:"in_flight"});
 assert.equal((await post(JSON.stringify({boom:1}))).status,500);
});

function storeFor(t){
 const dir=mkdtempSync(join(tmpdir(),"wiring-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 return store;
}
test("flag off by default: no listener, no refusal",t=>{
 const store=storeFor(t);
 for(const env of [{},{SYMPHONY_SESH_DISPATCH:"1"},{SYMPHONY_SESH_DISPATCH:"true"},{SYMPHONY_SESH_DISPATCH:"ENABLED"},{SYMPHONY_SESH_DISPATCH:"disabled",SYMPHONY_BRIDGE_SECRET:secret}])
  assert.deepEqual(startSeshDispatch({env,store,seams:{}}),{status:"disabled"});
});
test("flag on but bridge misconfigured refuses and starts nothing",t=>{
 const store=storeFor(t),on={SYMPHONY_SESH_DISPATCH:"enabled"};
 for(const env of [on,{...on,SYMPHONY_BRIDGE_SECRET:"short"},{...on,SYMPHONY_BRIDGE_SECRET:secret.toUpperCase()},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"80"},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"8081"},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_ELIXIR_PORT:"8080"},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,PORT:"8082"},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39001",SYMPHONY_BRIDGE_ELIXIR_PORT:"39001"},
   {...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"70000"}])
  assert.deepEqual(startSeshDispatch({env,store,seams:{}}),{status:"refused",code:"invalid_bridge_config"});
 assert.deepEqual(startSeshDispatch({env:{...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39002"},store,seams:{admission:{configured:false}}}),{status:"refused",code:"invalid_admission_seam"});
 assert.deepEqual(startSeshDispatch({env:{...on,SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39002"},store,seams:null}),{status:"refused",code:"invalid_bridge_config"});
});
test("enabled with default seams: authenticated wake-up is refused with admission_not_configured and nothing is claimed",async t=>{
 const store=storeFor(t),logs=[];
 const env={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39011",SYMPHONY_BRIDGE_ELIXIR_PORT:"39012"};
 const d=startSeshDispatch({env,store,seams:{},log:m=>logs.push(m),fetcher:async()=>new Response(JSON.stringify({
  id:30,ready_revision:1,text_hash:hash,description:"Write requirements"
 }))});
 assert.equal(d.status,"enabled");t.after(()=>close(d.server));
 await new Promise(r=>d.server.once("listening",r));
 const res=await fetch("http://127.0.0.1:39011/internal/v1/sesh-dispatch",{method:"POST",headers:{authorization:"Bearer "+secret,"content-type":"application/json"},body:JSON.stringify({id:30,ready_revision:1,text_hash:hash})});
 assert.equal(res.status,200);assert.deepEqual(await res.json(),{status:"refused",code:"admission_not_configured"});
 assert.equal(store.getPreclaim(30,1),undefined);
 const noauth=await fetch("http://127.0.0.1:39011/internal/v1/sesh-dispatch",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
 assert.equal(noauth.status,403);
});
test("listen failure is logged, not thrown",async t=>{
 const store=storeFor(t),logs=[],blocker=createServer();
 const port=await listen(blocker);t.after(()=>close(blocker));
 const env={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:String(port),SYMPHONY_BRIDGE_ELIXIR_PORT:"39022"};
 const d=startSeshDispatch({env,store,seams:{},log:m=>logs.push(m)});
 await new Promise(r=>d.server.once("error",r));
 assert.deepEqual(logs,["SESH_DISPATCH refused listen_failed"]);
});

test("report owner wiring works without Hades keys, with the explicit pin or existing owner fallback",async t=>{
 configurePolicy(parsePolicy({...TEST_POLICY_DOC,service:{...TEST_POLICY_DOC.service,
  grants:["sesh.claim@1","sesh.release@1","sesh.report@1","sesh.submit@1","sesh.tickets@1"]}}));
 t.after(useTestPolicy);
 const title="Research",description="Symphony-Report/1 "+"a".repeat(40)+"\nQuestion Is it real?\nF1 | a.py | 1 | rule | -";
 const text_hash="sha256:"+createHash("sha256").update(JSON.stringify([title,description])).digest("hex");
 const ticket={id:30,session:"Home",status:"ready",ready_revision:1,text_hash,title,description,
  readied_by:"owner-1",approval_scope:hash,plan_repo:"montymi/sesh",plan_files:["a.py"],plan_new_files:[]};
 for(const owner of [{SYMPHONY_REPORT_OWNER_SUBJECT:"owner-1",SYMPHONY_ADMISSION_OWNER_SUBJECT:"other"},
   {SYMPHONY_ADMISSION_OWNER_SUBJECT:"owner-1"}]){
  let built=0;
  const runtime={configured:true,build:async()=>assert.fail("write runtime"),buildReport:async()=>{built++;throw new SeamError("probe_stop");}};
  const env={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,
   SYMPHONY_BRIDGE_CONTROLLER_PORT:"39031",SYMPHONY_BRIDGE_ELIXIR_PORT:"39032",...owner};
  const d=startSeshDispatch({env,store:storeFor(t),seams:{runtime},visibility:"per-initiator",
   fetcher:async()=>new Response(JSON.stringify(ticket)),log:()=>{}});
  assert.equal(d.status,"enabled");
  await new Promise(r=>d.server.once("listening",r));
  try{
   const r=await d.dispatcher.handle({id:30,ready_revision:1,text_hash});
   assert.equal(r.status,"accepted");assert.equal((await r.done).code,"probe_stop");assert.equal(built,1);
  }finally{await close(d.server);}
 }
});

test("context reads stay on the private authenticated bridge with an abort signal",async()=>{
 const body={repo:"sesh",commit:"a".repeat(40),verb:"query",name:"Ticket"};
 let hit=false;
 const client=createBridgeClient({url:"http://127.0.0.1:8083",secret,fetcher:async(url,opts)=>{
  assert.equal(url,"http://127.0.0.1:8083/internal/v1/sesh/context");
  assert.equal(opts.headers.authorization,"Bearer "+secret);
  assert.deepEqual(JSON.parse(opts.body),body);
  assert.equal(opts.redirect,"error");
  assert.ok(opts.signal instanceof AbortSignal);
  hit=true;
  return new Response(JSON.stringify({data:"[]"}));
 }});
 assert.deepEqual(await client.readContext(body),{data:"[]"});
 assert.equal(hit,true);
});
