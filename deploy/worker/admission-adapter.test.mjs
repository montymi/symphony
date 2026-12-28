import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,writeFileSync,mkdirSync,symlinkSync,chmodSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {createAdmissionAdapter,createFileStatementSource,admissionSeamFromEnv} from "./admission-adapter.mjs";
import {pinKeys,verifyEnvelope,parseStrict,canonicalize} from "./admission-statement.mjs";
import {TEST_POLICY_DOC} from "./test-policy.mjs";
const REQUIRED_GRANTS=TEST_POLICY_DOC.service.grants;
import {checkAdmission} from "./dispatch-once.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
import {testKey,payload,envelope,generate,hex,scopeHash,scoped,withoutKey,reportScope,reporting,BASE,NOW,VECTOR_PATH} from "./admission-test-vectors.mjs";

const k1=testKey("test-1"),k2=testKey("test-2"),stranger=testKey("unpinned-3");
const keys=pinKeys([{kid:k1.kid,public_key:k1.publicKey},{kid:k2.kid,public_key:k2.publicKey}]);
const binding=Object.freeze({ticketId:30,revision:BASE.revision,textHash:BASE.textHash,task:"t"});
const repo=Object.freeze({name:"montymi/sesh",commit:BASE.commit});
const fsh=scopeHash(BASE.files,BASE.newFiles);
const scope=()=>({files:[...BASE.files],newFiles:[...BASE.newFiles],fileScopeHash:fsh});
const fresh=()=>{const dir=mkdtempSync(join(tmpdir(),"adm-"));return {dir,store:openRunStore(join(dir,"runs.sqlite"))};};
function setup(env,{now=NOW}={}){
 const {dir,store}=fresh();
 const adapter=createAdmissionAdapter({keys,ownerSubject:BASE.owner,store,now:()=>now,fetchStatement:async()=>env});
 return {adapter,store,dir,done(){store.close();rmSync(dir,{recursive:true,force:true});}};
}
async function code(env,over={}){
 const s=setup(env,over);
 try{await s.adapter.admit(over.binding??binding,over.repo??repo,over.scope??scope());return "allow";}
 catch(e){return e.code??"other:"+e.message;}finally{s.done();}
}
const ar=(decision,source_verified)=>({decision,source_verified});

test("valid statement yields evidence that the existing checkAdmission accepts unchanged",async()=>{
 const s=setup(envelope(payload()));
 const ev=await s.adapter.admit(binding,repo,scope());
 const out=checkAdmission(ev,binding,repo,fsh);
 assert.equal(out.status,"available");assert.equal(out.subject,BASE.owner);assert.equal(out.asOf,BASE.commit);
 assert.equal(out.context,"architecture context");
 s.done();
});

test("rotation: either pinned kid verifies; wrong key, unknown kid and bad signature refuse",async()=>{
 assert.equal(await code(envelope(payload(),k1)),"allow");
 assert.equal(await code(envelope(payload(),k2)),"allow");
 assert.equal(await code(envelope(payload(),{...k1,priv:stranger.priv})),"admission_signature_invalid");
 assert.equal(await code(envelope(payload(),stranger)),"admission_unknown_kid");
 assert.equal(await code(envelope(payload(),k1,{kid:"test-2"})),"admission_signature_invalid");
 assert.equal(await code(envelope(payload(),k1,{mutateSig:s=>{const b=Buffer.from(s);b[0]^=1;return b;}})),"admission_signature_invalid");
 assert.equal(await code(envelope(payload(),k1,{mutateSig:s=>s.subarray(0,63)})),"admission_signature_invalid");
});

test("payload tampering after signing breaks the signature",async()=>{
 const e=JSON.parse(envelope(payload()));
 const p=JSON.parse(Buffer.from(e.payload,"base64url"));p.ticket.ready_revision=8;
 e.payload=Buffer.from(canonicalize(p)).toString("base64url");
 assert.equal(await code(JSON.stringify(e)),"admission_signature_invalid");
});

