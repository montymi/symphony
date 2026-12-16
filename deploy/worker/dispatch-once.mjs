// Trusted controller entry point, never a worker or public HTTP operation.
// The admission adapter must resolve current user entitlement and repository
// visibility via Charon; it must never trust ticket text or model assertions.
import {createHash} from "node:crypto";
import {executeApproved} from "./controller.mjs";
const hash=value=>createHash("sha256").update(value).digest("hex");
const SHA=/^[0-9a-f]{40}$/;
const HASH=/^sha256:[0-9a-f]{64}$/;
const required=["connections","decisions","neighbors","query","repos"];

export function approvedTicket(item){
 if(item?.id!==30||item.session!=="Sesh"||item.status!=="ready"||
    !Number.isSafeInteger(item.ready_revision)||item.ready_revision<1||
    typeof item.title!=="string"||!item.title.trim()||
    typeof item.description!=="string"||!item.description.trim()||
    !HASH.test(item.text_hash)||"sha256:"+hash(JSON.stringify([item.title,item.description]))!==item.text_hash)
   throw Error("ticket approval binding refused");
 return Object.freeze({ticketId:item.id,revision:item.ready_revision,textHash:item.text_hash,
   task:item.title+"\n\n"+item.description});
}

export function checkAdmission(admission,binding,repo){
 if(!admission||admission.ticketId!==binding.ticketId||admission.revision!==binding.revision||
    admission.textHash!==binding.textHash||admission.repo!==repo.name||admission.commit!==repo.commit||
    typeof admission.subject!=="string"||!admission.subject||admission.subject.length>200||
    admission.userAuthorized!==true||admission.serviceAuthorized!==true||
    !SHA.test(repo.commit)||repo.name!=="montymi/sesh")throw Error("run admission refused");
 const a=admission.ariadne;
 if(a?.status==="available"){
   if(a.serviceAuthorized!==true||a.userRepoVisible!==true||
      typeof a.snapshot!=="string"||!a.snapshot||a.snapshot.length>128||
      !SHA.test(a.asOf)||!Array.isArray(a.queries)||
      !required.every(v=>a.queries.includes(v))||
      (a.asOf!==repo.commit&&a.sourceVerified!==true)||
      typeof a.context!=="string"||!a.context||Buffer.byteLength(a.context)>12000)
      throw Error("required Ariadne preflight refused");
   return Object.freeze({subject:admission.subject,status:a.status,snapshot:a.snapshot,
     asOf:a.asOf,queries:required,sourceVerified:a.sourceVerified===true,context:a.context});
 }
 if(a?.status==="unavailable"&&["user_not_entitled","repo_not_visible","repo_not_indexed"].includes(a.reason)&&
    a.sourceVerified===true)
   return Object.freeze({subject:admission.subject,status:a.status,reason:a.reason,sourceVerified:true});
 throw Error("Ariadne entitlement unknown or required integration unavailable");
}

export async function dispatchOnce({store,readTicket,admit,claimTicket,repo,execute=executeApproved,...runtime}){
 const item=await readTicket();
 if(item?.status!=="ready")return {status:"not_ready"};
 const binding=approvedTicket(item);
 // Revalidate the real user and service policy immediately before claiming.
 const evidence=checkAdmission(await admit(binding,repo),binding,repo);
 const digest=hash(JSON.stringify(evidence));
 const {context,...metadata}=evidence;
 const recorded=JSON.stringify({...metadata,...(context?{contextHash:hash(context)}:{})});
 const nonce=store.prepareClaim({ticketId:binding.ticketId,revision:binding.revision,
   textHash:binding.textHash,repo:repo.name,commit:repo.commit,admissionDigest:digest,evidence:recorded});
 const claim=await claimTicket({...binding,nonce});
 if(claim?.service!=="symphony"||claim.id!==binding.ticketId||
    claim.ready_revision!==binding.revision||claim.text_hash!==binding.textHash||claim.nonce!==nonce)
   throw Error("claim response binding refused");
 // Only verified architecture context reaches the worker. It is not approval text.
 return execute({...runtime,store,claim,repo,task:binding.task,architecture:evidence});
}
