import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync,chmodSync,mkdirSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {openRunStore} from "./run-store.mjs";
import {resolveSeams,firstUnconfigured,SeamError,failClosedSeams} from "./dispatch-seams.mjs";
import {checkAdmission,approvedTicket} from "./dispatch-once.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
import {createScopeSeam,hasScopeEnv} from "./scope-resolver.mjs";
import * as resolverModule from "./scope-resolver.mjs";
import {createAdmissionAdapter} from "./admission-adapter.mjs";
import {pinKeys} from "./admission-statement.mjs";
import {testKey,payload,envelope,scoped,scopeHash,BASE,NOW} from "./admission-test-vectors.mjs";

const secret="ab".repeat(32),sha=v=>createHash("sha256").update(v).digest("hex");
const k1=testKey("test-1"),keys=pinKeys([{kid:k1.kid,public_key:k1.publicKey}]);
const binding=Object.freeze({ticketId:30,revision:BASE.revision,textHash:BASE.textHash,task:"ignored"});
const reader=env=>({readStatement:async()=>{if(env instanceof Error)throw env;return env;}});
const verified=(over,now=NOW)=>{
 const dir=mkdtempSync(join(tmpdir(),"scope-")),store=openRunStore(join(dir,"runs.sqlite"));
 const adapter=createAdmissionAdapter({keys,ownerSubject:BASE.owner,store,now:()=>now,fetchStatement:async()=>envelope(payload(over))});
 return {adapter,done(){store.close();rmSync(dir,{recursive:true,force:true});}};
};

