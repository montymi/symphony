import {validWorkerQueries} from "./ariadne-reads.mjs";
import {asksReport} from "./report-contract.mjs";
import {parseContract,bindContract,resolveParent} from "./contract.mjs";
import {applyEdits} from "./edits.mjs";
// Trusted controller entry point, never a worker or public HTTP operation.
// The admission adapter must resolve current user entitlement and repository
// visibility via Charon; it must never trust ticket text or model assertions.
import {createHash} from "node:crypto";
import {SeamError} from "./dispatch-seams.mjs";
import {executeApproved} from "./controller.mjs";
import {isRepo,isTicketId} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
import {fileScopeHash as hashScope,DISCOVERY_MODE} from "./scope-policy.mjs";
const hash=value=>createHash("sha256").update(value).digest("hex");
const SHA=/^[0-9a-f]{40}$/;
const HASH=/^sha256:[0-9a-f]{64}$/;
const required=["connections","decisions","neighbors","query","repos"];

// recover=true additionally accepts a 'doing' ticket, only for same-nonce replay
// of an ambiguous claim by the controller that holds the recovered durable lock.
export function approvedTicket(item,{recover=false}={}){
 if(!isTicketId(item?.id)||typeof item.session!=="string"||!item.session.trim()||item.session.length>100||(item.status!=="ready"&&!(recover&&item.status==="doing"))||
    !Number.isSafeInteger(item.ready_revision)||item.ready_revision<1||
    typeof item.title!=="string"||!item.title.trim()||
    typeof item.description!=="string"||!item.description.trim()||
    !HASH.test(item.text_hash)||"sha256:"+hash(JSON.stringify([item.title,item.description]))!==item.text_hash)
   throw Error("ticket approval binding refused");
 return Object.freeze({ticketId:item.id,session:item.session,revision:item.ready_revision,textHash:item.text_hash,
   task:item.title+"\n\n"+item.description});
}

export function checkAdmission(admission,binding,repo,fileScopeHash){
 if(!admission||admission.ticketId!==binding.ticketId||admission.revision!==binding.revision||
    admission.textHash!==binding.textHash||admission.repo!==repo.name||admission.commit!==repo.commit||
    admission.fileScopeHash!==fileScopeHash||
    typeof admission.subject!=="string"||!admission.subject||admission.subject.length>200||
    admission.userAuthorized!==true||admission.serviceAuthorized!==true||
    !SHA.test(repo.commit)||!isRepo(repo.name))throw Error("run admission refused");
 const a=admission.ariadne;
 if(a?.status==="available"){
   if(a.serviceAuthorized!==true||a.userRepoVisible!==true||
      typeof a.snapshot!=="string"||!a.snapshot||a.snapshot.length>128||
      !SHA.test(a.asOf)||!Array.isArray(a.queries)||
      (a.workerQueries!==undefined&&!validWorkerQueries(a.workerQueries,admission.readMode,a.sourceVerified,a.asOf,repo.commit))||
      !required.every(v=>a.queries.includes(v))||
      (a.asOf!==repo.commit&&a.sourceVerified!==true)||
      typeof a.context!=="string"||!a.context||Buffer.byteLength(a.context)>12000)
      throw Error("required Ariadne preflight refused");
   return Object.freeze({subject:admission.subject,status:a.status,snapshot:a.snapshot,
     asOf:a.asOf,queries:required,...(a.workerQueries?{workerQueries:Object.freeze([...a.workerQueries])}:{}),sourceVerified:a.sourceVerified===true,context:a.context});
 }
 if(a?.status==="unavailable"&&["user_not_entitled","repo_not_visible","repo_not_indexed"].includes(a.reason)&&
    a.sourceVerified===true)
   return Object.freeze({subject:admission.subject,status:a.status,reason:a.reason,sourceVerified:true});
 throw Error("Ariadne entitlement unknown or required integration unavailable");
}

