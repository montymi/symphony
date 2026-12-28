// A report run, from approved ticket to report (docs/contracts/report-runs.md). Trusted controller only.
// This is its own path on purpose, not executeApproved with parts switched off: nothing here can prepare, validate or write a
// change, because none of those functions is passed in, and the runtime it is given was built without the write token.
import {createHash} from "node:crypto";
import {reportApproval} from "./report-approval.mjs";
import {SeamError} from "./dispatch-seams.mjs";
import {planRun,withReservedWorker} from "./lifecycle.mjs";
import {policy} from "./policy.mjs";
import {contextTools} from "./ariadne.mjs";
import {scopedLimits} from "./envelope.mjs";
import {isRepo} from "./repo-policy.mjs";
import {fileScopeHash as hashScope,DISCOVERY_MODE} from "./scope-policy.mjs";
import {parseReport,REPORT_EFFECT,WORDS,CONTROLLER_BASIS,citedFiles,judge,reportText,verificationRows,reconcileVerification} from "./report-contract.mjs";
const hash=value=>createHash("sha256").update(value).digest("hex");
// Kept from the lease, after the worker, for checking the evidence and sending the report.
export const REPORT_RESERVE_MS=120_000;
const REPORT_REFUSAL_LIMIT=100; // MAX_REFUSALS in the worker: one absolute cap across both passes
const same=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i]);

export async function dispatchReport({store,readTicket,ownerSubject,claimTicket,sendReport,repo,files,newFiles,readMode,effect,recover=false,execute=executeReport,...runtime}){
 const item=await readTicket();
 if(item?.status!=="ready"&&!(recover&&item?.status==="doing"))return {status:"not_ready"};
 const approved=reportApproval(item,ownerSubject,{recover}),{binding,evidence}=approved;
 if(item.status==="doing"&&store.getPreclaim(binding.ticketId,binding.revision)?.text_hash!==binding.textHash)
  throw Error("recovery requires the durable preclaim");
 const request=parseReport(item.description);
 if(!request||effect!==REPORT_EFFECT||readMode!==DISCOVERY_MODE)throw new SeamError("report_effect_mismatch");
 // The owner-readied scope is exactly what the rows name, at the commit they name.
 if(!isRepo(repo?.name)||repo.commit!==request.commit||!Array.isArray(newFiles)||newFiles.length||!Array.isArray(files)||
    !same([...files].sort(),request.files))throw new SeamError("report_scope_mismatch");
 const scope=Object.freeze({files:request.files,newFiles:Object.freeze([]),readMode,effect});
 const fileScopeHash=hashScope(scope);
 if(approved.scope.repo.name!==repo.name||approved.fileScopeHash!==fileScopeHash)throw new SeamError("report_scope_mismatch");
 const current=await readTicket(),reviewed=reportApproval(current,ownerSubject,{recover}),live=reviewed.binding;
 if(current.status!==item.status||live.ticketId!==binding.ticketId||live.revision!==binding.revision||
    live.session!==binding.session||live.textHash!==binding.textHash||reviewed.approvalScope!==approved.approvalScope||
    reviewed.scope.repo.name!==repo.name||reviewed.scope.repo.commit!==repo.commit||reviewed.fileScopeHash!==fileScopeHash)
  throw new SeamError("stale_notification");
 const {context,...metadata}=evidence;
 const nonce=store.prepareClaim({ticketId:binding.ticketId,revision:binding.revision,textHash:binding.textHash,repo:repo.name,commit:repo.commit,
  admissionDigest:hash(JSON.stringify({evidence,fileScopeHash})),
  evidence:JSON.stringify({...metadata,fileScopeHash,readMode,effect,...(context?{contextHash:hash(context)}:{})})});
 const claim=await claimTicket({...binding,nonce});
 if(claim?.service!==policy().service.id||claim.id!==binding.ticketId||claim.ready_revision!==binding.revision||
    claim.text_hash!==binding.textHash||claim.nonce!==nonce)throw Error("claim response binding refused");
 return execute({...runtime,store,claim,repo,request,sendReport,architecture:evidence});
}

