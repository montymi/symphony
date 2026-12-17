import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {request} from "node:http";
import {openRunStore} from "./run-store.mjs";
import {pinKeys,AdmissionError} from "./admission-statement.mjs";
import {admissionSeamFromEnv,createStoreStatementSource,admissionConfigFromEnv} from "./admission-adapter.mjs";
import {createIntake,createIntakeServer,startAdmissionIntake,intakeSignature,INTAKE_PATH,TIMESTAMP_HEADER,SIGNATURE_HEADER,SECRET_RE} from "./admission-intake.mjs";
import {testKey,payload,envelope,scopeHash,BASE,NOW} from "./admission-test-vectors.mjs";
import {generate,DELIVERY_VECTOR_PATH,DELIVERY_SECRET} from "./admission-delivery-vector.mjs";

const k1=testKey("test-1"),stranger=testKey("unpinned-3");
const keys=pinKeys([{kid:k1.kid,public_key:k1.publicKey}]);
const SECRET=DELIVERY_SECRET;
const fresh=()=>{const dir=mkdtempSync(join(tmpdir(),"intake-"));const store=openRunStore(join(dir,"runs.sqlite"));return {dir,store,done(){store.close();rmSync(dir,{recursive:true,force:true});}};};
const hdr=(body,ts=NOW,secret=SECRET)=>({"content-type":"application/json",[TIMESTAMP_HEADER]:String(ts),[SIGNATURE_HEADER]:intakeSignature(secret,ts,body)});
function post(env,{body=Buffer.from(envelope(payload())),headers,method="POST",url=INTAKE_PATH,now=NOW}={}){
 const s=fresh();
 const handle=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:s.store,now:()=>now});
 const r=handle({method,url,headers:headers??hdr(body,now),body});
 return {r,s,handle,body};
}

test("committed delivery vector is current and every case behaves as stated",()=>{
 assert.equal(readFileSync(DELIVERY_VECTOR_PATH,"utf8"),JSON.stringify(generate(),null,2)+"\n");
 const v=JSON.parse(readFileSync(DELIVERY_VECTOR_PATH,"utf8"));
 assert.equal(v.secret_hex,DELIVERY_SECRET);
 for(const c of v.cases){
  const s=fresh();
  const handle=createIntake({secret:v.secret_hex,keys,ownerSubject:BASE.owner,store:s.store,now:()=>v.now});
  const r=handle({method:"POST",url:v.path,headers:{"content-type":"application/json",[v.timestamp_header]:c.timestamp,[v.signature_header]:c.signature},body:Buffer.from(c.body)});
  if(c.expect==="authentic")assert.ok([200,201].includes(r.status),c.name+" "+JSON.stringify(r));
  else assert.deepEqual([r.status,r.body.code],[401,"unauthorized"],c.name);
  s.done();
 }
});

test("a correctly authenticated, verifiable statement is stored and the adapter's source finds it",()=>{
 const {r,s,body}=post();
 assert.equal(r.status,201);assert.deepEqual(r.body,{status:"stored",statement_id:"0123456789abcdef0123456789abcdef"});
 const src=createStoreStatementSource(s.store);
 assert.deepEqual(src({ticketId:30,revision:BASE.revision,textHash:BASE.textHash}),body);
 assert.throws(()=>src({ticketId:30,revision:BASE.revision+1,textHash:BASE.textHash}),{code:"admission_statement_missing"});
 assert.throws(()=>src({ticketId:30,revision:BASE.revision,textHash:"sha256:"+"0".repeat(64)}),{code:"admission_statement_missing"});
 s.done();
});

