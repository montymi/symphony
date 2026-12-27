// Read-only projection of a stored historical validation receipt. This is
// deliberately independent of the current check policy: an old receipt proves
// only what ran on its recorded objects, not that today's policy or PR passes.
import {createHash} from "node:crypto";
import {MAX_ROUND_NUMBER} from "./repair-checks.mjs";
const sha40=/^[0-9a-f]{40}$/;
const sha64=/^[0-9a-f]{64}$/;
const hex=(v,re)=>typeof v==="string"&&re.test(v);
const keys=(v,k)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join()===k.split(",").sort().join();
const timestamp=v=>Number.isSafeInteger(v)&&v>=0;
const outcomes=["passed","failed","timeout","output_limit","error","not_run"];
export function validationEvidence(store,run){
 try{
  const record=store.getValidationReceipt?.(run.name);
  return record?project(record,run):{status:"unrecorded"};
 }catch{return {status:"unavailable"};}
}
// The receipts of the checks the agent asked for while the run was live, oldest first. Each is held to the same rules as the
// final one; a damaged round shows as unavailable without hiding the others.
export function validationRounds(store,run){
 try{
  return (store.validationRounds?.(run.name)??[]).slice(0,MAX_ROUND_NUMBER).map(r=>({round:r.round,at:r.at,...project({id:r.id,receipt:r.receipt},run)}));
 }catch{return [];}
}
function project(record,run){
 try{
  const {id,receipt:r}=record;
  if(!keys(r,"version,run,repo,ticketId,revision,base,baseTree,tree,head,configHash,startedAt,finishedAt,cleanup,checks")||
     r.version!==1||r.run!==run.name||r.repo!==run.repo||r.ticketId!==run.ticket_id||r.revision!==run.revision||r.base!==run.commit_sha||
     ![r.base,r.baseTree,r.tree,r.head].every(v=>hex(v,sha40))||!hex(r.configHash,sha64)||
     !timestamp(r.startedAt)||!timestamp(r.finishedAt)||r.finishedAt<r.startedAt||r.finishedAt-r.startedAt>3600000||
     !["stopped","unconfirmed"].includes(r.cleanup)||!Array.isArray(r.checks)||!r.checks.length||r.checks.length>16||r.checks.length%2)
   return {status:"unavailable"};
  const raw=JSON.stringify(r);
  if(Buffer.byteLength(raw)>32768||!hex(id,sha64)||createHash("sha256").update(raw).digest("hex")!==id)return {status:"unavailable"};
  const count=r.checks.length/2,names=new Set();
  for(const [i,c] of r.checks.entries()){
   const on=i<count?"base":"candidate";
   if(!keys(c,"name,on,outcome,durationMs,commit,tree")||typeof c.name!=="string"||!/^[a-z0-9-]{1,32}$/.test(c.name)||
      c.on!==on||!outcomes.includes(c.outcome)||!timestamp(c.durationMs)||c.durationMs>930000||
      (i<count?names.has(c.name):c.name!==r.checks[i-count].name))return {status:"unavailable"};
   if(i<count)names.add(c.name);
   if(c.outcome==="not_run"?c.commit!==null||c.tree!==null||c.durationMs!==0:
      c.commit!==(on==="base"?r.base:r.head)||c.tree!==(on==="base"?r.baseTree:r.tree))return {status:"unavailable"};
  }
  const status=r.checks.some(c=>!["passed","not_run"].includes(c.outcome))?"failed":
   r.cleanup!=="stopped"||r.checks.some(c=>c.outcome==="not_run")?"incomplete":"passed";
  return {status,id,base:r.base,baseTree:r.baseTree,head:r.head,tree:r.tree,configHash:r.configHash,
   startedAt:r.startedAt,finishedAt:r.finishedAt,cleanup:r.cleanup,
   checks:r.checks.map(({name,on,outcome,durationMs})=>({name,on,outcome,durationMs}))};
 }catch{return {status:"unavailable"};}
}