test("every bound field must match the live binding and controller scope (signed by the real key)",async()=>{
 const t=(over)=>code(envelope(payload(over)));
 assert.equal(await t({ticket:{id:30,ready_revision:BASE.revision+1,text_hash:BASE.textHash}}),"admission_binding_mismatch");
 assert.equal(await t({ticket:{id:30,ready_revision:BASE.revision,text_hash:"sha256:"+hex("other")}}),"admission_binding_mismatch");
 assert.equal(await t({ticket:{id:31,ready_revision:BASE.revision,text_hash:BASE.textHash}}),"admission_binding_mismatch");
 assert.equal(await t({repo:"montymi/other"}),"admission_binding_mismatch");
 assert.equal(await t({base_commit:"b".repeat(40)}),"admission_binding_mismatch");
 // A signed hash that does not match the signed scope is a self-inconsistent statement.
 assert.equal(await t({file_scope_hash:hex("x")}),"admission_scope_invalid");
 assert.equal(await t({initiating_subject:"someone-else"}),"admission_binding_mismatch");
 assert.equal(await t({service:{id:"other",styx_subject:"404153149151043513",grants:[...REQUIRED_GRANTS]}}),"admission_service_denied");
 assert.equal(await t({service:{id:"symphony",styx_subject:"1",grants:[...REQUIRED_GRANTS]}}),"admission_service_denied");
 for(const grants of [[...REQUIRED_GRANTS,"sesh.admin@1"],REQUIRED_GRANTS.slice(1),["sesh.tickets@1","sesh.claim@1","sesh.submit@1"],[]])
  assert.equal(await t({service:{id:"symphony",styx_subject:"404153149151043513",grants}}),"admission_service_denied");
 assert.equal(await t({service_authorized:false}),"admission_service_denied");
 assert.equal(await t({user_authorized:false}),"admission_user_denied");
 assert.equal(await t({issuer:"mallory"}),"admission_statement_invalid");
 assert.equal(await t({audience:"other"}),"admission_statement_invalid");
 assert.equal(await t({type:"symphony.admission/2"}),"admission_unsupported_type");
});

test("live-side drift: stale revision/hash, wrong repo/base, tampered file scope",async()=>{
 const env=envelope(payload());
 assert.equal(await code(env,{binding:{...binding,revision:BASE.revision+1}}),"admission_binding_mismatch");
 assert.equal(await code(env,{binding:{...binding,textHash:"sha256:"+hex("edited")}}),"admission_binding_mismatch");
 assert.equal(await code(env,{repo:{name:"montymi/sesh",commit:"c".repeat(40)}}),"admission_binding_mismatch");
 // another policy-approved repo is well formed but is not what the statement was signed for
 assert.equal(await code(env,{repo:{name:"montymi/other",commit:BASE.commit}}),"admission_binding_mismatch");
 // a repo the policy does not name, or a malformed name, is no authority at all
 for(const name of ["evil/sesh","montymi","montymi/","montymi/a/b","montymi/..","montymi/x.git","","MONTYMI/sesh/x"])
  assert.equal(await code(env,{repo:{name,commit:BASE.commit}}),"admission_scope_invalid",name);
 const wider={files:[...BASE.files,"lib/extra.ex"],newFiles:BASE.newFiles};
 assert.equal(await code(env,{scope:{...wider,fileScopeHash:scopeHash(wider.files,wider.newFiles)}}),"admission_binding_mismatch");
 assert.equal(await code(env,{scope:{...scope(),fileScopeHash:hex("lie")}}),"admission_binding_mismatch");
 assert.equal(await code(env,{scope:{files:[],newFiles:[],fileScopeHash:scopeHash([],[])}}),"admission_scope_invalid");
 const many=Array.from({length:17},(_,i)=>"lib/f"+i+".ex");
 assert.equal(await code(env,{scope:{files:many,newFiles:[],fileScopeHash:scopeHash(many,[])}}),"admission_scope_invalid");
});