export async function dispatchOnce({store,readTicket,readParent,admit,preflight,claimTicket,repo,files,newFiles=[],readMode,execute=executeApproved,requireContract=true,recover=false,...runtime}){
 const item=await readTicket();
 if(item?.status!=="ready"&&!(recover&&item?.status==="doing"))return {status:"not_ready"};
 const binding=approvedTicket(item,{recover});
 if(item.status==="doing"&&store.getPreclaim(binding.ticketId,binding.revision)?.text_hash!==binding.textHash)
   throw Error("recovery requires the durable preclaim");
 if(!isRepo(repo?.name)||!SHA.test(repo.commit)||Buffer.byteLength(binding.task)>16384)
   throw Error("invalid approved run scope");
 if(!Array.isArray(files)||!Array.isArray(newFiles)||!files.length||files.length+newFiles.length>16||
    new Set([...files,...newFiles]).size!==files.length+newFiles.length||
    [...files,...newFiles].some(p=>typeof p!=="string"||!p||p.length>512||p.split("/").some(x=>!x||[".","..",".git"].includes(x.toLowerCase()))||/[%\\\\\x00-\x1f\x7f]/.test(p)))
   throw Error("invalid admitted file scope");
 if(readMode!==undefined&&readMode!==DISCOVERY_MODE)throw Error("invalid read discovery scope");
 const scope=Object.freeze({files:Object.freeze([...files].sort()),newFiles:Object.freeze([...newFiles].sort()),...(readMode===undefined?{}:{readMode})});
 const fileScopeHash=hashScope(scope);
 // Revalidate the real user and service policy immediately before claiming.
 // A ticket that asks for a report never reaches the path that writes, whatever its statement says.
 if(asksReport(item.description))throw new SeamError("report_effect_mismatch");
 const parsed=parseContract(item.description);
 if(requireContract&&!parsed)throw new SeamError("technical_contract_required");
 const admission=await admit(binding,repo,{...scope,fileScopeHash});
 if(admission?.effect!==undefined)throw new SeamError("report_effect_mismatch");
 if(admission?.readMode!==readMode)throw Error("read discovery admission refused");
 const evidence=checkAdmission(admission,binding,repo,fileScopeHash);
 const contract=parsed&&bindContract(parsed,repo,scope,evidence);
 let parent,seed,initial,task=binding.task;
 if(contract?.parent){
  parent=await resolveParent({store,spec:contract,binding,repo,scope,subject:evidence.subject,readParent});
  task+="\n\nPreserve these approved parent requirements unless explicitly refined:\n"+parent.original;
  if(Buffer.byteLength(task)>16384)throw Error("contract too large");
  seed=store.deliveredProposal(parent.target.run,scope);
  const originals={};
  for(const path of new Set(seed.state.edits.map(e=>e.path)))originals[path]=await runtime.readSource(path);
  initial=applyEdits({...seed.state,files:scope.files,addable:scope.newFiles,originals});
  await runtime.verifyParent(parent.target,repo,initial);
 }
 // Only a consumed, authorized statement may provision a VM. A repeated poll
 // cannot spend against that statement again, even when provisioning fails.
 const smoke=await preflight(repo);
 if(smoke?.passed!==true||smoke.cleanup!=="stopped"||smoke.stage!=="cleanup"||smoke.category!==null)
   throw new SeamError("validation_preflight_failed");
 const current=await readTicket();
 const live=approvedTicket(current,{recover});
 if(current.status!==item.status||live.ticketId!==binding.ticketId||live.revision!==binding.revision||
    live.session!==binding.session||live.textHash!==binding.textHash)throw new SeamError("stale_notification");
 if(parent){
  await parent.verify();
  await runtime.verifyParent(parent.target,repo);
 }
 if(admission.expiresAt!==undefined&&Date.now()>=admission.expiresAt)throw new SeamError("admission_expired");
 const digest=hash(JSON.stringify({evidence,fileScopeHash}));
 const {context,...metadata}=evidence;
 const recorded=JSON.stringify({...metadata,fileScopeHash,...(contract?{contract:contract.id,target:contract.parent}:{}),...(readMode===undefined?{}:{readMode}),...(context?{contextHash:hash(context)}:{})});
 const nonce=store.prepareClaim({ticketId:binding.ticketId,revision:binding.revision,
   textHash:binding.textHash,repo:repo.name,commit:repo.commit,admissionDigest:digest,evidence:recorded});
 const claim=await claimTicket({...binding,nonce});
 if(claim?.service!==policy().service.id||claim.id!==binding.ticketId||
    claim.ready_revision!==binding.revision||claim.text_hash!==binding.textHash||claim.nonce!==nonce)
   throw Error("claim response binding refused");
 // Only verified architecture context reaches the worker. It is not approval text.
 return execute({...runtime,store,claim,repo,session:binding.session,files:scope.files,newFiles:scope.newFiles,...(readMode===undefined?{}:{readMode}),task,...(contract?{contract,parent,seed,initial}:{}),approvedText:{title:current.title,description:current.description},architecture:evidence});
}
