// A retry is an exact branch of the submitted proposal, never a fuzzy rebase.
// The submitted run remains the PR parent even when an interrupted run supplies edits.
import {baseProven} from "./base-proof.mjs";
import {currentBinding,matchingPrior,priorRuns} from "./resume-binding.mjs";
import {validateReceipt,receiptId} from "./validation-receipt.mjs";

const refuse=()=>{throw Error("refinement_resume_refused");};

// Restore the submitted implementation and apply only later regression edits.
// This also allows older journals to earn fresh RED without testing the fix.
function testProjection(base,state,spec){
 const tests=new Set(spec.cases.map(c=>c.test)),sources=new Set([...spec.cases.map(c=>c.source),...(spec.docs??[])]);
 if(JSON.stringify(state.edits.slice(0,base.edits.length))!==JSON.stringify(base.edits))refuse();
 const out={edits:[...base.edits],newFiles:{...base.newFiles}};
 let implementation=false;
 function test(path){
  if(tests.has(path))return true;
  if(!sources.has(path))refuse();
  implementation=true;
  return false;
 }
 for(const edit of state.edits.slice(base.edits.length))if(test(edit.path))out.edits.push(edit);
 for(const path of Object.keys(base.newFiles))if(!Object.hasOwn(state.newFiles,path))refuse();
 for(const [path,content] of Object.entries(state.newFiles))
  if(content!==base.newFiles[path]&&test(path))out.newFiles[path]=content;
 return {tests:out,implementation};
}

export function createRefinementResume(db,{read,delivered,loadRed,writeRed}){
 const revoked=db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?");
 const evidence=db.prepare("SELECT digest,receipt FROM validation_rounds WHERE run_name=? AND round=?");
 function verifyReceipt(b,proof){
  const v=evidence.get(b.run.name,proof.redRound);
  if(!v||v.digest!==proof.roundReceipt||proof.redRun!==b.run.name)refuse();
  const receipt=JSON.parse(v.receipt);
  // A stored receipt is judged against the config it recorded, not today's: a later policy edit must not strand saved work.
  validateReceipt(receipt,{...receipt,run:b.run.name,repo:b.run.repo,base:b.run.commit_sha,ticketId:b.run.ticket_id,revision:b.run.revision},{requirePassed:false,storedConfig:true});
  // The base must have passed: in this round, or (a candidate-only round) in a recorded round on the same base tree and config.
  const baseGreen=receipt.checks.filter(c=>c.on==="base").every(c=>c.outcome==="passed")||
   (receipt.checks.filter(c=>c.on==="base").every(c=>["passed","not_run"].includes(c.outcome))&&
    baseProven(db,{repo:receipt.repo,base:receipt.base,baseTree:receipt.baseTree,configHash:receipt.configHash,since:0}));
  if(receiptId(receipt)!==v.digest||receipt.cleanup!=="stopped"||!baseGreen||
     !proof.failed.every(id=>receipt.checks.some(c=>c.name===proof.checks[id]&&c.on==="candidate"&&c.outcome==="failed")))refuse();
 }
 function same(b,prior,spec){
  if(!prior||prior.run.commit_sha!==b.run.commit_sha||prior.run.commit_sha!==spec.base||
     revoked.get(prior.run.name)?.revoked!==1)return false;
  return [b,prior].every(x=>{
   const e=JSON.parse(x.pre.evidence);
   return e.contract===spec.id&&e.target?.run===spec.parent.run&&e.target.number===spec.parent.number&&e.target.head===spec.parent.head;
  });
 }
 // Only an accepted controller RED can write this record. A failed receipt by
 // itself contains no assertion-to-behavior mapping and is insufficient.
 function saveRed(name,scope,spec,round,proof,now){
  const b=currentBinding(db,name,scope,now,["running"]);
  if(!b||!spec.parent||!spec.graph)refuse();
  const admitted=JSON.parse(b.pre.evidence);
  if(admitted.contract!==spec.id||admitted.contextHash!==spec.graph)refuse();
  const red={...proof,redRun:name,redRound:round};
  verifyReceipt(b,red);
  writeRed(name,{contract:spec.id,graph:spec.graph,admission:b.pre.admission_digest,proof:red},now);
 }
 function priorRed(b,spec,source,now){
  const prior=matchingPrior(db,b,source);
  if(!same(b,prior,spec))refuse();
  if(!spec.graph||[b,prior].some(x=>JSON.parse(x.pre.evidence).contextHash!==spec.graph))return;
  const data=loadRed(source,now);
  if(!data)return;
  if(data.contract!==spec.id||data.graph!==spec.graph||data.admission!==prior.pre.admission_digest)refuse();
  verifyReceipt(prior,data.proof);
  return data.proof;
 }
 function attempt(b,old,spec,now){
  // Ineligible (live grant, other binding) returns undefined and is skipped; a corrupt or unreadable journal throws and ends the walk.
  {
   if(!same(b,old,spec))return;
   const root=delivered(spec.parent.run,scope0,now),saved=read(old.run.name,now),s=saved.seed;
   if(s.scopeHash!==b.scopeHash||s.textHash!==b.pre.text_hash||s.admissionDigest!==old.pre.admission_digest||
      s.base!==spec.base||s.ticketId!==b.run.ticket_id||s.revision!==old.run.revision||s.dropped!==0||
      (s.retry?s.retry.root!==root.head:s.parent!==root.parent||s.parentHead!==root.head))return;
   const {tests,implementation}=testProjection(root.state,saved.state,spec);
   const red=priorRed(b,spec,s.retry?.redRun??old.run.name,now);
   return {parent:old.run.name,head:saved.head,state:saved.state,dropped:0,tests,implementation,red,root:root.head};
  }
 }
 let scope0;
 // Newest verified attempt wins, except that an attempt with a verified RED proof beats a newer one without: a dead or empty
 // attempt in between must not strand tests already proven to fail for the right reason.
 function previous(name,scope,spec,now){
  if(!spec?.parent)return;
  try{
   scope0=scope;
   const b=currentBinding(db,name,scope,now,["running"]);
   if(!b)return;
   let fallback;
   for(const old of priorRuns(db,b)){
    let found;
    try{found=attempt(b,old,spec,now);}catch{return fallback;} // never reach past a corrupt attempt
    if(!found)continue;
    if(found.red)return found;
    fallback??=found;
   }
   return fallback;
  }catch{return undefined;}
 }
 return {previous,saveRed,priorRed};
}
