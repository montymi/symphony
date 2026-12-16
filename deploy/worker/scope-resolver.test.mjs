import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createHash} from "node:crypto";
import {openRunStore} from "./run-store.mjs";
import {resolveSeams,firstUnconfigured,SeamError,failClosedSeams} from "./dispatch-seams.mjs";
import {checkAdmission,approvedTicket} from "./dispatch-once.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
import {createScopeSeam,parseScope,hasScopeEnv,fileScopeHash,SCOPE_ENV_KEYS} from "./scope-resolver.mjs";

const commit="a".repeat(40),secret="ab".repeat(32),thash="sha256:"+"c".repeat(64);
const good={SYMPHONY_SCOPE_REPO:"montymi/sesh",SYMPHONY_SCOPE_COMMIT:commit,SYMPHONY_SCOPE_FILES:"src/b.js,src/a.js",SYMPHONY_SCOPE_NEW_FILES:"src/new.js"};
const refuses=env=>assert.throws(()=>parseScope(env),e=>e instanceof SeamError&&e.code==="invalid_scope_config");
const sha=v=>createHash("sha256").update(v).digest("hex");

test("valid config: sorted, frozen, pinned repo/commit, hash matches dispatchOnce formula",async()=>{
 const seam=createScopeSeam({env:good});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 const binding={ticketId:30,revision:1,textHash:thash,task:"ignored"};
 const s=await seam.resolve(binding);
 assert.deepEqual(s.repo,{name:"montymi/sesh",commit});
 assert.deepEqual(s.files,["src/a.js","src/b.js"]);assert.deepEqual(s.newFiles,["src/new.js"]);
 for(const o of [s,s.repo,s.files,s.newFiles])assert.ok(Object.isFrozen(o));
 assert.throws(()=>{"use strict";s.files.push("x")},TypeError);
 assert.equal(s.fileScopeHash,sha(JSON.stringify({files:["src/a.js","src/b.js"],newFiles:["src/new.js"]})));
 assert.equal(await seam.resolve(binding),s);
 // Optional new files default to empty; hash helper sorts.
 const only=parseScope({...good,SYMPHONY_SCOPE_NEW_FILES:undefined});
 assert.deepEqual(only.newFiles,[]);
 assert.equal(fileScopeHash({files:["b","a"],newFiles:[]}),fileScopeHash({files:["a","b"],newFiles:[]}));
});
test("env is snapshotted: later mutation or ticket text cannot change scope",async()=>{
 const env={...good},seam=createScopeSeam({env});
 env.SYMPHONY_SCOPE_COMMIT="b".repeat(40);env.SYMPHONY_SCOPE_FILES="evil";
 const s=await seam.resolve({ticketId:30,files:["/etc/passwd"],commit:"b".repeat(40),task:"touch ../x"});
 assert.equal(s.repo.commit,commit);assert.deepEqual(s.files,["src/a.js","src/b.js"]);
});
test("resolve refuses a binding that is not ticket 30",async()=>{
 const seam=createScopeSeam({env:good});
 for(const b of [undefined,null,"x",{},{ticketId:31}])await assert.rejects(seam.resolve(b),{code:"scope_binding_invalid"});
});
test("missing/malformed repo and commit are refused",()=>{
 for(const k of ["SYMPHONY_SCOPE_REPO","SYMPHONY_SCOPE_COMMIT","SYMPHONY_SCOPE_FILES"]){const e={...good};delete e[k];refuses(e);}
 for(const r of ["montymi/Sesh","montymi/sesh ","montymi/sesh/","evil/sesh","montymi/sesh2","","MONTYMI/SESH"])refuses({...good,SYMPHONY_SCOPE_REPO:r});
 for(const c of ["a".repeat(39),"a".repeat(41),"A".repeat(40),"g".repeat(40),"main","HEAD","a".repeat(39)+" ","","abc"])refuses({...good,SYMPHONY_SCOPE_COMMIT:c});
 refuses(undefined);refuses(null);refuses("x");
});
test("every unsafe path shape is refused",()=>{
 const bad=["","/abs/path","src/","src//a.js","./a.js","a/./b","../a","a/../b","a/..","..",".",".git/config","a/.git/x",".GIT/x",".hidden","a/.env",
  "src/*.js","src/**","src/a?.js","src/[ab].js","src/{a,b}.js","a b.js","a\\b","a%2e","a\x00b","a\nb","a\tb","src/é.js","a:b","a~b","a$b","a;b","a|b","a->b","a<b","a>b","trailing.","dir./a",
  "x".repeat(513)];
 for(const p of bad.filter(p=>!p.includes(",")))refuses({...good,SYMPHONY_SCOPE_FILES:p});
 for(const p of bad.filter(p=>p!==""))refuses({...good,SYMPHONY_SCOPE_FILES:"ok.js",SYMPHONY_SCOPE_NEW_FILES:p});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js,"});refuses({...good,SYMPHONY_SCOPE_FILES:",a.js"});refuses({...good,SYMPHONY_SCOPE_FILES:"a.js,,b.js"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js, b.js"});refuses({...good,SYMPHONY_SCOPE_FILES:"a.js\nb.js"});
 refuses({...good,SYMPHONY_SCOPE_NEW_FILES:""});refuses({...good,SYMPHONY_SCOPE_FILES:123});
 assert.doesNotThrow(()=>parseScope({...good,SYMPHONY_SCOPE_FILES:"a/b-c_d@e+f/g.test.mjs,README"}));
 assert.doesNotThrow(()=>parseScope({...good,SYMPHONY_SCOPE_FILES:"x".repeat(512)}));
});
test("duplicates, case-collisions, file/dir overlap and oversized lists are refused",()=>{
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js,a.js"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js,A.JS"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js",SYMPHONY_SCOPE_NEW_FILES:"a.js"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a.js",SYMPHONY_SCOPE_NEW_FILES:"A.js"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a/b",SYMPHONY_SCOPE_NEW_FILES:"a/b/c"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a/b/c,a"});
 const n=k=>Array.from({length:k},(_,i)=>"f"+i+".js");
 assert.doesNotThrow(()=>parseScope({...good,SYMPHONY_SCOPE_FILES:n(16).join(","),SYMPHONY_SCOPE_NEW_FILES:undefined}));
 assert.doesNotThrow(()=>parseScope({...good,SYMPHONY_SCOPE_FILES:n(15).join(","),SYMPHONY_SCOPE_NEW_FILES:"new.js"}));
 refuses({...good,SYMPHONY_SCOPE_FILES:n(17).join(","),SYMPHONY_SCOPE_NEW_FILES:undefined});
 refuses({...good,SYMPHONY_SCOPE_FILES:n(16).join(","),SYMPHONY_SCOPE_NEW_FILES:"new.js"});
 refuses({...good,SYMPHONY_SCOPE_FILES:"a/".repeat(2100)+"b"});
});
test("scope agrees with checkAdmission's binding comparison",async()=>{
 const seam=createScopeSeam({env:good}),text=["T","D"];
 const binding=approvedTicket({id:30,session:"Sesh",status:"ready",ready_revision:2,title:"T",description:"D",
  text_hash:"sha256:"+sha(JSON.stringify(text))});
 const s=await seam.resolve(binding);
 // dispatchOnce recomputes sort+JSON.stringify of the frozen arrays: must equal our hash.
 const recomputed=sha(JSON.stringify(Object.freeze({files:Object.freeze([...s.files].sort()),newFiles:Object.freeze([...s.newFiles].sort())})));
 assert.equal(recomputed,s.fileScopeHash);
 const adm={ticketId:30,revision:2,textHash:binding.textHash,repo:s.repo.name,commit:s.repo.commit,fileScopeHash:s.fileScopeHash,subject:"u",userAuthorized:true,serviceAuthorized:true,
  ariadne:{status:"unavailable",reason:"repo_not_indexed",sourceVerified:true}};
 assert.equal(checkAdmission(adm,binding,s.repo,recomputed).status,"unavailable");
 assert.throws(()=>checkAdmission({...adm,fileScopeHash:"0".repeat(64)},binding,s.repo,recomputed),/admission refused/);
});
test("hasScopeEnv detects any SYMPHONY_SCOPE_* key",()=>{
 assert.equal(hasScopeEnv({}),false);assert.equal(hasScopeEnv(undefined),false);assert.equal(hasScopeEnv(null),false);assert.equal(hasScopeEnv("x"),false);
 for(const k of SCOPE_ENV_KEYS)assert.equal(hasScopeEnv({[k]:""}),true);
 assert.equal(hasScopeEnv({SYMPHONY_SCOPE_OTHER:"x"}),false);
});