test("identical re-delivery is idempotent, even after expiry; a different statement for the revision conflicts",()=>{
 const {r,s,handle,body}=post();
 assert.equal(r.status,201);
 const again=handle({method:"POST",url:INTAKE_PATH,headers:hdr(body),body});
 assert.deepEqual([again.status,again.body.status],[200,"duplicate"]);
 const other=Buffer.from(envelope(payload({statement_id:"f".repeat(32)})));
 const c=handle({method:"POST",url:INTAKE_PATH,headers:hdr(other),body:other});
 assert.deepEqual([c.status,c.body.code],[409,"conflict"]);
 // after expiry: the same bytes are acknowledged, anything else is refused as expired
 const late=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:s.store,now:()=>NOW+900});
 assert.equal(late({method:"POST",url:INTAKE_PATH,headers:hdr(body,NOW+900),body}).status,200);
 const next=Buffer.from(envelope(payload({ticket:{id:30,ready_revision:BASE.revision+1,text_hash:BASE.textHash},statement_id:"e".repeat(32)})));
 assert.deepEqual(late({method:"POST",url:INTAKE_PATH,headers:hdr(next,NOW+900),body:next}).body.code,"admission_expired");
 assert.equal(late({method:"POST",url:INTAKE_PATH,headers:hdr(other,NOW+900),body:other}).body.code,"admission_expired");
 s.done();
});

test("a statement id already consumed or already stored for another revision is a conflict",()=>{
 const {s,handle}=post();
 const reuse=Buffer.from(envelope(payload({ticket:{id:30,ready_revision:BASE.revision+1,text_hash:BASE.textHash}})));
 assert.equal(handle({method:"POST",url:INTAKE_PATH,headers:hdr(reuse),body:reuse}).status,409);
 const t=fresh();
 t.store.consumeAdmissionStatement({statementId:"0123456789abcdef0123456789abcdef",ticketId:30,revision:BASE.revision,expiresAt:NOW+840},NOW);
 const h=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:t.store,now:()=>NOW});
 const body=Buffer.from(envelope(payload()));
 assert.equal(h({method:"POST",url:INTAKE_PATH,headers:hdr(body),body}).status,409);
 s.done();t.done();
});

test("authentication is checked before the statement is read; every failure is the same 401",()=>{
 const body=Buffer.from(envelope(payload()));
 const good=hdr(body);
 const cases=[
  {...good,[SIGNATURE_HEADER]:undefined},{...good,[TIMESTAMP_HEADER]:undefined},
  {...good,[SIGNATURE_HEADER]:intakeSignature(SECRET,NOW,Buffer.from("x"))},
  {...good,[SIGNATURE_HEADER]:intakeSignature("1".repeat(64),NOW,body)},
  hdr(body,NOW-301),hdr(body,NOW+301),{...good,[TIMESTAMP_HEADER]:"0001800000000"},{...good,[TIMESTAMP_HEADER]:"1.8e9"}
 ];
 for(const h of cases){const {r,s}=post(null,{body,headers:h});assert.deepEqual([r.status,r.body.code],[401,"unauthorized"]);assert.equal(s.store.getAdmissionEnvelope({ticketId:30,revision:BASE.revision,textHash:BASE.textHash}),undefined);s.done();}
});

test("route, method and media type are fixed",()=>{
 const body=Buffer.from(envelope(payload()));
 let x=post(null,{body,url:"/"});assert.equal(x.r.status,404);x.s.done();
 x=post(null,{body,method:"GET"});assert.equal(x.r.status,405);x.s.done();
 x=post(null,{body,headers:{...hdr(body),"content-type":"text/plain"}});assert.equal(x.r.status,415);x.s.done();
});

