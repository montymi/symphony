import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {openRunStore} from "./run-store.mjs";
import {createCandidateCheckpoints,checkpointKey} from "./candidate-checkpoints.mjs";
import {planRun} from "./lifecycle.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {blobId,treeId,commitId} from "./git-objects.mjs";

const KEY="a1".repeat(32),ADMISSION="b".repeat(64),BASE="c".repeat(40);
function fixture(t,{key=KEY,enabled=true,stopped=true,revoked=true,modelState}={}){
 const dir=mkdtempSync(join(tmpdir(),"candidate-checkpoint-")),path=join(dir,"runs.sqlite"),now=Date.now();
 const scope={files:["app.py"],newFiles:["tests.py"]},scopeHash=fileScopeHash(scope),repo={name:"montymi/sesh",commit:BASE};
 const store=openRunStore(path,enabled?{candidateCheckpointKey:key}:{});
 const claim={service:"symphony",id:30,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(now+180000).toISOString()};
 claim.nonce=store.prepareClaim({ticketId:30,revision:1,textHash:claim.text_hash,repo:repo.name,commit:BASE,
  admissionDigest:ADMISSION,evidence:JSON.stringify({fileScopeHash:scopeHash})},now);
 const plan=planRun(claim,repo,now),run=plan.name;
 store.reserve(plan,claim,now);store.mark("starting",run,"reserved",now);store.mark("running",run,"starting",now);
 const token=store.grantBroker(run,{models:["test"],maxOutputTokens:10,totalUnits:10000,reads:2,calls:2,files:scope.files},now);
 store.grantSpend(run,1000,now);
 if(modelState){
  const db=new DatabaseSync(path);
  try{db.prepare("INSERT INTO model_calls VALUES(?,?,?,?,NULL,NULL,'',?,?,?)").run(run,"1".repeat(32),"2".repeat(64),modelState,now+120000,now,now);}
  finally{db.close();}
 }
 if(revoked)store.revokeBroker(run);
 if(stopped){store.mark("stopping",run,"running",now);store.mark("stopped",run,"stopping",now);}
 const replacements={"app.py":"print('synthetic candidate content')\n","tests.py":"assert True\n"};
 const blobs=Object.values(replacements).map(content=>({content,sha:blobId(content)}));
 const tree=Object.entries(replacements).map(([path,content])=>({path,sha:blobId(content),mode:"100644",type:"blob"}));
 const root=treeId(tree),person={name:"test",email:"test@example.test",date:"2026-12-20T12:00:00Z"};
 const commit={tree:root,parents:[BASE],message:"candidate\n",author:person,committer:person};
 const prepared={version:1,run,repo:repo.name,ticketId:30,revision:1,claimId:1,textHash:claim.text_hash,expiresAt:plan.expiresAt,
  base:BASE,baseTree:"d".repeat(40),tree:root,head:commitId(commit),commit,scope,payload:{blobs,trees:[{sha:root,tree}]}};
 const binding={repo:repo.name,ticketId:30,revision:1,textHash:claim.text_hash,base:BASE,scopeHash,admissionDigest:ADMISSION,claimId:1,expiresAt:plan.expiresAt};
 let closed=false;
 t.after(()=>{if(!closed)store.close();rmSync(dir,{recursive:true,force:true});});
 return {path,now,store,run,prepared,replacements,binding,token,close(){store.close();closed=true;}};
}
function diagnostic(path,key=KEY){
 const db=new DatabaseSync(path);db.exec("PRAGMA foreign_keys=ON");
 return {db,checkpoints:createCandidateCheckpoints(db,checkpointKey(key))};
}
test("explicit key only; no checkpoint by default, malformed key refuses",t=>{
 const f=fixture(t,{enabled:false});
 assert.equal(f.store.saveCandidateCheckpoint(f.run,f.prepared,f.replacements,f.now),undefined);
 const {db}=diagnostic(f.path);
 try{assert.equal(db.prepare("SELECT count(*) n FROM candidate_checkpoints").get().n,0);}finally{db.close();}
 assert.throws(()=>checkpointKey("bad"),/invalid checkpoint key/);
});
test("encrypted candidate survives controller restart; canonical identity and exact file bytes",t=>{
 const f=fixture(t);
 const id=f.store.saveCandidateCheckpoint(f.run,f.prepared,f.replacements,f.now);
 assert.match(id,/^[0-9a-f]{64}$/);
 assert.equal(f.store.saveCandidateCheckpoint(f.run,f.prepared,{"tests.py":f.replacements["tests.py"],"app.py":f.replacements["app.py"]},f.now+1),id);
 f.close();
 // Reopen the durable DB via an independent connection, not any retained memory.
 const {db,checkpoints}=diagnostic(f.path);
 try{
  const restored=checkpoints.read(f.run,id,f.binding,f.now+2);
  assert.deepEqual({...restored.replacements},f.replacements);
  assert.equal(restored.manifest.tree,f.prepared.tree);assert.equal(restored.manifest.head,f.prepared.head);
  assert.equal(restored.manifest.scopeHash,f.binding.scopeHash);assert.equal(restored.manifest.kind,"candidate-only");
  assert.equal(restored.manifest.budget.remainingMicrodollars,1000);
  assert.equal(restored.manifest.settlement.brokerRevoked,true);
  assert.equal(restored.manifest.parent,null);
  const encrypted=db.prepare("SELECT envelope FROM candidate_checkpoint_blobs").all();
  assert.equal(encrypted.length,2);
  for(const r of encrypted)assert.equal(Buffer.from(r.envelope).includes(Buffer.from("synthetic candidate content")),false);
  assert.equal(readFileSync(f.path).includes(Buffer.from("synthetic candidate content")),false);
  assert.equal(readFileSync(f.path).includes(Buffer.from(KEY)),false);
  for(const changed of [{revision:2},{textHash:"sha256:"+"0".repeat(64)},{scopeHash:"0".repeat(64)},{base:"0".repeat(40)},{admissionDigest:"0".repeat(64)},{claimId:2},{expiresAt:f.now}])
   assert.throws(()=>checkpoints.read(f.run,id,{...f.binding,...changed},f.now+2),/candidate_checkpoint_refused/);
  assert.throws(()=>checkpoints.read(f.run,id,f.binding,f.binding.expiresAt),/candidate_checkpoint_refused/);
 }finally{db.close();}
 const wrong=diagnostic(f.path,"b1".repeat(32));
 try{assert.throws(()=>wrong.checkpoints.read(f.run,id,f.binding,f.now+2),/candidate_checkpoint_refused/);}finally{wrong.db.close();}
});
test("missing content, tampering and expiration refuse; retention removes child blobs",t=>{
 const f=fixture(t),id=f.store.saveCandidateCheckpoint(f.run,f.prepared,f.replacements,f.now);
 f.close();const {db,checkpoints}=diagnostic(f.path);
 try{
  const r=db.prepare("SELECT id,envelope FROM candidate_checkpoint_blobs WHERE run_name=? LIMIT 1").get(f.run);
  const tampered=Buffer.from(r.envelope);tampered[15]^=1;
  db.prepare("UPDATE candidate_checkpoint_blobs SET envelope=? WHERE run_name=? AND id=?").run(tampered,f.run,r.id);
  assert.throws(()=>checkpoints.read(f.run,id,f.binding,f.now+1),/candidate_checkpoint_refused/);
  db.prepare("DELETE FROM candidate_checkpoint_blobs WHERE run_name=? AND id=?").run(f.run,r.id);
  assert.throws(()=>checkpoints.read(f.run,id,f.binding,f.now+1),/candidate_checkpoint_refused/);
  checkpoints.prune(f.now+14*24*3600*1000);
  assert.equal(db.prepare("SELECT count(*) n FROM candidate_checkpoints").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM candidate_checkpoint_blobs").get().n,0);
 }finally{db.close();}
});
test("unsettled execution, unknown model outcome, revoked scope and changed trees refuse before writing",t=>{
 const f=fixture(t,{stopped:false,revoked:false});
 assert.throws(()=>f.store.saveCandidateCheckpoint(f.run,f.prepared,f.replacements,f.now),/candidate_checkpoint_refused/);
 f.store.revokeBroker(f.run);f.store.mark("stopping",f.run,"running",f.now);f.store.mark("stopped",f.run,"stopping",f.now);
 for(const [p,r] of [[{...f.prepared,revision:2},f.replacements],[{...f.prepared,tree:"0".repeat(40)},f.replacements],
  [f.prepared,{...f.replacements,"outside.py":"disallowed"}],[f.prepared,{...f.replacements,"app.py":"x".repeat(262145)}],
  [f.prepared,{...f.replacements,"app.py":"different"}],[{...f.prepared,scope:{...f.prepared.scope,readMode:"repository"}},f.replacements]])
  assert.throws(()=>f.store.saveCandidateCheckpoint(f.run,p,r,f.now),/candidate_checkpoint_refused/);
 const db=new DatabaseSync(f.path);
 try{
  db.prepare("INSERT INTO model_calls VALUES(?,?,?,'unknown',NULL,NULL,'unknown',?,?,?)").run(f.run,"1".repeat(32),"2".repeat(64),f.now+10000,f.now,f.now);
  assert.throws(()=>f.store.saveCandidateCheckpoint(f.run,f.prepared,f.replacements,f.now),/candidate_checkpoint_refused/);
  assert.equal(db.prepare("SELECT count(*) n FROM candidate_checkpoints").get().n,0);
 }finally{db.close();}
});

test("settled calls survive tombstone cleanup as a hash, unknown calls prevent a checkpoint",t=>{
 const good=fixture(t,{modelState:"succeeded"}),bad=fixture(t,{modelState:"unknown"});
 assert.match(good.store.saveCandidateCheckpoint(good.run,good.prepared,good.replacements,good.now),/^[0-9a-f]{64}$/);
 assert.throws(()=>bad.store.saveCandidateCheckpoint(bad.run,bad.prepared,bad.replacements,bad.now),/candidate_checkpoint_refused/);
});