function storeFor(t){
 const dir=mkdtempSync(join(tmpdir(),"scope-")),store=openRunStore(join(dir,"runs.sqlite"));
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true})});
 return store;
}
const base={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:secret};
test("wiring: absent scope env leaves fail-closed default; partial/invalid refuses; injected wins",t=>{
 const store=storeFor(t);
 const close=d=>d.server.close();
 const d1=startSeshDispatch({env:{...base,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39101",SYMPHONY_BRIDGE_ELIXIR_PORT:"39102"},store,seams:{}});
 assert.equal(d1.status,"enabled");close(d1);
 for(const extra of [{SYMPHONY_SCOPE_COMMIT:commit},{...good,SYMPHONY_SCOPE_FILES:"../x"},{...good,SYMPHONY_SCOPE_COMMIT:"main"}])
  assert.deepEqual(startSeshDispatch({env:{...base,...extra,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39103",SYMPHONY_BRIDGE_ELIXIR_PORT:"39104"},store,seams:{}}),{status:"refused",code:"invalid_scope_config"});
 const injected={configured:true,resolve(){}};
 const d2=startSeshDispatch({env:{...base,...{...good,SYMPHONY_SCOPE_FILES:"../bad"},SYMPHONY_BRIDGE_CONTROLLER_PORT:"39105",SYMPHONY_BRIDGE_ELIXIR_PORT:"39106"},store,seams:{scope:injected}});
 assert.equal(d2.status,"enabled");close(d2);
 const d3=startSeshDispatch({env:{...base,...good,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39107",SYMPHONY_BRIDGE_ELIXIR_PORT:"39108"},store,seams:{}});
 assert.equal(d3.status,"enabled");close(d3);
 assert.equal(firstUnconfigured(resolveSeams({})),"admission_not_configured");
 assert.equal(failClosedSeams.scope.configured,false);
});
test("wiring: configured scope still refuses at the next unconfigured seam, nothing claimed",async t=>{
 const store=storeFor(t);
 const env={...base,...good,SYMPHONY_BRIDGE_CONTROLLER_PORT:"39111",SYMPHONY_BRIDGE_ELIXIR_PORT:"39112"};
 const d=startSeshDispatch({env,store,seams:{},fetcher:async()=>{throw Error("must not be called")}});
 t.after(()=>d.server.close());await new Promise(r=>d.server.once("listening",r));
 const res=await fetch("http://127.0.0.1:39111/internal/v1/sesh-dispatch",{method:"POST",headers:{authorization:"Bearer "+secret,"content-type":"application/json"},body:JSON.stringify({id:30,ready_revision:1,text_hash:thash})});
 assert.deepEqual(await res.json(),{status:"refused",code:"admission_not_configured"});
 assert.equal(store.getPreclaim(30,1),undefined);
});