test("an authentic delivery of a statement that does not verify is refused and never stored",()=>{
 const refusals={
  wrong_key:[envelope(payload(),stranger),"admission_unknown_kid"],
  bad_json:["{not json","admission_statement_invalid"],
  // a repo the policy does not name is no authority, whatever it is signed as; a bad ticket id is not a ticket
  foreign_repo:[envelope(payload({repo:"evil/other"})),"admission_statement_invalid"],
  malformed_repo:[envelope(payload({repo:"montymi/x/y"})),"admission_statement_invalid"],
  bad_ticket:[envelope(payload({ticket:{id:0,ready_revision:7,text_hash:BASE.textHash}})),"admission_binding_mismatch"],
  other_owner:[envelope(payload({initiating_subject:"someone-else"})),"admission_binding_mismatch"],
  service_denied:[envelope(payload({service_authorized:false})),"admission_service_denied"],
  bad_grants:[envelope(payload({service:{id:"symphony",styx_subject:"1",grants:["sesh.claim@1","sesh.submit@1","sesh.tickets@1"]}})),"admission_service_denied"],
  fewer_grants:[envelope(payload({service:{id:"symphony",styx_subject:"404153149151043513",grants:["sesh.claim@1"]}})),"admission_service_denied"],
  user_denied:[envelope(payload({user_authorized:false})),"admission_user_denied"],
  future:[envelope(payload({issued_at:NOW+500,expires_at:NOW+900})),"admission_not_yet_valid"],
  expired:[envelope(payload({issued_at:NOW-1000,expires_at:NOW-1})),"admission_expired"],
  empty:["","admission_statement_too_large"]
 };
 for(const [name,[env,code]] of Object.entries(refusals)){
  const body=Buffer.from(env);const {r,s}=post(null,{body});
  assert.deepEqual([name,r.status,r.body.code],[name,422,code]);
  s.done();
 }
});

test("a store failure is a 503 and stores nothing",()=>{
 const s=fresh();
 const failing={putAdmissionEnvelope(){throw Error("disk");},getAdmissionEnvelope(){throw Error("disk");}};
 const body=Buffer.from(envelope(payload()));
 const h=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:failing,now:()=>NOW});
 assert.deepEqual([h({method:"POST",url:INTAKE_PATH,headers:hdr(body),body}).status],[503]);
 const late=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:failing,now:()=>NOW+900});
 assert.equal(late({method:"POST",url:INTAKE_PATH,headers:hdr(body,NOW+900),body}).status,503);
 assert.throws(()=>createStoreStatementSource({}),{code:"admission_config_invalid"});
 assert.throws(()=>createStoreStatementSource(failing)({ticketId:30,revision:7,textHash:BASE.textHash}),{code:"admission_statement_missing"});
 s.done();
});

test("construction and signing refuse bad input",()=>{
 const s=fresh();
 const base={secret:SECRET,keys,ownerSubject:BASE.owner,store:s.store};
 for(const bad of [{secret:"short"},{secret:undefined},{keys:new Map()},{keys:{}},{ownerSubject:""},{ownerSubject:5},{store:{}}])
  assert.throws(()=>createIntake({...base,...bad}),{code:"admission_config_invalid"});
 assert.ok(createIntake({...base}));
 assert.throws(()=>intakeSignature("zz",NOW,Buffer.from("x")),{code:"admission_config_invalid"});
 assert.throws(()=>intakeSignature(SECRET,"abc",Buffer.from("x")),{code:"admission_config_invalid"});
 assert.throws(()=>intakeSignature(SECRET,NOW,"x"),{code:"admission_config_invalid"});
 assert.ok(SECRET_RE.test(SECRET));
 s.done();
});

test("store: envelopes are validated, immutable and pruned after expiry plus a day",()=>{
 const s=fresh();
 const e={ticketId:30,revision:1,textHash:BASE.textHash,statementId:"a".repeat(32),expiresAt:NOW+10,envelope:Buffer.from("x")};
 for(const bad of [{ticketId:0},{revision:0},{textHash:"x"},{statementId:"A".repeat(32)},{expiresAt:1.5},{envelope:"x"},{envelope:Buffer.alloc(0)}])
  assert.throws(()=>s.store.putAdmissionEnvelope({...e,...bad},NOW),/invalid admission envelope/);
 assert.throws(()=>s.store.putAdmissionEnvelope(e,1.5),/invalid admission envelope/);
 assert.equal(s.store.putAdmissionEnvelope(e,NOW),"stored");
 assert.equal(s.store.putAdmissionEnvelope({...e,textHash:"sha256:"+"1".repeat(64)},NOW),"conflict");
 assert.equal(s.store.putAdmissionEnvelope(e),"duplicate");
 assert.equal(s.store.putAdmissionEnvelope({...e,revision:2,statementId:"b".repeat(32)},NOW+10+86401),"stored");
 assert.equal(s.store.getAdmissionEnvelope(e),undefined);
 s.done();
});