test("time window: expired, boundary, not-yet-valid, skew and TTL cap",async()=>{
 const env=envelope(payload());
 assert.equal(await code(env,{now:NOW+840}),"admission_expired");
 assert.equal(await code(env,{now:NOW+839}),"allow");
 assert.equal(await code(envelope(payload({issued_at:NOW+31,expires_at:NOW+900}))),"admission_not_yet_valid");
 assert.equal(await code(envelope(payload({issued_at:NOW+30,expires_at:NOW+900}))),"allow");
 assert.equal(await code(envelope(payload({issued_at:NOW-10,expires_at:NOW-10+1801}))),"admission_statement_invalid");
 assert.equal(await code(envelope(payload({issued_at:NOW,expires_at:NOW}))),"admission_statement_invalid");
});

test("Ariadne decisions: entitled needs graph context; explicit negatives need source verification; unknown stops",async()=>{
 const s=setup(envelope(payload({ariadne:ar("not_entitled",true)})));
 const ev=await s.adapter.admit(binding,repo,scope());
 assert.deepEqual(checkAdmission(ev,binding,repo,fsh),{subject:BASE.owner,status:"unavailable",reason:"user_not_entitled",sourceVerified:true});
 s.done();
 for(const [d,reason] of [["repo_not_visible","repo_not_visible"],["repo_not_indexed","repo_not_indexed"]]){
  const x=setup(envelope(payload({ariadne:ar(d,true)})));
  assert.equal(checkAdmission(await x.adapter.admit(binding,repo,scope()),binding,repo,fsh).reason,reason);x.done();
 }
 for(const d of ["not_entitled","repo_not_visible","repo_not_indexed"])
  assert.equal(await code(envelope(payload({ariadne:ar(d,false)}))),"admission_ariadne_source_unverified");
 assert.equal(await code(envelope(payload({ariadne:ar("unknown",true)}))),"admission_ariadne_unknown");
 assert.equal(await code(envelope(payload({ariadne:ar("unknown",false)}))),"admission_ariadne_unknown");
 assert.equal(await code(envelope(payload({ariadne:ar("maybe",true)}))),"admission_statement_invalid");
 // entitled without graph context, or with context on a negative, is malformed
 assert.equal(await code(envelope(payload({ariadne:ar("entitled",true)}))),"admission_statement_invalid");
 const withCtx={...ar("not_entitled",true),context:"smuggled"};
 assert.equal(await code(envelope(payload({ariadne:withCtx}))),"admission_statement_invalid");
 const base=payload().ariadne;
 assert.equal(await code(envelope(payload({ariadne:{...base,context:""}}))),"admission_statement_invalid");
 assert.equal(await code(envelope(payload({ariadne:{...base,context:"x".repeat(12001)}}))),"admission_statement_invalid");
 assert.equal(await code(envelope(payload({ariadne:{...base,queries:["repos"]}}))),"admission_statement_invalid");
 // stale snapshot (as_of != commit) is allowed here only with source_verified; checkAdmission enforces it
 const stale=setup(envelope(payload({ariadne:{...base,as_of:"d".repeat(40),source_verified:false}})));
 const sev=await stale.adapter.admit(binding,repo,scope());
 assert.throws(()=>checkAdmission(sev,binding,repo,fsh),/Ariadne/);stale.done();
});

test("replay is refused, survives a restart, and failed verification never burns an id",async()=>{
 const {dir,store}=fresh();const env=envelope(payload());
 const mk=st=>createAdmissionAdapter({keys,ownerSubject:BASE.owner,store:st,now:()=>NOW,fetchStatement:async()=>env});
 await assert.rejects(mk(store).admit(binding,{...repo,commit:"c".repeat(40)},scope()),{code:"admission_binding_mismatch"});
 await mk(store).admit(binding,repo,scope());
 await assert.rejects(mk(store).admit(binding,repo,scope()),{code:"admission_replayed"});
 store.close();
 const reopened=openRunStore(join(dir,"runs.sqlite"));
 await assert.rejects(mk(reopened).admit(binding,repo,scope()),{code:"admission_replayed"});
 // a different statement id for the same revision is a fresh admission
 const other=createAdmissionAdapter({keys,ownerSubject:BASE.owner,store:reopened,now:()=>NOW,
  fetchStatement:async()=>envelope(payload({statement_id:"f".repeat(32)}))});
 await other.admit(binding,repo,scope());
 // store failure fails closed
 const broken=createAdmissionAdapter({keys,ownerSubject:BASE.owner,now:()=>NOW,fetchStatement:async()=>env,
  store:{consumeAdmissionStatement(){throw Error("disk");}}});
 await assert.rejects(broken.admit(binding,repo,scope()),{code:"admission_replay_store_failed"});
 reopened.close();rmSync(dir,{recursive:true,force:true});
});

