// Controller-private candidate checkpoint. Not a continuation, grant, delivery
// intent, or proof of validation. No browser or broker route reads these tables.
import {createHash,randomBytes,createCipheriv,createDecipheriv} from "node:crypto";
import {blobId,treeId,commitId} from "./git-objects.mjs";
import {checkScopePaths,fileScopeHash} from "./scope-policy.mjs";
import {currentBinding,previousRun,matchingPrior} from "./resume-binding.mjs";
const sha=value=>createHash("sha256").update(value).digest("hex");
const hex=(v,n)=>typeof v==="string"&&v.length===n&&/^[0-9a-f]+$/.test(v);
const integer=v=>Number.isSafeInteger(v)&&v>=0;
const fail=()=>{throw Error("candidate_checkpoint_refused");};
const TTL=14*24*3600*1000,MAX_TOTAL=64*1024*1024,MAX_FILES=16,MAX_FILE=262144,MAX_STATE=1048576;
const MAX_MANIFEST=32768;
const encode=v=>Buffer.from(JSON.stringify(v),"utf8");
const exact=(v,fields)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join()===fields.split(",").sort().join();
export function checkpointKey(value){
 if(value===undefined)return undefined;
 if(!hex(value,64))throw Error("invalid checkpoint key");
 return Buffer.from(value,"hex");
}
const aad=(run,kind,id)=>Buffer.from("symphony:candidate-checkpoint:v1:"+run+":"+kind+":"+id);
function seal(key,run,kind,id,bytes){
 const nonce=randomBytes(12),cipher=createCipheriv("aes-256-gcm",key,nonce);
 cipher.setAAD(aad(run,kind,id));
 return Buffer.concat([nonce,cipher.update(bytes),cipher.final(),cipher.getAuthTag()]);
}
function unseal(key,run,kind,id,value,max){
 const bytes=Buffer.from(value);
 if(bytes.length<28||bytes.length>max+28)fail();
 const cipher=createDecipheriv("aes-256-gcm",key,bytes.subarray(0,12));
 cipher.setAAD(aad(run,kind,id));cipher.setAuthTag(bytes.subarray(bytes.length-16));
 const plain=Buffer.concat([cipher.update(bytes.subarray(12,bytes.length-16)),cipher.final()]);
 if(sha(plain)!==id)fail();
 return plain;
}
// Candidate tree is already prepared by the trusted writer. Recheck its Git
// object identities and resolve every changed path against that exact root.
function candidateFiles(plan,replacements){
 const {files,newFiles}=plan.scope;
 checkScopePaths(files,newFiles);
 const allowed=new Set([...files,...newFiles]),added=new Set(newFiles);
 if(!replacements||typeof replacements!=="object"||Array.isArray(replacements))fail();
 const paths=Object.keys(replacements).sort();
 if(!paths.length||paths.length>MAX_FILES||paths.some(p=>!allowed.has(p)))fail();
 const trees=plan.payload?.trees,blobs=plan.payload?.blobs;
 if(!Array.isArray(trees)||!trees.length||trees.length>321||!Array.isArray(blobs)||blobs.length!==paths.length||
    plan.commit?.tree!==plan.tree||plan.commit?.parents?.[0]!==plan.base||commitId(plan.commit)!==plan.head)fail();
 const byTree=new Map(),byBlob=new Map();
 for(const t of trees){
  if(!Array.isArray(t.tree)||treeId(t.tree)!==t.sha)fail();
  byTree.set(t.sha,t.tree);
 }
 for(const b of blobs){
  if(typeof b.content!=="string"||blobId(b.content)!==b.sha)fail();
  byBlob.set(b.sha,b.content);
 }
 let total=0;const content=new Map(),entries=[];
 for(const path of paths){
  const value=replacements[path];
  if(typeof value!=="string"||!value.isWellFormed()||value.includes("\0"))fail();
  const bytes=Buffer.from(value),id=sha(bytes),gitBlob=blobId(value);
  total+=bytes.length;if(bytes.length>MAX_FILE||total>MAX_STATE||byBlob.get(gitBlob)!==value)fail();
  let dir=byTree.get(plan.tree),parts=path.split("/"),entry;
  for(let i=0;i<parts.length;i++){
   entry=dir?.find(e=>e.path===parts[i]);
   if(i<parts.length-1){if(entry?.type!=="tree"||entry.mode!=="040000")fail();dir=byTree.get(entry.sha);}
  }
  if(entry?.type!=="blob"||!["100644","100755"].includes(entry.mode)||entry.sha!==gitBlob||
     (added.has(path)&&entry.mode!=="100644"))fail();
  entries.push({path,id,gitBlob,mode:entry.mode,bytes:bytes.length,created:added.has(path)});
  content.set(id,bytes);
 }
 return {entries,content};
}
// Atomic operations are called inside the existing run-store's BEGIN IMMEDIATE
// transaction. Content IDs are deterministic; ciphertext is randomly nonced and
// scoped to its run and kind. No cross-run deduplication or plaintext payloads.
export function createCandidateCheckpoints(db,key){
 db.exec(`CREATE TABLE IF NOT EXISTS candidate_checkpoints (
  run_name TEXT PRIMARY KEY REFERENCES runs(name), id TEXT NOT NULL,
  envelope BLOB NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS candidate_checkpoint_blobs (
  run_name TEXT NOT NULL REFERENCES candidate_checkpoints(run_name) ON DELETE CASCADE,
  id TEXT NOT NULL, envelope BLOB NOT NULL, PRIMARY KEY(run_name,id)
 ) STRICT;
 CREATE TABLE IF NOT EXISTS candidate_checkpoint_fences (
  run_name TEXT PRIMARY KEY REFERENCES runs(name), at INTEGER NOT NULL,
  operations_hash TEXT NOT NULL, model_calls_hash TEXT NOT NULL, model_identities_hash TEXT NOT NULL
 ) STRICT;
 CREATE TABLE IF NOT EXISTS candidate_checkpoint_reuses (
  run_name TEXT PRIMARY KEY REFERENCES runs(name), source_run TEXT NOT NULL REFERENCES runs(name), source_id TEXT NOT NULL
 ) STRICT;`);
 const prune=now=>{
  db.prepare("DELETE FROM candidate_checkpoints WHERE expires_at<=?").run(now);
  db.prepare("DELETE FROM candidate_checkpoint_fences WHERE at<=?").run(now-TTL);
 };
 const operations=run=>db.prepare("SELECT request_id,kind,reserved_units FROM broker_requests WHERE run_name=? ORDER BY request_id").all(run);
 const modelCalls=run=>db.prepare("SELECT request_id,state,fingerprint FROM model_calls WHERE run_name=? ORDER BY request_id").all(run);
 const identities=calls=>calls.map(({request_id,fingerprint})=>({request_id,fingerprint}));
 const unsettled=run=>db.prepare("SELECT 1 FROM spend_reservations s WHERE s.run_name=? AND NOT EXISTS (SELECT 1 FROM model_usage u WHERE u.run_name=s.run_name AND u.request_id=s.request_id)").get(run);
 // Lifecycle clears every model call to an expired tombstone during stopping,
 // including already settled ones. Preserve only terminal-state evidence before
 // that destructive cleanup; never keep model requests or responses.
 function fence(run,now){
  if(!key)return;
  prune(now);
  const grant=db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(run);
  const calls=modelCalls(run);
  if(grant?.revoked!==1||unsettled(run)||calls.some(c=>!["succeeded","failed"].includes(c.state)))return;
  db.prepare("INSERT OR IGNORE INTO candidate_checkpoint_fences VALUES(?,?,?,?,?)").run(run,now,
   sha(encode(operations(run))),sha(encode(calls)),sha(encode(identities(calls))));
 }
 const row=run=>db.prepare("SELECT * FROM candidate_checkpoints WHERE run_name=?").get(run);
 // Controller storage diagnostic only. There is deliberately no public or
 // worker integration of this reader; the caller supplies an independently
 // verified exact admission binding, not a checkpoint-supplied grant.
 function read(run,id,binding,now,historical=false){
  try{
   if(!key||!integer(now)||!hex(id,64))fail();
   const saved=row(run);
   if(!saved||saved.id!==id||saved.expires_at<=now||
      saved.created_at>now||saved.expires_at!==saved.created_at+TTL)fail();
   const bytes=unseal(key,run,"manifest",id,saved.envelope,MAX_MANIFEST);
   const m=JSON.parse(bytes.toString("utf8"));
   if(m.version!==1||m.kind!=="candidate-only"||m.run!==run||m.checkpointAt!==saved.created_at||!binding||
      !integer(binding.expiresAt)||(!historical&&binding.expiresAt<=now)||
      m.repo!==binding.repo||m.ticketId!==binding.ticketId||m.revision!==binding.revision||
      m.textHash!==binding.textHash||m.base!==binding.base||m.scopeHash!==binding.scopeHash||
      m.admissionDigest!==binding.admissionDigest||m.claimId!==binding.claimId||m.claimExpiresAt!==binding.expiresAt||
      !Array.isArray(m.files)||!m.files.length||m.files.length>MAX_FILES)fail();
   const replacements=Object.create(null),seen=new Set();let total=0;
   for(const f of m.files){
    if(!exact(f,"path,id,gitBlob,mode,bytes,created")||seen.has(f.path)||!hex(f.id,64)||!hex(f.gitBlob,40)||
       !integer(f.bytes)||f.bytes>MAX_FILE||!["100644","100755"].includes(f.mode)||typeof f.created!=="boolean")fail();
    seen.add(f.path);
    const blob=db.prepare("SELECT envelope FROM candidate_checkpoint_blobs WHERE run_name=? AND id=?").get(run,f.id);
    if(!blob)fail();
    const value=unseal(key,run,"blob",f.id,blob.envelope,MAX_FILE),decoded=value.toString("utf8");
    total+=value.length;
    if(value.length!==f.bytes||total>MAX_STATE||!Buffer.from(decoded).equals(value)||blobId(decoded)!==f.gitBlob)fail();
    replacements[f.path]=decoded;
   }
   return {id,manifest:m,replacements};
  }catch{fail();}
 }
 function capture(runName,plan,replacements,now){
  if(!key)return undefined;
  if(!integer(now)||typeof runName!=="string"||!/^sesh-[0-9a-f]{64}$/.test(runName)||!plan?.scope)fail();
  prune(now);
  const run=db.prepare("SELECT * FROM runs WHERE name=?").get(runName);
  const pre=run&&db.prepare("SELECT * FROM preclaims WHERE ticket_id=? AND revision=?").get(run.ticket_id,run.revision);
  const grant=db.prepare("SELECT revoked,models,max_output,remaining_units,remaining_reads,remaining_calls FROM broker_grants WHERE run_name=?").get(runName);
  const spend=db.prepare("SELECT remaining_microdollars FROM spend_limits WHERE run_name=?").get(runName);
  if(!run||run.state!=="stopped"||now<run.updated_at||now>=run.expires_at-30000||!pre||grant?.revoked!==1||!spend||
     db.prepare("SELECT 1 FROM deliveries WHERE run_name=?").get(runName)||
     unsettled(runName))fail();
  const proof=db.prepare("SELECT * FROM candidate_checkpoint_fences WHERE run_name=?").get(runName);
  const calls=modelCalls(runName),ops=operations(runName);
  if(!proof||proof.at>run.updated_at||calls.some(c=>c.state!=="expired")||
     proof.operations_hash!==sha(encode(ops))||proof.model_identities_hash!==sha(encode(identities(calls))))fail();
  const scopeHash=fileScopeHash(plan.scope);
  if(plan?.version!==1||plan.run!==runName||plan.repo!==run.repo||plan.ticketId!==run.ticket_id||plan.revision!==run.revision||
     plan.claimId!==run.claim_id||plan.expiresAt!==run.expires_at||plan.base!==run.commit_sha||pre.repo!==run.repo||pre.commit_sha!==run.commit_sha||
     pre.text_hash!==plan.textHash||!/^sha256:[0-9a-f]{64}$/.test(plan.textHash)||JSON.parse(pre.evidence).fileScopeHash!==scopeHash||
     !hex(pre.admission_digest,64)||![plan.base,plan.baseTree,plan.tree,plan.head].every(v=>hex(v,40)))fail();
  const budget=db.prepare("SELECT coalesce(sum(charged_microdollars),0) AS charged FROM model_usage WHERE run_name=?").get(runName);
  const last=db.prepare("SELECT seq,at,kind,data FROM run_events WHERE run_name=? ORDER BY seq DESC LIMIT 1").get(runName);
  const {entries,content}=candidateFiles(plan,replacements);
  const manifest={version:1,kind:"candidate-only",parent:null,checkpointAt:run.updated_at,run:runName,repo:run.repo,ticketId:run.ticket_id,revision:run.revision,
   textHash:pre.text_hash,claimId:run.claim_id,claimExpiresAt:run.expires_at,admissionDigest:pre.admission_digest,scopeHash,
   base:plan.base,baseTree:plan.baseTree,tree:plan.tree,head:plan.head,files:entries,
   budget:{charged:budget.charged,remainingMicrodollars:spend.remaining_microdollars,remainingUnits:grant.remaining_units,
    remainingReads:grant.remaining_reads,remainingCalls:grant.remaining_calls},
   modelConfigHash:sha(encode({models:JSON.parse(grant.models),maxOutput:grant.max_output})),
   settlement:{brokerRevoked:true,sandboxStopped:true,operationsHash:proof.operations_hash,modelCallsHash:proof.model_calls_hash,deliveryBegun:false},
   // The trace anchor is correlation only; never a reconstruction source.
   event:last?{seq:last.seq,hash:sha(encode(last))}:null};
  const plain=encode(manifest),id=sha(plain);
  if(plain.length>MAX_MANIFEST)fail();
  const old=row(runName);
  if(old){
   // An exact retry must verify existing encrypted content, never repair or overwrite it.
   if(old.id!==id)fail();
   read(runName,id,{repo:run.repo,ticketId:run.ticket_id,revision:run.revision,textHash:pre.text_hash,base:run.commit_sha,
    scopeHash,admissionDigest:pre.admission_digest,claimId:run.claim_id,expiresAt:run.expires_at},now);
   return id;
  }
  const used=db.prepare("SELECT (SELECT coalesce(sum(length(envelope)),0) FROM candidate_checkpoints)+(SELECT coalesce(sum(length(envelope)),0) FROM candidate_checkpoint_blobs) AS n").get().n;
  const required=plain.length+28+[...content.values()].reduce((n,b)=>n+b.length+28,0);
  if(used+required>MAX_TOTAL)fail();
  db.prepare("INSERT INTO candidate_checkpoints VALUES(?,?,?,?,?)").run(runName,id,seal(key,runName,"manifest",id,plain),run.updated_at,run.updated_at+TTL);
  for(const [blob,bytes] of content)db.prepare("INSERT INTO candidate_checkpoint_blobs VALUES(?,?,?)").run(runName,blob,seal(key,runName,"blob",blob,bytes));
  return id;
 }
 // A new admission can read a retained historical candidate; the old claim
 // is never renewed, and the old candidate's validation receipt is never reused.
 function restore(name,scope,now){
  if(!key)return undefined;
  const current=currentBinding(db,name,scope,now,["reserved"]);
  if(!current)return undefined;
  const prior=previousRun(db,current);
  if(!prior||prior.run.commit_sha!==current.run.commit_sha)return undefined;
  // A candidate known to fail its checks needs repair, rather than repeatedly
  // running precisely the same candidate. A missing/preflight receipt can retry.
  const check=db.prepare("SELECT receipt FROM validation_receipts WHERE run_name=?").get(prior.run.name);
  if(check){
   try{if(JSON.parse(check.receipt).checks.some(c=>c.on==="candidate"&&!["passed","not_run"].includes(c.outcome)))return undefined;}
   catch{return undefined;}
  }
  const link=db.prepare("SELECT * FROM candidate_checkpoint_reuses WHERE run_name=?").get(prior.run.name);
  const source=link?matchingPrior(db,current,link.source_run):prior;
  if(!source||source.run.commit_sha!==current.run.commit_sha)return undefined;
  const saved=row(source.run.name);
  if(!saved||saved.expires_at<=now||(link&&saved.id!==link.source_id))return undefined;
  let restored;
  try{
   restored=read(source.run.name,saved.id,{repo:source.run.repo,ticketId:source.run.ticket_id,revision:source.run.revision,
    textHash:source.pre.text_hash,base:source.run.commit_sha,scopeHash:source.scopeHash,admissionDigest:source.pre.admission_digest,
    claimId:source.run.claim_id,expiresAt:source.run.expires_at},now,true);
  }catch{return undefined;}
  const paths=new Set([...scope.files,...scope.newFiles]);
  if(Object.keys(restored.replacements).some(p=>!paths.has(p)))return undefined;
  db.prepare("INSERT INTO candidate_checkpoint_reuses VALUES(?,?,?)").run(name,source.run.name,saved.id);
  // No sandbox is created. This CAS is the only direct reserved -> stopped
  // transition, gated by a verified historical candidate and current admission.
  if(db.prepare("UPDATE runs SET state='stopped',updated_at=? WHERE name=? AND state='reserved'").run(now,name).changes!==1)fail();
  return {sourceRun:source.run.name,id:saved.id,tree:restored.manifest.tree,baseTree:restored.manifest.baseTree,replacements:restored.replacements};
 }
 return Object.freeze({capture,read:(run,id,binding,now)=>read(run,id,binding,now),prune,fence,restore});
}