function over(server,{body,headers,method="POST",path=INTAKE_PATH}){
 return new Promise((res,rej)=>{
  const q=request({host:"127.0.0.1",port:server.address().port,method,path,headers},r=>{let t="";r.on("data",c=>t+=c);r.on("end",()=>res({status:r.statusCode,body:t?JSON.parse(t):undefined}));});
  q.on("error",rej);if(body)q.write(body);q.end();
 });
}
test("over HTTP: authentic delivery stores; oversize and declared-oversize bodies are 413 before any parsing",async()=>{
 const s=fresh();
 const server=createIntakeServer({secret:SECRET,keys,ownerSubject:BASE.owner,store:s.store,now:()=>NOW});
 await new Promise(r=>server.listen(0,"127.0.0.1",r));
 const body=Buffer.from(envelope(payload()));
 const ok=await over(server,{body,headers:hdr(body)});
 assert.deepEqual([ok.status,ok.body.status],[201,"stored"]);
 const big=Buffer.alloc(70000,97);
 assert.equal((await over(server,{body:big,headers:{...hdr(big),"content-length":String(big.length)}})).status,413);
 // chunked (no content-length) oversize
 const chunked=await new Promise(res=>{const q=request({host:"127.0.0.1",port:server.address().port,method:"POST",path:INTAKE_PATH,headers:{"content-type":"application/json","transfer-encoding":"chunked"}},r=>{r.resume();res(r.statusCode);});q.on("error",()=>res(0));q.write(Buffer.alloc(40000,97));q.write(Buffer.alloc(40000,97));q.end();});
 assert.ok([413,0].includes(chunked));
 assert.equal((await over(server,{headers:{"content-type":"application/json"},method:"GET"})).status,405);
 await new Promise(r=>server.close(r));s.done();
});

test("startAdmissionIntake: disabled without the secret; refuses bad config; enabled binds privately",async()=>{
 const s=fresh();
 const logs=[];
 const env={SYMPHONY_ADMISSION_KEYS:JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]}),SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner,SYMPHONY_ADMISSION_INTAKE_SECRET:SECRET,SYMPHONY_ADMISSION_INTAKE_HOST:"127.0.0.1",SYMPHONY_ADMISSION_INTAKE_PORT:"18484"};
 assert.deepEqual(startAdmissionIntake({env:{},store:s.store}),{status:"disabled"});
 assert.deepEqual(startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_INTAKE_SECRET:""},store:s.store}),{status:"disabled"});
 for(const bad of [{SYMPHONY_ADMISSION_INTAKE_SECRET:"short"},{SYMPHONY_ADMISSION_INTAKE_PORT:"8080"},{SYMPHONY_ADMISSION_INTAKE_PORT:"80"},{SYMPHONY_ADMISSION_INTAKE_PORT:"99999"},{SYMPHONY_ADMISSION_INTAKE_PORT:"x"},{SYMPHONY_ADMISSION_INTAKE_HOST:"192.0.2.1"},{PORT:"18484"}])
  assert.deepEqual(startAdmissionIntake({env:{...env,...bad},store:s.store}),{status:"refused",code:"invalid_intake_config"});
 assert.deepEqual(startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_KEYS:undefined},store:s.store}),{status:"refused",code:"admission_config_invalid"});
 assert.deepEqual(startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_OWNER_SUBJECT:""},store:s.store}),{status:"refused",code:"admission_config_invalid"});
 assert.deepEqual(startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_KEYS:"{"},store:s.store}),{status:"refused",code:"admission_statement_invalid"});
 const a=startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_INTAKE_PORT:undefined,SYMPHONY_ADMISSION_INTAKE_HOST:"127.0.0.1"},store:s.store,log:m=>logs.push(m)});
 assert.equal(a.status,"enabled");assert.equal(a.port,8084);
 // a second listener on the same port degrades to a log line, never a crash
 const b=startAdmissionIntake({env:{...env,SYMPHONY_ADMISSION_INTAKE_PORT:"8084",SYMPHONY_ADMISSION_INTAKE_HOST:"127.0.0.1"},store:s.store,log:m=>logs.push(m),now:()=>NOW});
 await new Promise(r=>setTimeout(r,200));
 assert.deepEqual(logs,["SESH_ADMISSION_INTAKE refused listen_failed"]);
 a.server.close();b.server.close();
 const body=Buffer.from(envelope(payload()));
 const c=startAdmissionIntake({env,store:s.store,now:()=>NOW});
 await new Promise(r=>c.server.once("listening",r));
 assert.equal((await over(c.server,{body,headers:hdr(body)})).status,201);
 await new Promise(r=>c.server.close(r));
 s.done();
});