export async function executeReport({store,claim,repo,request,architecture,broker,create,launch,readSource,limits,spend,sendReport}){
 if(typeof broker!=="string"||!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(broker)||typeof readSource!=="function"||typeof sendReport!=="function")
  throw Error("invalid report runtime");
 const plan=planRun(claim,repo,Date.now(),{reserve:REPORT_RESERVE_MS});
 const reservation=store.reserve(plan,claim,Date.now(),{issuer:policy().connect.issuer,subject:architecture.subject});
 const files=[...request.files];
 // The same admitted run, sandbox and grant cover both fresh worker processes. No new
 // claim or budget, and no first-pass answer in the verifier's input.
 const deadline=Date.now()+plan.timeout,sources=new Map();
 const valid=(result,limit=REPORT_REFUSAL_LIMIT)=>result!==null&&typeof result==="object"&&
  Object.keys(result).sort().join()==="commit,refusals,repo,run,verdicts"&&result.run===plan.name&&result.repo===repo.name&&
  result.commit===repo.commit&&Array.isArray(result.verdicts)&&Number.isSafeInteger(result.refusals)&&result.refusals>=0&&result.refusals<=limit+1;
 const checked=async(result,asked,verification=false)=>{
  const served=store.servedFiles(plan.name,{verification});
  const wanted=citedFiles(result.verdicts,asked,served).filter(p=>!sources.has(p));
  // A file the controller cannot read again proves nothing. Reads are pinned; cache
  // only successful reads so both verdicts can be judged without duplicate I/O.
  for(let i=0;i<wanted.length;i+=8)await Promise.all(wanted.slice(i,i+8).map(async path=>{
   if(Date.now()<plan.expiresAt-45_000)try{sources.set(path,await readSource(path));}catch{}
  }));
  return judge(result.verdicts,asked,{served,sources});
 };
 const evaluated=await withReservedWorker({plan,reservation,create,mark:(...args)=>store.mark(...args),execute:async vm=>{
  const contextVerbs=contextTools(architecture,repo.name,DISCOVERY_MODE,repo.commit);
  const token=store.grantBroker(plan.name,{...scopedLimits(limits,files.length),contextVerbs,files,readMode:DISCOVERY_MODE,effect:REPORT_EFFECT});
  const base={broker,run:plan.name,repo:repo.name,commit:repo.commit,task:request.question,files,readMode:DISCOVERY_MODE,
   ...(contextVerbs.length?{contextVerbs}:{}),...(Number.isSafeInteger(limits?.maxOutputTokens)?{maxOutputTokens:limits.maxOutputTokens}:{}),
   ...(architecture.status==="available"?{architecture:architecture.context}:{})};
  try{
   store.grantSpend(plan.name,spend);
   const firstResult=await launch(vm,{config:{...base,report:{rows:request.rows,words:WORDS}},token});
   if(!valid(firstResult))throw new SeamError("report_invalid");
   const first=await checked(firstResult,request),selected=verificationRows(request,first);
   let second=[];
   if(selected.length&&firstResult.refusals<=REPORT_REFUSAL_LIMIT&&Date.now()+10_000<deadline){
    try{
     const verificationToken=store.beginReportVerification(plan.name,token);
     try{const usage=store.usageForRun(plan.name).totals;
      store.recordTrace(plan.name,"report.verification",{asked:selected.length,firstCalls:usage.calls,firstCharged:usage.charged,firstHeld:usage.heldMicrodollars});}catch{}
     const refusalBudget=REPORT_REFUSAL_LIMIT-firstResult.refusals;
     const result=await launch(vm,{config:{...base,report:{rows:selected,words:WORDS,verification:true,refusalBudget},
      ...(Number.isSafeInteger(base.maxOutputTokens)?{maxOutputTokens:Math.min(base.maxOutputTokens,16384)}:{})},token:verificationToken});
     if(valid(result,refusalBudget))second=await checked(result,{...request,rows:selected},true);
    }catch{} // lease, provider, broker spend, worker or evidence failure: never retain an unverified verdict
   }
   return reconcileVerification(first,selected,second);
  }finally{store.revokeBroker(plan.name);}
 }});
 if(store.get(plan.name)?.state!=="stopped")throw Error("cleanup unconfirmed");
 const {rows,counts}=evaluated,text=reportText(rows);
 try{store.recordTrace?.(plan.name,"report.checked",{asked:rows.length,answered:rows.filter(r=>!CONTROLLER_BASIS.includes(r.basis)).length,
  evidenceFailed:rows.filter(r=>r.basis==="evidence_failed").length,verification:counts});}catch{}
 // Durable before the first attempt: from here the claim cannot be given back until Sesh's answer is known.
 store.saveReport(plan.name,text);
 if(await sendReport({claim,report:text})!==true)throw new SeamError("report_unconfirmed");
 store.acceptReport(plan.name);
 return {run:plan.name,reported:true};
}
