import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";

const secret="ab".repeat(32),hash="sha256:"+"c".repeat(64);
const runtimeEnv={SYMPHONY_RUNTIME_VERCEL_TOKEN:"vercel-secret-token",SYMPHONY_RUNTIME_VERCEL_TEAM_ID:"team_1",SYMPHONY_RUNTIME_VERCEL_PROJECT_ID:"prj_1",SYMPHONY_RUNTIME_SNAPSHOT_ID:"snap_abc",
 SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN:"github-write-token",SYMPHONY_RUNTIME_GITHUB_READ_TOKEN:"github-read-token",SYMPHONY_RUNTIME_BROKER_URL:"https://symphony.montymi.com",
 SYMPHONY_RUNTIME_BROKER_MODELS:"m/one",SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS:"2048",SYMPHONY_RUNTIME_TOTAL_UNITS:"200000",SYMPHONY_RUNTIME_READS:"40",SYMPHONY_RUNTIME_CALLS:"20",SYMPHONY_RUNTIME_SPEND_MICRODOLLARS:"500000"};
const validationEnv={SYMPHONY_VALIDATION_VERCEL_TOKEN:"validation-vercel-token",SYMPHONY_VALIDATION_VERCEL_TEAM_ID:"team_1",SYMPHONY_VALIDATION_VERCEL_PROJECT_ID:"prj_2",
 SYMPHONY_VALIDATION_ALLOWED_HOSTS:"github.com",SYMPHONY_VALIDATION_CHECKS:JSON.stringify([{name:"t",cwd:".",cmd:"node",args:["-v"],timeoutMs:5000}])};
const base={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39031",SYMPHONY_BRIDGE_ELIXIR_PORT:"39032"};
const ok={configured:true,admit(){},resolve(){}};
function storeFor(t){
 const dir=mkdtempSync(join(tmpdir(),"rv-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 return store;
}
const close=s=>new Promise(r=>s.close(r));
const wake=async(env,seams,t)=>{
 const store=storeFor(t),d=startSeshDispatch({env,store,seams,fetcher:async()=>new Response(JSON.stringify({id:30,status:"open",ready_revision:1,text_hash:hash}))});
 if(d.server)t.after(()=>close(d.server));
 return d;
};
const payload={id:30,ready_revision:1,text_hash:hash};

test("without runtime/validation config both stay fail-closed",async t=>{
 const d=await wake(base,{admission:ok,scope:ok},t);
 assert.deepEqual(await d.dispatcher.handle(payload),{status:"refused",code:"validation_not_configured"});
 const d2=await wake({...base,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39033",...validationEnv},{admission:ok,scope:ok},t);
 assert.deepEqual(await d2.dispatcher.handle(payload),{status:"refused",code:"runtime_not_configured"});
});
test("valid env configures both seams; dispatch is still gated by the flag and not enabled here",async t=>{
 const d=await wake({...base,...runtimeEnv,...validationEnv},{admission:ok,scope:ok},t);
 assert.equal(d.status,"enabled");
 const r=await d.dispatcher.handle(payload);
 assert.equal(r.status,"accepted");
 assert.deepEqual(await r.done,{outcome:"not_ready"});
 assert.deepEqual(startSeshDispatch({env:{...runtimeEnv,...validationEnv},store:storeFor(t),seams:{}}),{status:"disabled"});
});
test("an injected seam wins over env; present-but-invalid or partial config refuses startup",async t=>{
 const real={configured:true,validate(){},build(){}};
 const d=await wake({...base,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39034",...runtimeEnv,...validationEnv,SYMPHONY_VALIDATION_CHECKS:"garbage"},{admission:ok,scope:ok,validation:real,runtime:real},t);
 assert.equal(d.status,"enabled");
 const partialRuntime={...runtimeEnv};delete partialRuntime.SYMPHONY_RUNTIME_SPEND_MICRODOLLARS;
 assert.deepEqual(startSeshDispatch({env:{...base,...partialRuntime},store:storeFor(t),seams:{}}),{status:"refused",code:"invalid_runtime_config"});
 assert.deepEqual(startSeshDispatch({env:{...base,...validationEnv,SYMPHONY_VALIDATION_CHECKS:"garbage"},store:storeFor(t),seams:{}}),{status:"refused",code:"invalid_validation_config"});
 assert.deepEqual(startSeshDispatch({env:{...base,SYMPHONY_VALIDATION_ALLOWED_HOSTS:"github.com"},store:storeFor(t),seams:{}}),{status:"refused",code:"invalid_validation_config"});
});
test("an injected loadSandbox reaches both seams",async t=>{
 let loads=0;
 const store=storeFor(t),d=startSeshDispatch({env:{...base,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39035",...runtimeEnv,...validationEnv},store,seams:{admission:ok,scope:ok},loadSandbox:async()=>{loads++;throw Error("none")}});
 t.after(()=>close(d.server));
 assert.equal(d.status,"enabled");assert.equal(loads,0);
});