test("store: single consumption, input validation and pruning of long-expired ids",()=>{
 const {dir,store}=fresh();
 const a={statementId:"a".repeat(32),ticketId:30,revision:1,expiresAt:1000};
 assert.equal(store.consumeAdmissionStatement(a,1000),true);
 assert.equal(store.consumeAdmissionStatement(a,1001),false);
 assert.equal(store.consumeAdmissionStatement({...a,statementId:"b".repeat(32)},1000+86400+1),true);
 assert.equal(store.consumeAdmissionStatement(a,1000+86400+1),true);// pruned (statement itself long expired)
 for(const bad of [{...a,statementId:"zz"},{...a,ticketId:0},{...a,revision:0},{...a,expiresAt:1.5}])
  assert.throws(()=>store.consumeAdmissionStatement(bad,1),/invalid admission statement/);
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("unknown extra fields, duplicate keys, non-canonical bytes and malformed JSON are refused",async()=>{
 assert.equal(await code(envelope(payload({extra:1}))),"admission_statement_invalid");
 assert.equal(await code(envelope(payload({ticket:{id:30,ready_revision:7,text_hash:BASE.textHash,x:1}}))),"admission_statement_invalid");
 const dupPayload=Buffer.from(canonicalize(payload()).replace('"issuer":"charon"','"issuer":"charon","issuer":"charon"'));
 assert.equal(await code(envelope(null,k1,{raw:dupPayload})),"admission_duplicate_key");
 const spaced=Buffer.from(canonicalize(payload()).replace(',"audience"',', "audience"'));
 assert.equal(await code(envelope(null,k1,{raw:spaced})),"admission_statement_not_canonical");
 const e=JSON.parse(envelope(payload()));
 assert.equal(await code(JSON.stringify({...e,extra:1})),"admission_statement_invalid");
 const {sig,...nosig}=e;assert.equal(await code(JSON.stringify(nosig)),"admission_statement_invalid");
 assert.equal(await code(JSON.stringify({...e,alg:"none"})),"admission_statement_invalid");
 assert.equal(await code(JSON.stringify({...e,sig:e.sig+"="})),"admission_statement_invalid");
 assert.equal(await code(`{"alg":"Ed25519","alg":"Ed25519","kid":"test-1","payload":"${e.payload}","sig":"${e.sig}"}`),"admission_duplicate_key");
 for(const junk of ["","{","[]","null","ï»¿{}",'{"a":1.5}','{"a":-1}','{"a":null}','{"a":01}','{"a":1e3}',"{\"a\":\"\u0001\"}",'{"a":"\\ud800"}',
   JSON.stringify(e)+" x",JSON.stringify(e)+"{}"])
  assert.ok((await code(junk)).startsWith("admission_"),"junk "+JSON.stringify(junk));
 assert.throws(()=>parseStrict(Buffer.from([0xff,0xfe])),{code:"admission_statement_invalid"});
 assert.throws(()=>parseStrict("[".repeat(10)+"]".repeat(10)),{code:"admission_statement_invalid"});
});

test("oversized input is refused before parsing",async()=>{
 assert.equal(await code("x".repeat(65537)),"admission_statement_too_large");
 assert.equal(await code(Buffer.alloc(0)),"admission_statement_too_large");
 assert.equal(await code(42),"admission_statement_invalid");
 const big=Buffer.from(JSON.stringify({a:"x".repeat(33000)}));
 assert.equal(await code(envelope(null,k1,{raw:big})),"admission_statement_too_large");
});

test("fetch failures fail closed with a stable code",async()=>{
 const {dir,store}=fresh();
 const mk=f=>createAdmissionAdapter({keys,ownerSubject:BASE.owner,store,now:()=>NOW,fetchStatement:f});
 await assert.rejects(mk(async()=>{throw Error("boom");}).admit(binding,repo,scope()),{code:"admission_statement_missing"});
 await assert.rejects(mk(async()=>{throw Object.assign(new Error("x"),{code:"leak"});}).admit(binding,repo,scope()),{code:"admission_statement_missing"});
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("adapter construction refuses incomplete configuration",()=>{
 const {dir,store}=fresh();
 const ok={keys,ownerSubject:BASE.owner,store,fetchStatement:()=>{}};
 createAdmissionAdapter(ok);
 for(const bad of [{keys:new Map()},{keys:null},{ownerSubject:""},{ownerSubject:undefined},{fetchStatement:null},{store:{}},{skewSeconds:-1},{skewSeconds:500}])
  assert.throws(()=>createAdmissionAdapter({...ok,...bad}),{code:"admission_config_invalid"});
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("key pinning refuses malformed operator key configuration",()=>{
 const good={kid:"a",public_key:k1.publicKey};
 for(const bad of [[],null,"x",[good,good],[{...good,extra:1}],[{kid:"A",public_key:k1.publicKey}],[{kid:"a",public_key:"AAAA"}],
   [{kid:"a",public_key:"!"}],Array.from({length:5},(_,i)=>({kid:"k"+i,public_key:k1.publicKey}))])
  assert.throws(()=>pinKeys(bad),{code:"admission_keys_invalid"});
});

test("file statement source: derived name, size, symlink and permission checks",async()=>{
 const dir=mkdtempSync(join(tmpdir(),"adm-src-"));
 const src=createFileStatementSource(dir);
 const name=`admission-30-${BASE.revision}-${BASE.textHash.slice(7)}.json`;
 await assert.rejects(async()=>src(binding),{code:"admission_statement_missing"});
 const env=envelope(payload());
 writeFileSync(join(dir,name),env,{mode:0o600});
 assert.equal(src(binding).toString(),env);
 for(const bad of [{...binding,ticketId:31},{...binding,revision:0},{...binding,textHash:"../../etc/passwd"},{...binding,revision:1.5}])
  assert.throws(()=>src(bad),{code:"admission_statement_missing"});
 chmodSync(join(dir,name),0o666);
 assert.throws(()=>src(binding),{code:"admission_source_unsafe"});
 chmodSync(join(dir,name),0o600);
 writeFileSync(join(dir,name),"x".repeat(70000),{mode:0o600});
 assert.throws(()=>src(binding),{code:"admission_statement_too_large"});
 const other=join(dir,"real.json");writeFileSync(other,env,{mode:0o600});
 const link=`admission-30-${BASE.revision+1}-${BASE.textHash.slice(7)}.json`;
 symlinkSync(other,join(dir,link));
 assert.throws(()=>src({...binding,revision:BASE.revision+1}),{code:"admission_statement_missing"});
 chmodSync(dir,0o777);
 assert.throws(()=>src(binding),{code:"admission_source_unsafe"});
 assert.throws(()=>createFileStatementSource("relative"),{code:"admission_config_invalid"});
 assert.throws(()=>createFileStatementSource(undefined),{code:"admission_config_invalid"});
 chmodSync(dir,0o700);rmSync(dir,{recursive:true,force:true});
});

test("env wiring: absent or invalid key config leaves the seam unconfigured; valid builds the adapter",()=>{
 const {dir,store}=fresh();
 const logs=[];const log=m=>logs.push(m);
 assert.equal(admissionSeamFromEnv({env:{},store,log}),undefined);
 const doc=JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]});
 const full={SYMPHONY_ADMISSION_KEYS:doc,SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner,SYMPHONY_ADMISSION_STATEMENT_DIR:dir};
 assert.equal(admissionSeamFromEnv({env:full,store,log}).configured,true);
 const keyFile=join(dir,"keys.json");writeFileSync(keyFile,doc);
 assert.equal(admissionSeamFromEnv({env:{...full,SYMPHONY_ADMISSION_KEYS:undefined,SYMPHONY_ADMISSION_KEYS_FILE:keyFile},store,log,now:()=>NOW}).configured,true);
 for(const bad of [{SYMPHONY_ADMISSION_OWNER_SUBJECT:undefined},{SYMPHONY_ADMISSION_STATEMENT_DIR:undefined},{SYMPHONY_ADMISSION_STATEMENT_DIR:"rel"},
   {SYMPHONY_ADMISSION_KEYS:"{"},{SYMPHONY_ADMISSION_KEYS:'{"keys":[],"x":1}'},{SYMPHONY_ADMISSION_KEYS:'{"keys":[]}'},
   {SYMPHONY_ADMISSION_KEYS_FILE:keyFile},{SYMPHONY_ADMISSION_KEYS:undefined,SYMPHONY_ADMISSION_KEYS_FILE:"rel.json"},
   {SYMPHONY_ADMISSION_KEYS:"x".repeat(9000)}])
  assert.equal(admissionSeamFromEnv({env:{...full,...bad},store,log}),undefined,JSON.stringify(Object.keys(bad)));
 assert.ok(logs.length>=8&&logs.every(l=>/^SESH_ADMISSION refused admission_[a-z_]+$/.test(l)));
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("dispatch wiring: stays admission_not_configured without keys; never enabled without the flag",async()=>{
 const {dir,store}=fresh();
 assert.deepEqual(startSeshDispatch({env:{SYMPHONY_ADMISSION_KEYS:"{}"},store,seams:{}}),{status:"disabled"});
 const on={SYMPHONY_SESH_DISPATCH:"enabled",SYMPHONY_BRIDGE_SECRET:"ab".repeat(32),SYMPHONY_BRIDGE_CONTROLLER_PORT:"18482",SYMPHONY_BRIDGE_ELIXIR_PORT:"18483"};
 const fetcher=async()=>new Response(JSON.stringify({id:30,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),description:"Write requirements"}));
 const a=startSeshDispatch({env:on,store,seams:{},fetcher,log:()=>{}});
 assert.equal(a.status,"enabled");
 assert.equal((await a.dispatcher.handle({id:30,ready_revision:1,text_hash:"sha256:"+"a".repeat(64)})).code,"admission_not_configured");
 a.server.close();
 // with keys configured admission is real AND the scope seam reads the verified statement, so validation is the next refusal
 const keyed={...on,SYMPHONY_ADMISSION_KEYS:JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]}),
  SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner,SYMPHONY_ADMISSION_STATEMENT_DIR:dir};
 const b=startSeshDispatch({env:keyed,store,seams:{},fetcher,log:()=>{}});
 assert.equal((await b.dispatcher.handle({id:30,ready_revision:1,text_hash:"sha256:"+"a".repeat(64)})).code,"validation_not_configured");
 b.server.close();
 store.close();rmSync(dir,{recursive:true,force:true});
});

test("committed vectors are current and every case verifies as declared",async()=>{
 const v=generate();
 assert.equal(readFileSync(VECTOR_PATH,"utf8"),JSON.stringify(v,null,2)+"\n");
 const pinned=pinKeys(v.pinned_keys);
 for(const c of v.cases){
  const {dir,store}=fresh();
  const adapter=createAdmissionAdapter({keys:pinned,ownerSubject:v.owner_subject,store,now:()=>v.now,fetchStatement:async()=>c.envelope});
  let got="allow";
  try{await adapter.admit({...v.binding,task:"t"},v.repo,v.scope);}catch(e){got=e.code;}
  assert.equal(got,c.expect,c.name);
  store.close();rmSync(dir,{recursive:true,force:true});
 }
});

test("verifyEnvelope alone: no private key material in production modules",()=>{
 for(const f of ["admission-statement.mjs","admission-adapter.mjs"]){
  const src=readFileSync(new URL("./"+f,import.meta.url),"utf8");
  assert.ok(!/createPrivateKey|crypto\.sign|\bsign\(/.test(src),f);
  assert.ok(!/admission-test-vectors/.test(src),f);
 }
 assert.ok(verifyEnvelope(envelope(payload()),keys));
});

// ---- scope lives in the signed statement ----
test("payload carries scope {files,newFiles}; statement scope must be self-consistent and policy-clean",async()=>{
 const p=payload();
 assert.deepEqual(p.scope,{files:["lib/a.ex","lib/b.ex"],newFiles:["lib/new.ex"]});
 assert.equal(p.file_scope_hash,scopeHash(p.scope.files,p.scope.newFiles));
 assert.equal(verifyEnvelope(envelope(p),keys).scope.files.length,2);
 const c=e=>code(envelope(e));
 assert.equal(await c(withoutKey(p,"scope")),"admission_statement_invalid");
 assert.equal(await c(payload({scope:{files:["lib/a.ex","lib/b.ex"],newFiles:[],extra:[]}})),"admission_statement_invalid");
 for(const bad of [[],"x",{files:"a",newFiles:[]},{files:["lib/a.ex"]},{newFiles:[]},{files:[1],newFiles:[]},{files:[],newFiles:["lib/a.ex"]}])
  assert.equal(await c(payload({scope:bad})),"admission_statement_invalid",JSON.stringify(bad));
 // sorted (UTF-16 order), strictly: unsorted lists are refused even when the hash would be right
 assert.equal(await c(scoped(["lib/b.ex","lib/a.ex"],[])),"admission_statement_invalid");
 assert.equal(await c(scoped(["lib/a.ex"],["lib/z.ex","lib/y.ex"])),"admission_statement_invalid");
 assert.deepEqual(verifyEnvelope(envelope(scoped(["lib/B.ex","lib/a.ex"],[])),keys).scope.files,["lib/B.ex","lib/a.ex"]);
 // hash recomputed from scope
 assert.equal(await c(payload({file_scope_hash:hex("lie")})),"admission_scope_invalid");
 assert.equal(await c(payload({scope:{files:["lib/a.ex","lib/b.ex"],newFiles:[]}})),"admission_scope_invalid");
 // policy: deny list, path rules, duplicates, overlap, count
 for(const f of [[".github/workflows/ci.yml"],[".claude/x.json"],[".env"],["a/.env.local"],["deploy/id.pem"],["../x"],["a/*.js"],["a.js","a.js"],["a","a/b"]])
  assert.equal(await c(scoped(f,[])),"admission_scope_invalid",f.join());
 assert.equal(await c(scoped(["lib/a.ex"],[".github/x"])),"admission_scope_invalid");
 assert.equal(await c(scoped(Array.from({length:17},(_,i)=>"lib/f"+String(i).padStart(2,"0")+".ex"),[])),"admission_scope_invalid");
 // lockfiles are not denied, but the controller scope still has to match the signed one
 const lock=scoped(["package-lock.json"],[]);
 const ls=setup(envelope(lock));
 await ls.adapter.admit(binding,repo,{files:["package-lock.json"],newFiles:[],fileScopeHash:scopeHash(["package-lock.json"],[])});ls.done();
});

test("readStatement: verified, bound, non-consuming; refuses missing, forged, wrong owner/ticket, expired",async()=>{
 const rd=(env,{b=binding,now=NOW,subject=BASE.owner}={})=>{
  const {dir,store}=fresh();
  const a=createAdmissionAdapter({keys,ownerSubject:subject,store,now:()=>now,fetchStatement:typeof env==="function"?env:async()=>env});
  return {a,store,done(){store.close();rmSync(dir,{recursive:true,force:true});},b};
 };
 const out=async(env,o)=>{const r=rd(env,o);try{return (await r.a.readStatement(r.b)).file_scope_hash;}catch(e){return e.code??"other:"+e.message;}finally{r.done();}};
 assert.equal(await out(envelope(payload())),fsh);
 // non-consuming: any number of reads, then admission still succeeds exactly once
 const r=rd(envelope(payload()));
 await r.a.readStatement(binding);await r.a.readStatement(binding);
 assert.equal((await r.a.admit(binding,repo,scope())).fileScopeHash,fsh);
 await assert.rejects(r.a.admit(binding,repo,scope()),{code:"admission_replayed"});
 r.done();
 assert.equal(await out(envelope(payload(),stranger)),"admission_unknown_kid");
 assert.equal(await out(envelope(payload(),{...k1,priv:stranger.priv})),"admission_signature_invalid");
 assert.equal(await out(envelope(payload({scope:{files:[".github/x"],newFiles:[]}}))),"admission_scope_invalid");
 assert.equal(await out(envelope(payload({initiating_subject:"someone-else"}))),"admission_binding_mismatch");
 assert.equal(await out(envelope(payload()),{subject:"other-owner"}),"admission_binding_mismatch");
 assert.equal(await out(envelope(payload({ticket:{id:30,ready_revision:BASE.revision+1,text_hash:BASE.textHash}}))),"admission_binding_mismatch");
 assert.equal(await out(envelope(payload({ticket:{id:30,ready_revision:BASE.revision,text_hash:"sha256:"+hex("o")}}))),"admission_binding_mismatch");
 assert.equal(await out(envelope(payload()),{b:{...binding,revision:BASE.revision+1}}),"admission_binding_mismatch");
 assert.equal(await out(envelope(payload()),{now:NOW+840}),"admission_expired");
 assert.equal(await out(envelope(payload({issued_at:NOW+31,expires_at:NOW+900}))),"admission_not_yet_valid");
 assert.equal(await out(envelope(payload()),{now:1.5}),"admission_clock_invalid");
 assert.equal(await out(async()=>{throw Error("none stored");}),"admission_statement_missing");
 assert.equal(await out(async()=>undefined),"admission_statement_invalid");
 for(const bad of [null,"x",{ticketId:31,revision:1,textHash:BASE.textHash},{ticketId:30,revision:0,textHash:BASE.textHash},{ticketId:30,revision:1,textHash:"nope"}])
  assert.equal(await out(envelope(payload()),{b:bad}),"admission_binding_mismatch");
});

test("a report effect is carried from the signature, and only agrees with itself",async()=>{
 const report={...reportScope},hash=hex(JSON.stringify(report)),live={...report,fileScopeHash:hash};
 const {effect,...plain}=report,plainHash=hex(JSON.stringify(plain));
 const signed=envelope(reporting());
 assert.equal(await code(signed,{scope:live}),"allow");
 assert.equal(await code(signed,{scope:{...plain,fileScopeHash:plainHash}}),"admission_binding_mismatch");
 assert.equal(await code(envelope(reporting(plain)),{scope:live}),"admission_binding_mismatch");
 const s=setup(signed);
 try{
  const {createScopeSeam}=await import("./scope-resolver.mjs");
  const resolved=await createScopeSeam({reader:s.adapter}).resolve(binding);
  assert.equal(resolved.effect,"report");
  assert.equal((await s.adapter.admit(binding,repo,resolved)).effect,"report");
 }finally{s.done();}
});

test("repository discovery is explicit in the signed scope and hash; a legacy admission cannot be upgraded",async()=>{
 const {fileScopeHash}=await import("./scope-policy.mjs");
 const expanded={files:[...BASE.files].sort(),newFiles:[...BASE.newFiles].sort(),readMode:"repository"};
 const hash=fileScopeHash(expanded),live={...expanded,fileScopeHash:hash};
 assert.notEqual(hash,fsh);
 const signed=envelope(payload({scope:expanded,file_scope_hash:hash}));
 assert.equal(await code(signed,{scope:live}),"allow");
 assert.equal(await code(signed),"admission_binding_mismatch");
 assert.equal(await code(envelope(payload()),{scope:live}),"admission_binding_mismatch");
 assert.equal(await code(envelope(payload({scope:{...expanded,readMode:"all"},file_scope_hash:hash})),{scope:live}),"admission_statement_invalid");
 const cannot=setup(signed);
 try{
  const {createScopeSeam}=await import("./scope-resolver.mjs");
  const resolved=await createScopeSeam({reader:cannot.adapter}).resolve(binding);
  assert.equal(resolved.readMode,"repository");
  assert.equal((await cannot.adapter.admit(binding,repo,resolved)).readMode,"repository");
 }finally{cannot.done();}
});