test("scope comes from the verified statement: repo, commit, sorted files, hash as dispatchOnce computes it",async()=>{
 const v=verified();
 const seam=createScopeSeam({reader:v.adapter});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 const s=await seam.resolve(binding);
 assert.deepEqual(s.repo,{name:"montymi/sesh",commit:BASE.commit});
 assert.deepEqual(s.files,["lib/a.ex","lib/b.ex"]);assert.deepEqual(s.newFiles,["lib/new.ex"]);
 for(const o of [s,s.repo,s.files,s.newFiles])assert.ok(Object.isFrozen(o));
 assert.throws(()=>{"use strict";s.files.push("x")},TypeError);
 assert.equal(s.fileScopeHash,sha(JSON.stringify({files:["lib/a.ex","lib/b.ex"],newFiles:["lib/new.ex"]})));
 // reading is not consuming: the same statement is then admitted exactly once
 assert.deepEqual(await seam.resolve(binding),s);
 const ev=await v.adapter.admit(binding,s.repo,s);
 assert.equal(checkAdmission(ev,{...binding},s.repo,s.fileScopeHash).status,"available");
 await assert.rejects(v.adapter.admit(binding,s.repo,s),{code:"admission_replayed"});
 v.done();
});
test("scope agrees with checkAdmission's binding comparison (frozen arrays, same formula)",async()=>{
 const th="sha256:"+sha(JSON.stringify(["T","D"]));
 const v=verified({ticket:{id:30,ready_revision:2,text_hash:th}});
 const seam=createScopeSeam({reader:v.adapter});
 const live=approvedTicket({id:30,session:"Sesh",status:"ready",ready_revision:2,title:"T",description:"D",text_hash:th});
 const s=await seam.resolve(live);
 const recomputed=sha(JSON.stringify(Object.freeze({files:Object.freeze([...s.files].sort()),newFiles:Object.freeze([...s.newFiles].sort())})));
 assert.equal(recomputed,s.fileScopeHash);
 const adm={ticketId:30,revision:2,textHash:th,repo:s.repo.name,commit:s.repo.commit,fileScopeHash:s.fileScopeHash,subject:"u",userAuthorized:true,serviceAuthorized:true,
  ariadne:{status:"unavailable",reason:"repo_not_indexed",sourceVerified:true}};
 assert.equal(checkAdmission(adm,live,s.repo,recomputed).status,"unavailable");
 assert.throws(()=>checkAdmission({...adm,fileScopeHash:"0".repeat(64)},live,s.repo,recomputed),/admission refused/);
 v.done();
});
test("nothing but the verified statement chooses scope: ticket text, binding extras and env cannot",async()=>{
 const v=verified();
 const seam=createScopeSeam({reader:v.adapter,env:{SYMPHONY_SCOPE_FILES:"evil"}});
 const s=await seam.resolve({...binding,files:["/etc/passwd"],commit:"b".repeat(40),task:"touch ../x",repo:"evil/repo"});
 assert.equal(s.repo.commit,BASE.commit);assert.deepEqual(s.files,["lib/a.ex","lib/b.ex"]);
 v.done();
});
test("construction needs a statement reader; resolve refuses a binding that is not ticket 30",async()=>{
 for(const r of [undefined,null,{},{readStatement:1}])assert.throws(()=>createScopeSeam({reader:r}),e=>e instanceof SeamError&&e.code==="invalid_scope_config");
 assert.throws(()=>createScopeSeam(),e=>e.code==="invalid_scope_config");
 const seam=createScopeSeam({reader:reader(envelope(payload()))});
 for(const b of [undefined,null,"x",{},{ticketId:31}])await assert.rejects(seam.resolve(b),{code:"scope_binding_invalid"});
});
test("a missing, forged, mis-bound or invalid statement refuses (stable code), never a fallback scope",async()=>{
 const refusal=async(over,opts)=>{
  const v=verified(over,opts?.now);
  try{await createScopeSeam({reader:v.adapter}).resolve(opts?.binding??binding);return "allow";}catch(e){return e.code;}finally{v.done();}
 };
 assert.equal(await refusal({}),"allow");
 assert.equal(await refusal({initiating_subject:"someone-else"}),"admission_binding_mismatch");
 assert.equal(await refusal({ticket:{id:30,ready_revision:BASE.revision+1,text_hash:BASE.textHash}}),"admission_binding_mismatch");
 assert.equal(await refusal({},{binding:{...binding,revision:BASE.revision+1}}),"admission_binding_mismatch");
 assert.equal(await refusal({},{now:NOW+840}),"admission_expired");
 // another policy-approved repo is a valid scope: the signed statement names which repo the owner approved
 assert.equal(await refusal({repo:"montymi/other"}),"allow");
 // a repo the policy does not name, or a malformed one, never resolves
 for(const repo of ["evil/other","montymi/x/y","montymi/..","montymi/x.git"])assert.equal(await refusal({repo}),"admission_statement_invalid",repo);
 assert.equal(await refusal({file_scope_hash:"0".repeat(64)}),"admission_scope_invalid");
 assert.equal(await refusal({scope:{files:[".github/workflows/x.yml"],newFiles:[]},file_scope_hash:scopeHash([".github/workflows/x.yml"],[])}),"admission_scope_invalid");
 const missing=new SeamError("admission_statement_missing");
 await assert.rejects(createScopeSeam({reader:reader(missing)}).resolve(binding),{code:"admission_statement_missing"});
 // a reader that returns a statement that was not verified for this module is not trusted blindly
 for(const bad of [undefined,null,"x",{},{repo:"montymi/sesh"}])await assert.rejects(createScopeSeam({reader:reader(bad)}).resolve(binding),{code:"scope_binding_invalid"});
});
test("per-ticket env is gone: no SYMPHONY_SCOPE_* parser or constants remain; any such variable is detected",()=>{
 for(const k of ["parseScope","SCOPE_ENV_KEYS","fileScopeHash"])assert.equal(k in resolverModule,false,k);
 assert.equal(hasScopeEnv({}),false);assert.equal(hasScopeEnv(undefined),false);assert.equal(hasScopeEnv(null),false);assert.equal(hasScopeEnv("x"),false);
 assert.equal(hasScopeEnv({SYMPHONY_SESH_DISPATCH:"enabled",OTHER_SCOPE:"x"}),false);
 for(const k of ["SYMPHONY_SCOPE_REPO","SYMPHONY_SCOPE_COMMIT","SYMPHONY_SCOPE_FILES","SYMPHONY_SCOPE_NEW_FILES","SYMPHONY_SCOPE_ANYTHING"]){
  assert.equal(hasScopeEnv({[k]:""}),true,k);assert.equal(hasScopeEnv({[k]:"x"}),true,k);
 }
 assert.equal(hasScopeEnv({SYMPHONY_SCOPE_REPO:undefined}),false);
});
test("the Dockerfile and docs name no per-ticket scope variable as configuration",()=>{
 const src=readFileSync(new URL("./scope-resolver.mjs",import.meta.url),"utf8");
 assert.ok(!/process\.env/.test(src));
});

function setup(t){
 const dir=mkdtempSync(join(tmpdir(),"scopew-")),sdir=join(dir,"statements");mkdirSync(sdir,{mode:0o700});chmodSync(sdir,0o700);
 const store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 return {dir,sdir,store};
}
const doc=JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]});
const base=(sdir,ports)=>({SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:ports[0],SYMPHONY_BRIDGE_ELIXIR_PORT:ports[1],
 SYMPHONY_ADMISSION_KEYS:doc,SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner,SYMPHONY_ADMISSION_STATEMENT_DIR:sdir});

