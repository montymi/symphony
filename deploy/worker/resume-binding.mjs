// Controller-only resume eligibility. The new run must already hold a freshly
// admitted claim. Never reuse a historical token or infer ownership from a ticket.
import {checkScopePaths,fileScopeHash} from "./scope-policy.mjs";
import {createHash} from "node:crypto";
const get=(db,sql,...params)=>db.prepare(sql).get(...params);
export function binding(db,run){
 const pre=get(db,"SELECT * FROM preclaims WHERE ticket_id=? AND revision=?",run.ticket_id,run.revision);
 const owner=get(db,"SELECT * FROM run_owners WHERE run_name=?",run.name);
 if(!pre||!owner||pre.repo!==run.repo||pre.commit_sha!==run.commit_sha||pre.created_at>run.updated_at)return undefined;
 const expected="sesh-"+createHash("sha256").update(JSON.stringify([run.ticket_id,run.claim_id,run.revision,pre.text_hash,pre.nonce,run.repo,run.commit_sha])).digest("hex");
 if(expected!==run.name)return undefined;
 let evidence;try{evidence=JSON.parse(pre.evidence);}catch{return undefined;}
 if(evidence.subject!==owner.subject||!/^sha256:[0-9a-f]{64}$/.test(pre.text_hash)||!/^[0-9a-f]{64}$/.test(evidence.fileScopeHash??""))return undefined;
 return {run,pre,owner,scopeHash:evidence.fileScopeHash};
}
export function currentBinding(db,name,scope,now,states=["reserved","running"]){
 checkScopePaths(scope.files,scope.newFiles);
 const run=get(db,"SELECT * FROM runs WHERE name=?",name);
 if(!run||!states.includes(run.state)||!Number.isSafeInteger(now)||now<run.updated_at||now>=run.expires_at-30000)return undefined;
 const b=binding(db,run);
 return b&&b.scopeHash===fileScopeHash(scope)?b:undefined;
}
export function matchingPrior(db,current,name){
 const run=get(db,"SELECT * FROM runs WHERE name=?",name);
 if(!run||run.state!=="stopped"||run.ticket_id!==current.run.ticket_id||run.revision>=current.run.revision||
    run.repo!==current.run.repo||get(db,"SELECT 1 FROM deliveries WHERE run_name=?",run.name))return undefined;
 const old=binding(db,run);
 return old&&old.pre.text_hash===current.pre.text_hash&&old.scopeHash===current.scopeHash&&
  old.owner.issuer===current.owner.issuer&&old.owner.subject===current.owner.subject?old:undefined;
}
export function previousRun(db,current){
 // The newest earlier run only. Do not resurrect work across an intervening
 // different ticket intent, owner, scope, unresolved sandbox or delivery.
 const prior=get(db,"SELECT name FROM runs WHERE ticket_id=? AND revision<? ORDER BY revision DESC LIMIT 1",current.run.ticket_id,current.run.revision);
 return prior&&matchingPrior(db,current,prior.name);
}

// Earlier runs of this ticket, newest first, up to `limit`, that still match the current intent, owner and scope. The walk stops at the
// first run that does not match (a different text, scope or owner, an unfinished run, a delivery): work is never resurrected across one.
export function priorRuns(db,current,limit=6){
 const out=[];
 for(const row of db.prepare("SELECT name FROM runs WHERE ticket_id=? AND revision<? ORDER BY revision DESC LIMIT ?").all(current.run.ticket_id,current.run.revision,limit)){
  const old=matchingPrior(db,current,row.name);
  if(!old)break;
  out.push(old);
 }
 return out;
}
