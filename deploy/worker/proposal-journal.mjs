// Encrypted, per-run worker proposal journal. Not a source of authority,
// a validation receipt, a transcript, or an external write capability.
import {createHash,createHmac,randomBytes,createCipheriv,createDecipheriv} from "node:crypto";
import {currentBinding,previousRun,matchingPrior} from "./resume-binding.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {createRefinementResume} from "./refinement-resume.mjs";
const TTL=14*86400000,MAX_EVENTS=400,MAX_LOG=8*1024*1024,MAX_TOTAL=64*1024*1024,MAX_STATE=1000000;
const sha=b=>createHash("sha256").update(b).digest("hex"),encode=v=>Buffer.from(JSON.stringify(v));
const exact=(v,keys)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join()===keys.split(",").sort().join();
const int=n=>Number.isSafeInteger(n)&&n>=0;
const fail=()=>{throw Error("proposal_journal_refused");};
const text=(v,max)=>typeof v==="string"&&v.isWellFormed()&&!v.includes("\0")&&Buffer.byteLength(v)<=max;
const stateSize=s=>encode(s).length;
const empty=()=>({edits:[],newFiles:Object.create(null)});
const canonical=(e,scope)=>{
 if(e?.kind==="edit"&&exact(e,"kind,path,old,new")&&scope.files.includes(e.path)&&text(e.old,16384)&&e.old.length&&text(e.new,16384)&&e.old!==e.new)
  return {kind:"edit",path:e.path,old:e.old,new:e.new};
 if(e?.kind==="new_file"&&exact(e,"kind,path,content")&&scope.newFiles.includes(e.path)&&text(e.content,262144)&&e.content.length)
  return {kind:"new_file",path:e.path,content:e.content};
 fail();
};
function apply(state,e){
 if(e.kind==="edit"){
  if(state.edits.length>=200)fail();
  state.edits.push({path:e.path,old:e.old,new:e.new});
 }else state.newFiles[e.path]=e.content;
 if(stateSize(state)>MAX_STATE)fail();
}
function checkedState(value,scope){
 if(!exact(value,"edits,newFiles")||!Array.isArray(value.edits)||value.edits.length>200||
    !value.newFiles||typeof value.newFiles!=="object"||Array.isArray(value.newFiles))fail();
 const state=empty();
 for(const e of value.edits){
  if(!exact(e,"path,old,new"))fail();
  apply(state,canonical({kind:"edit",...e},scope));
 }
 for(const [path,content] of Object.entries(value.newFiles).sort(([a],[b])=>a<b?-1:a>b?1:0))apply(state,canonical({kind:"new_file",path,content},scope));
 return state;
}
// Rebase only exact, unique matches against fresh reads at the newly admitted
// base. If a prior edit no longer applies, skip it and count it; no fuzzy merge.
export async function rebaseProposal(previous,scope,readSource){
 const state=empty(),working=new Map();let dropped=0;
 for(const edit of previous.edits){
  const e=canonical({kind:"edit",...edit},scope);
  if(!working.has(e.path)){
   try{const src=await readSource(e.path);working.set(e.path,text(src,262144)?src:null);}catch{working.set(e.path,null);}
  }
  const src=working.get(e.path),at=src?.indexOf(e.old)??-1;
  if(at<0||src.indexOf(e.old,at+1)>=0){dropped++;continue;}
  const changed=src.slice(0,at)+e.new+src.slice(at+e.old.length);
  if(!text(changed,262144)){dropped++;continue;}
  apply(state,e);working.set(e.path,changed);
 }
 for(const [path,content] of Object.entries(previous.newFiles))apply(state,canonical({kind:"new_file",path,content},scope));
 return {state,dropped};
}
export function createProposalJournal(db,masterKey){
 const key=masterKey&&createHmac("sha256",masterKey).update("symphony-proposal-journal-v1").digest();
 db.exec("CREATE TABLE IF NOT EXISTS proposal_journals (run_name TEXT PRIMARY KEY REFERENCES runs(name), seed_id TEXT NOT NULL, seed BLOB NOT NULL, seq INTEGER NOT NULL, head TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;"+
  "CREATE TABLE IF NOT EXISTS proposal_journal_events (run_name TEXT NOT NULL REFERENCES proposal_journals(run_name) ON DELETE CASCADE, seq INTEGER NOT NULL, id TEXT NOT NULL, envelope BLOB NOT NULL, PRIMARY KEY(run_name,seq)) STRICT;");
 db.exec("CREATE TABLE IF NOT EXISTS proposal_red (run_name TEXT PRIMARY KEY REFERENCES proposal_journals(run_name) ON DELETE CASCADE, id TEXT NOT NULL, envelope BLOB NOT NULL) STRICT;");
 const row=run=>db.prepare("SELECT * FROM proposal_journals WHERE run_name=?").get(run);
 const prune=now=>db.prepare("DELETE FROM proposal_journals WHERE expires_at<=?").run(now);
 const size=()=>db.prepare("SELECT (SELECT coalesce(sum(length(seed)),0) FROM proposal_journals)+(SELECT coalesce(sum(length(envelope)),0) FROM proposal_journal_events)+(SELECT coalesce(sum(length(envelope)),0) FROM proposal_red) AS n").get().n;
 const aad=(run,kind,id)=>Buffer.from("proposal-journal:v1:"+run+":"+kind+":"+id);
 function seal(run,kind,id,bytes){
  const nonce=randomBytes(12),c=createCipheriv("aes-256-gcm",key,nonce);c.setAAD(aad(run,kind,id));
  return Buffer.concat([nonce,c.update(bytes),c.final(),c.getAuthTag()]);
 }
 function open(run,kind,id,envelope,max){
  if(!key||typeof id!=="string"||!/^[0-9a-f]{64}$/.test(id))fail();
  const b=Buffer.from(envelope);if(b.length<28||b.length>max+28)fail();
  const c=createDecipheriv("aes-256-gcm",key,b.subarray(0,12));c.setAAD(aad(run,kind,id));c.setAuthTag(b.subarray(b.length-16));
  const plain=Buffer.concat([c.update(b.subarray(12,b.length-16)),c.final()]);
  if(sha(plain)!==id)fail();return JSON.parse(plain.toString("utf8"));
 }
 function read(run,now){
  const r=row(run);if(!r||!int(now)||r.expires_at<=now||r.created_at>now||r.expires_at!==r.created_at+TTL||
    !int(r.seq)||r.seq>MAX_EVENTS||!int(r.bytes)||r.bytes>MAX_LOG)fail();
  const seed=open(run,"seed",r.seed_id,r.seed,MAX_STATE+16384);
  if(seed.version!==1||seed.run!==run||seed.createdAt!==r.created_at||fileScopeHash(seed.scope)!==seed.scopeHash)fail();
  const state=checkedState(seed.state,seed.scope);
  let seq=0,head=r.seed_id,bytes=Buffer.from(r.seed).length;
  for(const event of db.prepare("SELECT seq,id,envelope FROM proposal_journal_events WHERE run_name=? ORDER BY seq").all(run)){
   if(event.seq!==++seq||seq>MAX_EVENTS)fail();
   const data=open(run,"event",event.id,event.envelope,MAX_STATE);
   if(data.run!==run||data.seq!==seq||data.prev!==head)fail();
   apply(state,canonical(data.proposal,seed.scope));head=event.id;bytes+=Buffer.from(event.envelope).length;
  }
  if(seq!==r.seq||head!==r.head||bytes!==r.bytes)fail();
  return {seed,state,seq,head,bytes};
 }
 function previous(name,scope,now){
  if(!key)return undefined;
  const b=currentBinding(db,name,scope,now,["running"]);if(!b)return undefined;
  let old=previousRun(db,b);if(!old)return undefined;
  if(!row(old.run.name)){
   const link=db.prepare("SELECT source_run FROM candidate_checkpoint_reuses WHERE run_name=?").get(old.run.name);
   old=link&&matchingPrior(db,b,link.source_run);
  }
  if(!old||!row(old.run.name))return undefined;
  // Only stopped workers, and never a previous delivery attempt. A historical
  // inference may have failed; only locally appended proposal bytes are reused.
  if(db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(old.run.name)?.revoked!==1)return undefined;
  try{
   const saved=read(old.run.name,now);
   if(saved.seed.scopeHash!==b.scopeHash||saved.seed.textHash!==b.pre.text_hash||saved.seed.admissionDigest!==old.pre.admission_digest||
      saved.seed.base!==old.run.commit_sha||saved.seed.ticketId!==b.run.ticket_id||saved.seed.revision!==old.run.revision)return undefined;
   if(!saved.state.edits.length&&!Object.keys(saved.state.newFiles).length)return undefined;
   return {parent:old.run.name,head:saved.head,state:saved.state};
  }catch{return undefined;}
 }
 // Separate, explicit route for a freshly approved contract. An ordinary
 // retry can never inherit a submitted run.
 function delivered(name,scope,now){
  if(!key)fail();
  const run=db.prepare("SELECT * FROM runs WHERE name=?").get(name);
  const receipt=db.prepare("SELECT state FROM deliveries WHERE run_name=?").get(name);
  if(run?.state!=="stopped"||receipt?.state!=="submitted"||
    db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(name)?.revoked!==1)fail();
  const saved=read(name,now);
  if(saved.seed.scopeHash!==fileScopeHash(scope)||saved.seed.base!==run.commit_sha||
     saved.seed.ticketId!==run.ticket_id||saved.seed.revision!==run.revision)fail();
  return {parent:name,head:saved.head,state:saved.state,dropped:0};
 }
 const refinement=createRefinementResume(db,{
  read,delivered,
  writeRed(name,data,now){
   const saved=row(name);
   if(!saved||saved.expires_at<=now)fail();
   const bytes=encode(data),id=sha(bytes),cipher=seal(name,"red:"+saved.seed_id,id,bytes);
   if(bytes.length>16384||size()+cipher.length>MAX_TOTAL)fail();
   // A run that corrects a proven test proves it again; the latest proof is the one a retry resumes from.
   db.prepare("INSERT OR REPLACE INTO proposal_red VALUES(?,?,?)").run(name,id,cipher);
  },
  loadRed(name,now){
   const saved=row(name);
   const r=db.prepare("SELECT id,envelope FROM proposal_red WHERE run_name=?").get(name);
   if(!r||!saved||saved.expires_at<=now)return;
   return open(name,"red:"+saved.seed_id,r.id,r.envelope,16384);
  }
 });
 function start(name,scope,seed,now,spec){
  if(!key)return false;
  const b=currentBinding(db,name,scope,now,["running"]);if(!b)return false;
  prune(now);if(row(name))fail();
  const approved={files:[...scope.files].sort(),newFiles:[...scope.newFiles].sort(),...(scope.readMode===undefined?{}:{readMode:scope.readMode})};
  const state=checkedState(seed?.state??empty(),approved);
  let retry;
  if(seed){
   const target=JSON.parse(b.pre.evidence).target;
   const resume=target&&seed.parent!==target.run;
   const old=resume?refinement.previous(name,scope,spec,now):target?delivered(target.run,scope,now):previous(name,scope,now);
   if(!old||old.parent!==seed.parent||old.head!==seed.head||!int(seed.dropped))fail();
   if(resume){
    if(!["red","green"].includes(seed.phase))fail();
    retry={root:old.root,phase:seed.phase,...(seed.phase==="green"&&old.red?{redRun:old.red.redRun}:{})};
   }
   const expected=retry?.phase==="red"?old.tests:old.state;
   if(target&&(seed.dropped!==0||JSON.stringify(state)!==JSON.stringify(checkedState(expected,scope))))fail();
  }
  const data=encode({version:1,run:name,createdAt:now,ticketId:b.run.ticket_id,revision:b.run.revision,textHash:b.pre.text_hash,
   admissionDigest:b.pre.admission_digest,base:b.run.commit_sha,scope:approved,scopeHash:b.scopeHash,
   parent:seed?.parent??null,parentHead:seed?.head??null,dropped:seed?.dropped??0,...(retry?{retry}:{}),state});
  if(data.length>MAX_STATE+16384)fail();
  const id=sha(data),cipher=seal(name,"seed",id,data);
  if(size()+cipher.length>MAX_TOTAL)fail();
  db.prepare("INSERT INTO proposal_journals VALUES(?,?,?,?,?,?,?,?)").run(name,id,cipher,0,id,cipher.length,now,now+TTL);
  return true;
 }
 function active(run,request,now){
  const saved=read(run.name,now);
  const b=currentBinding(db,run.name,saved.seed.scope,now,["running"]);
  if(!b||saved.seed.scopeHash!==b.scopeHash||saved.seed.textHash!==b.pre.text_hash||saved.seed.admissionDigest!==b.pre.admission_digest||
     request.repo!==run.repo||request.commit!==run.commit_sha||saved.seed.base!==run.commit_sha||saved.seed.revision!==run.revision)fail();
  if(request.kind==="proposal.resume"){
   if(!exact(request,"kind,runId,repo,commit")||saved.seq!==0)fail();
   return {state:saved.state,seq:0,head:saved.head,parent:saved.seed.parent,dropped:saved.seed.dropped,
    ...(saved.seed.retry?{phase:saved.seed.retry.phase}:{})};
  }
  if(request.kind!=="proposal.save"||!exact(request,"kind,runId,repo,commit,seq,proposal")||!int(request.seq)||request.seq<1||request.seq>MAX_EVENTS)fail();
  const e=canonical(request.proposal,saved.seed.scope);
  if(request.seq<=saved.seq){
   const r=db.prepare("SELECT id,envelope FROM proposal_journal_events WHERE run_name=? AND seq=?").get(run.name,request.seq);
   if(!r||JSON.stringify(open(run.name,"event",r.id,r.envelope,MAX_STATE).proposal)!==JSON.stringify(e))fail();
   return {seq:request.seq,head:r.id,replayed:true};
  }
  if(request.seq!==saved.seq+1)fail();
  apply(saved.state,e);
  const data=encode({run:run.name,seq:request.seq,prev:saved.head,proposal:e}),id=sha(data),cipher=seal(run.name,"event",id,data);
  if(data.length>MAX_STATE||saved.bytes+cipher.length>MAX_LOG||size()+cipher.length>MAX_TOTAL)fail();
  db.prepare("INSERT INTO proposal_journal_events VALUES(?,?,?,?)").run(run.name,request.seq,id,cipher);
  if(db.prepare("UPDATE proposal_journals SET seq=?,head=?,bytes=? WHERE run_name=? AND seq=? AND head=?")
     .run(request.seq,id,saved.bytes+cipher.length,run.name,saved.seq,saved.head).changes!==1)fail();
  return {seq:request.seq,head:id};
 }
 function finish(name,marker,now){
  const run=db.prepare("SELECT * FROM runs WHERE name=?").get(name);
  if(run?.state!=="stopped"||db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(name)?.revoked!==1||
     !exact(marker,"seq,head"))fail();
  const saved=read(name,now);
  if(marker.seq!==saved.seq||marker.head!==saved.head)fail();
  return saved.state;
 }
 return Object.freeze({previous,delivered,refinement,start,active,finish,prune});
}
