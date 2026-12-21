// Operational test evidence, never an admission or release certification.
import {createHash} from "node:crypto";
import {policy} from "./policy.mjs";
const sha=s=>createHash("sha256").update(s).digest("hex");
const SHA=/^[0-9a-f]{40}$/;
const keys=(v,expected)=>v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join()===expected.split(",").sort().join();
const fail=()=>{throw Object.assign(Error("validation_receipt_mismatch"),{code:"validation_receipt_mismatch"});};
// A well-formed receipt that records a failed check is a result, not tampering: name it as one. The detail is the stage
// (base_checks or candidate_checks), the same words the seam uses; the receipt itself says which check.
const refused=(code,detail)=>{throw Object.assign(Error(code),{code,detail});};
export const checkConfigHash=repo=>sha(JSON.stringify(policy().profileFor(repo)));
// `storedConfig` accepts the config hash the receipt was recorded under. A stored receipt was checked
// against the live profile when it was recorded; a later profile change (a new host) must not void it.
export function validateReceipt(r,p,{requirePassed=true,storedConfig=false,candidateOnly=false}={}){
 if(!keys(r,"version,run,repo,ticketId,revision,base,baseTree,tree,head,configHash,startedAt,finishedAt,cleanup,checks")||r.version!==1||
  r.run!==p.run||r.repo!==p.repo||r.ticketId!==p.ticketId||r.revision!==p.revision||r.base!==p.base||r.baseTree!==p.baseTree||r.tree!==p.tree||r.head!==p.head||
  ![r.base,r.baseTree,r.tree,r.head].every(s=>typeof s==="string"&&SHA.test(s))||(storedConfig?!/^[a-f0-9]{64}$/.test(r.configHash??""):r.configHash!==checkConfigHash(p.repo))||
  !Number.isSafeInteger(r.startedAt)||!Number.isSafeInteger(r.finishedAt)||r.finishedAt<r.startedAt||r.finishedAt-r.startedAt>3600000||
  !["stopped","unconfirmed"].includes(r.cleanup)||!Array.isArray(r.checks))fail();
 const checks=policy().profileFor(p.repo).checks;
 if(r.checks.length!==checks.length*2)fail();
 for(const [i,c] of r.checks.entries()){
  const on=i<checks.length?"base":"candidate",spec=checks[i%checks.length];
  if(!keys(c,"name,on,outcome,durationMs,commit,tree")||c.name!==spec.name||c.on!==on||
   !["passed","failed","timeout","output_limit","error","not_run"].includes(c.outcome)||
   !Number.isSafeInteger(c.durationMs)||c.durationMs<0||c.durationMs>spec.timeoutMs+30000)fail();
  if(c.outcome==="not_run"){if(c.commit!==null||c.tree!==null||c.durationMs!==0)fail();}
  else if(c.commit!==(on==="base"?p.base:p.head)||c.tree!==(on==="base"?p.baseTree:p.tree))fail();
 }
 if(Buffer.byteLength(JSON.stringify(r))>32768)fail();
 if(requirePassed){
  // A candidate-only round (base proof reused) must show every candidate check passed and no base check failed.
  const bad=candidateOnly?r.checks.find(c=>c.on==="base"?!["passed","not_run"].includes(c.outcome):c.outcome!=="passed"):r.checks.find(c=>c.outcome!=="passed");
  if(bad)refused("validation_check_failed",bad.on+"_checks");
  if(r.cleanup!=="stopped")refused("validation_cleanup_failed","cleanup");
 }
 return r;
}
export const receiptId=r=>sha(JSON.stringify(r));
export const receiptBlock=r=>`\n\n## Validation receipt\n\nOperational check receipt \`${receiptId(r)}\`.\n\n\`\`\`json\n${JSON.stringify(r,null,2)}\n\`\`\``;