test("end to end: a delivered statement is admitted once through the real adapter; replay and swap are refused",async()=>{
 const s=fresh();
 const env={SYMPHONY_ADMISSION_KEYS:JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]}),SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner,SYMPHONY_ADMISSION_INTAKE_SECRET:SECRET};
 const adapter=admissionSeamFromEnv({env,store:s.store,now:()=>NOW});
 const binding={ticketId:30,revision:BASE.revision,textHash:BASE.textHash,task:"t"};
 const repo={name:"montymi/sesh",commit:BASE.commit};
 const scope=()=>({files:[...BASE.files],newFiles:[...BASE.newFiles],fileScopeHash:scopeHash(BASE.files,BASE.newFiles)});
 await assert.rejects(adapter.admit(binding,repo,scope()),{code:"admission_statement_missing"});
 const body=Buffer.from(envelope(payload()));
 const h=createIntake({secret:SECRET,keys,ownerSubject:BASE.owner,store:s.store,now:()=>NOW});
 assert.equal(h({method:"POST",url:INTAKE_PATH,headers:hdr(body),body}).status,201);
 const ev=await adapter.admit(binding,repo,scope());
 assert.equal(ev.subject,BASE.owner);
 await assert.rejects(adapter.admit(binding,repo,scope()),{code:"admission_replayed"});
 // re-delivery after consumption is acknowledged but never makes it admissible again
 assert.equal(h({method:"POST",url:INTAKE_PATH,headers:hdr(body),body}).status,200);
 await assert.rejects(adapter.admit(binding,repo,scope()),{code:"admission_replayed"});
 // a different ticket text cannot be admitted with the stored statement
 await assert.rejects(adapter.admit({...binding,textHash:"sha256:"+"9".repeat(64)},repo,scope()),{code:"admission_statement_missing"});
 s.done();
});

test("env: directory and intake are exclusive; either alone configures; neither refuses",()=>{
 const s=fresh();
 const base={SYMPHONY_ADMISSION_KEYS:JSON.stringify({keys:[{kid:k1.kid,public_key:k1.publicKey}]}),SYMPHONY_ADMISSION_OWNER_SUBJECT:BASE.owner};
 const logs=[];const log=m=>logs.push(m);
 assert.equal(admissionSeamFromEnv({env:{...base,SYMPHONY_ADMISSION_INTAKE_SECRET:SECRET,SYMPHONY_ADMISSION_STATEMENT_DIR:s.dir},store:s.store,log}),undefined);
 assert.equal(admissionSeamFromEnv({env:base,store:s.store,log}),undefined);
 assert.ok(admissionSeamFromEnv({env:{...base,SYMPHONY_ADMISSION_STATEMENT_DIR:s.dir},store:s.store,log}));
 assert.equal(logs.length,2);
 assert.throws(()=>admissionConfigFromEnv({}),{code:"admission_config_invalid"});
 assert.ok(admissionConfigFromEnv(base).keys.size);
 s.done();
});