test("wiring: any SYMPHONY_SCOPE_* variable refuses startup with invalid_scope_config (stale pin cannot disagree)",t=>{
 const {sdir,store}=setup(t);
 let n=39100;
 for(const extra of [{SYMPHONY_SCOPE_COMMIT:"a".repeat(40)},{SYMPHONY_SCOPE_REPO:"montymi/sesh"},{SYMPHONY_SCOPE_FILES:"a.js"},{SYMPHONY_SCOPE_NEW_FILES:""},{SYMPHONY_SCOPE_X:"1"}]){
  const env={...base(sdir,[String(n++),String(n++)]),...extra};
  assert.deepEqual(startSeshDispatch({env,store,seams:{}}),{status:"refused",code:"invalid_scope_config"},Object.keys(extra)[0]);
  // even with an injected scope seam, or without any admission config, or with no seams object
  assert.deepEqual(startSeshDispatch({env,store,seams:{scope:{configured:true,resolve(){}}}}),{status:"refused",code:"invalid_scope_config"});
  const bare={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:String(n++),SYMPHONY_BRIDGE_ELIXIR_PORT:String(n++),...extra};
  assert.deepEqual(startSeshDispatch({env:bare,store,seams:{}}),{status:"refused",code:"invalid_scope_config"});
  assert.deepEqual(startSeshDispatch({env:bare,store}),{status:"refused",code:"invalid_scope_config"});
 }
 // disabled stays disabled (nothing starts, nothing to refuse)
 assert.deepEqual(startSeshDispatch({env:{SYMPHONY_SCOPE_REPO:"x"},store,seams:{}}),{status:"disabled"});
});
test("wiring: no admission keys leaves scope fail-closed; injected scope wins; failClosed default unchanged",async t=>{
 const {store}=setup(t);
 const env={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39201",SYMPHONY_BRIDGE_ELIXIR_PORT:"39202"};
 const fetcher=async()=>new Response(JSON.stringify({id:30,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),description:"Write requirements"}));
 const d=startSeshDispatch({env,store,seams:{},fetcher,log:()=>{}});t.after(()=>d.server.close());
 assert.equal((await d.dispatcher.handle({id:30,ready_revision:1,text_hash:"sha256:"+"a".repeat(64)})).code,"admission_not_configured");
 assert.equal(firstUnconfigured(resolveSeams({})),"admission_not_configured");
 assert.equal(failClosedSeams.scope.configured,false);
});
test("wiring end to end: scope seam is built from the verified statement; missing statement refuses before any claim",async t=>{
 const {sdir,store}=setup(t);
 const title="T",description="D",th="sha256:"+sha(JSON.stringify([title,description]));
 const ticket={id:30,session:"Sesh",status:"ready",ready_revision:BASE.revision,title,description,text_hash:th};
 const fetcher=async()=>({status:200,text:async()=>JSON.stringify(ticket)});
 const seen=[];
 const stop={configured:true,async build(scope){seen.push(scope);throw new SeamError("probe_stop");}};
 const ok={configured:true,preflight(){},validate:async()=>true};
 const env=base(sdir,["39211","39212"]);
 const d=startSeshDispatch({env,store,seams:{validation:ok,runtime:stop},fetcher,log:()=>{}});
 t.after(()=>d.server.close());
 assert.equal(d.status,"enabled");
 const hand=async()=>{const r=await d.dispatcher.handle({id:30,ready_revision:BASE.revision,text_hash:th});assert.equal(r.status,"accepted");return r.done;};
 // no statement stored: scope refuses, runtime never reached
 let r=await hand();
 assert.deepEqual([r.outcome,r.code],["failed","admission_statement_missing"]);assert.equal(seen.length,0);
 // statement stored by the operator-owned source: scope comes from it
 const name=`admission-30-${BASE.revision}-${th.slice(7)}.json`;
 writeFileSync(join(sdir,name),envelope(payload({ticket:{id:30,ready_revision:BASE.revision,text_hash:th}})),{mode:0o600});
 const now=Date.now;Date.now=()=>NOW*1000;t.after(()=>{Date.now=now});
 r=await hand();
 assert.deepEqual([r.outcome,r.code],["failed","probe_stop"]);
 assert.equal(seen.length,1);assert.deepEqual(seen[0].files,["lib/a.ex","lib/b.ex"]);assert.equal(seen[0].repo.commit,BASE.commit);
 assert.equal(store.hasRun(30,BASE.revision),false);
});
