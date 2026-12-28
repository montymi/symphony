// Trusted controller only. Receives an unauthenticated-text-free wake-up
// {id, ready_revision, text_hash} from the Elixir poller over a loopback,
// shared-secret channel, then re-reads and re-validates the live ticket itself.
// A notification can never carry ticket text, paths, commits or approval.
import {createServer} from "node:http";
import {createHash,randomBytes,timingSafeEqual} from "node:crypto";
import {dispatchOnce,approvedTicket} from "./dispatch-once.mjs";
import {dispatchReport} from "./report-run.mjs";
import {parseReport,REPORT_EFFECT} from "./report-contract.mjs";
import {reportApproval} from "./report-approval.mjs";
import {resolveSeams,firstUnconfigured,SeamError} from "./dispatch-seams.mjs";
import {SECRET_RE} from "./bridge-client.mjs";
import {predictScope} from "./scope-prediction.mjs";
import {isTicketId} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
import {reconcileDispatchLock,reconcileDelivery,reconcileReport} from "./reconcile.mjs";
const HASH=/^sha256:[0-9a-f]{64}$/;
const sha=v=>createHash("sha256").update(v).digest();
// The reasons a claim may be given back for: the contract's fixed list (the Elixir side enforces it too).
export const RELEASE_REASONS=Object.freeze(["worker_config_invalid","worker_envelope_invalid","worker_import_failed","worker_broker_refused",
 "worker_broker_error","worker_broker_unreachable","worker_tool_refused","worker_patch_budget","worker_agent_failed","worker_result_too_large",
 "worker_failed","validation_refused","proposal_invalid","dispatch_failed"]);
const detailOf=e=>typeof e?.detail==="string"&&/^[a-z_]{1,24}$/.test(e.detail)?e.detail:undefined;
// The HTTP status a provider refused with, when the seam recorded one: a number, never the provider's text.
const statusOf=e=>Number.isInteger(e?.status)&&e.status>=400&&e.status<=599?e.status:undefined;
// Every validation_* code (a failed check, a timeout, an output limit) is the validator refusing the candidate: the owner
// reads that as validation_refused, not as a dispatch that never ran. The exact code stays in the run's outcome.
// A scope request gives the claim back as worker_tool_refused, a reason Sesh already accepts; the run keeps its own code.
export const reasonOf=code=>code==="worker_scope_needed"?"worker_tool_refused":RELEASE_REASONS.includes(code)?code:code.startsWith("validation_")?"validation_refused":"dispatch_failed";
// Giving a claim back is only ever attempted when the operator's policy lists the capability.
const releaseGranted=()=>policy()?.service?.grants?.includes("sesh.release@1")===true;
const reportGranted=()=>policy()?.service?.grants?.includes("sesh.report@1")===true;
const codeOf=e=>typeof e?.code==="string"&&/^[a-z_]{1,64}$/.test(e.code)?e.code:"dispatch_failed";

export function validatePayload(p){
 if(!p||typeof p!=="object"||Array.isArray(p)||Object.keys(p).sort().join()!=="id,ready_revision,text_hash"||
    !isTicketId(p.id)||!Number.isSafeInteger(p.ready_revision)||p.ready_revision<1||p.ready_revision>2147483647||
    typeof p.text_hash!=="string"||!HASH.test(p.text_hash))throw new SeamError("invalid_payload");
 return Object.freeze({id:p.id,ready_revision:p.ready_revision,text_hash:p.text_hash});
}

export function createDispatcher({store,client,seams,reportOwner,requireContract=true,dispatch=dispatchOnce,report=dispatchReport,visibility="shared",owner=randomBytes(16).toString("hex"),log=()=>{},bootRecovery=Promise.resolve(),retryDelays=[15000,60000,180000,300000],wait=ms=>new Promise(r=>setTimeout(r,ms).unref())}){
 const resolved=resolveSeams(seams);
 let checking=false,active=false,recovery;
 const reconcile=()=>{
  // Operator polling and wake-ups share one recovery, including remote delivery writes.
  if(!recovery)recovery=(async()=>{
   await bootRecovery;
   const args={store,client,owner:active?owner:undefined,log};
   return await reconcileReport(args)??await reconcileDelivery({...args,runtime:resolved.runtime})??await reconcileDispatchLock(args);
  })().finally(()=>{recovery=undefined;});
  return recovery;
 };
 // A delivery that failed is tried again while its claim can still be submitted, not only at the next wake-up or
 // restart. Recovery repeats no worker, claim or PR creation; its own checks end it once the claim expires.
 const retryDelivery=async()=>{
  for(const ms of retryDelays){
   await wait(ms);
   const left=active?undefined:store.dispatchRecovery();
   if(!left?.delivery&&left?.report?.state!=="pending")return;
   const r=await reconcile();
   if(r?.released||["delivery_claim_expired","delivery_sesh_mismatch"].includes(r?.code))return;
  }
 };
 const run=async(p,recovered)=>{
  const lock={ticketId:p.id,revision:p.ready_revision,owner};
  let claimState="none",receipt;
  const read=async()=>{
   const t=await client.readTicket(p.id);
   if(t?.id!==p.id||t.ready_revision!==p.ready_revision||t.text_hash!==p.text_hash)throw new SeamError("stale_notification");
   return t;
  };
  try{
   const live=await read();
   if(live.status==="doing"&&!recovered){store.releaseDispatchLock(lock);return {outcome:"already_claimed"};}
   if(live.status!=="ready"&&live.status!=="doing"){store.releaseDispatchLock(lock);return {outcome:"not_ready"};}
   const binding=approvedTicket(live,{recover:recovered});
   const asked=parseReport(live.description);
   const scope=asked?reportApproval(live,reportOwner,{recover:recovered}).scope:await resolved.scope.resolve(binding);
   // Report scope comes from the owner's fresh Sesh approval; write scope still requires Hades.
   if((asked!==undefined)!==(scope.effect===REPORT_EFFECT))throw new SeamError("report_effect_mismatch");
   const claimTicket=async b=>{
    try{const r=await client.claimTicket(b);claimState="succeeded";receipt=r;return r;}
    catch(e){claimState=e?.outcome==="refused"?"refused":"uncertain";throw e;}
   };
   if(asked){
    if(!reportGranted())throw new SeamError("report_not_granted");
    // The run reads whatever the owner may read. Only the owner may watch it.
    if(visibility!=="per-initiator")throw new SeamError("report_visibility_shared");
    if(typeof resolved.runtime.buildReport!=="function"||typeof client.sendReport!=="function")throw new SeamError("report_not_configured");
    const result=await report({...await resolved.runtime.buildReport(scope),store,recover:recovered,repo:scope.repo,files:scope.files,newFiles:scope.newFiles,
     readMode:scope.readMode,effect:scope.effect,readTicket:read,ownerSubject:reportOwner,claimTicket,sendReport:client.sendReport});
    if(result?.status==="not_ready"){store.releaseDispatchLock(lock);return {outcome:"not_ready"};}
    if(result?.reported!==true)throw new SeamError("dispatch_unconfirmed");
    store.releaseDispatchLock(lock);
    return {outcome:"reported"};
   }
   const runtime=await resolved.runtime.build(scope);
   const result=await dispatch({...runtime,store,requireContract,recover:recovered,repo:scope.repo,files:scope.files,newFiles:scope.newFiles,...(scope.readMode===undefined?{}:{readMode:scope.readMode}),
    readTicket:read,readParent:id=>client.readTicket(id),admit:resolved.admission.admit,preflight:resolved.validation.preflight,validate:resolved.validation.validate,
    claimTicket,
    submit:client.submit,
    // Observation only (scope-prediction.mjs): read through the same private bridge, never a worker tool.
    predictScope:({task,repo})=>predictScope({task,repo,readContext:client.readContext})});
   if(result?.status==="not_ready"){store.releaseDispatchLock(lock);return {outcome:"not_ready"};}
   if(typeof result?.pr!=="string")throw new SeamError("dispatch_unconfirmed");
   store.releaseDispatchLock(lock);
   return {outcome:"submitted"};
  }catch(e){
   // A claim made in this run is given back only when the store proves nothing external happened (no run, or a
   // stopped run with no PR write begun), the policy grants the capability, and Sesh confirms it for this claim.
   // Then the claim and the run are both resolved, so the lock goes too and the owner can approve again at once.
   let released=false;
   if(!recovered&&claimState==="succeeded"&&receipt&&releaseGranted()&&typeof client.releaseClaim==="function"&&
      store.canReleaseClaim(p.id,p.ready_revision)){
    try{released=(await client.releaseClaim({claim:receipt,reason:reasonOf(codeOf(e))}))===true;}catch{released=false;}
   }
   if(released){store.releaseDispatchLock(lock);return {outcome:"failed",code:codeOf(e),...(detailOf(e)?{detail:detailOf(e)}:{}),...(statusOf(e)?{status:statusOf(e)}:{}),retained:false,released:true};}
   // Otherwise release only when provably nothing external happened. Every other failure keeps
   // the durable lock: operator reconciliation, never a second worker, claim or PR.
   const retained=recovered||claimState==="succeeded"||claimState==="uncertain"||store.hasRun(p.id,p.ready_revision);
   if(!retained)store.releaseDispatchLock(lock);
   return {outcome:"failed",code:codeOf(e),...(detailOf(e)?{detail:detailOf(e)}:{}),...(statusOf(e)?{status:statusOf(e)}:{}),retained};
  }
 };
 return Object.freeze({
  reconcile,
  async handle(payload){
   let p;
   try{p=validatePayload(payload);}catch{return {status:"refused",code:"invalid_payload"};}
   const missing=firstUnconfigured(resolved);
   if(missing){
    // A read-only report needs its own approval and runtime, not Hades or a write validator.
    // Classify only a fresh, bound Sesh read before taking a lock. run() rechecks it again.
    try{
     const item=await client.readTicket(p.id);
     if(item?.id!==p.id||item.ready_revision!==p.ready_revision||item.text_hash!==p.text_hash)
      throw new SeamError("stale_notification");
     if(!parseReport(item.description))return {status:"refused",code:missing};
     reportApproval(item,reportOwner,{recover:true});
     if(resolved.runtime.configured!==true)return {status:"refused",code:"runtime_not_configured"};
    }catch(e){return {status:"refused",code:codeOf(e)};}
   }
   if(active)return {status:"busy",code:"in_flight"};
   if(checking)return {status:"busy",code:"recovery_in_flight"};
   checking=true;
   try{await reconcile();}
   catch{return {status:"refused",code:"recovery_unavailable"};}
   finally{checking=false;}
   let lock;
   try{lock=store.acquireDispatchLock({ticketId:p.id,revision:p.ready_revision,owner});}
   catch{return {status:"refused",code:"lock_unavailable"};}
   if(!lock.acquired)return {status:lock.reason==="in_flight"?"busy":"reconcile_required",code:lock.reason};
   active=true;
   const done=run(p,lock.recovered).then(r=>{log("SESH_DISPATCH "+r.outcome+(r.code?" "+r.code:"")+(r.detail?" "+r.detail:"")+(r.status?" http_"+r.status:"")+(r.retained?" lock_retained":"")+(r.released?" claim_released":""));log("SESH_TICKET t"+p.id+" r"+p.ready_revision);
    // The same outcome, for the run's trace. Best effort: never a reason for the dispatch to fail.
    try{store.recordRunTrace?.(p.id,p.ready_revision,"run.outcome",{outcome:r.outcome,...(r.code?{code:r.code}:{}),...(r.detail?{detail:r.detail}:{}),...(r.status?{status:r.status}:{}),retained:r.retained===true,released:r.released===true});}catch{}
    return r;}).finally(()=>{active=false;});
   done.then(r=>r.outcome==="failed"&&r.retained?retryDelivery():undefined).catch(()=>log("SESH_DELIVERY retry_failed"));
   return {status:"accepted",done};
  }
 });
}

const MAX_BODY=1024;
const send=(res,status,body)=>{res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"});res.end(JSON.stringify(body));};
export function createDispatchServer({secret,dispatcher}){
 if(typeof secret!=="string"||!SECRET_RE.test(secret)||typeof dispatcher?.handle!=="function")throw Error("invalid dispatch server configuration");
 const want=sha("Bearer "+secret);
 const server=createServer(async(req,res)=>{
  try{
   const auth=req.headers.authorization;
   if(!["127.0.0.1","::ffff:127.0.0.1"].includes(req.socket.remoteAddress)||
      typeof auth!=="string"||!timingSafeEqual(sha(auth),want))return send(res,403,{error:"refused"});
   if(req.method!=="POST"||req.url!=="/internal/v1/sesh-dispatch")return send(res,404,{error:"not found"});
   if(req.headers["content-type"]!=="application/json")return send(res,415,{error:"unsupported media"});
   let size=0;const chunks=[];
   for await(const chunk of req){size+=chunk.length;if(size>MAX_BODY)return send(res,413,{error:"too large"});chunks.push(chunk);}
   let body;
   try{body=JSON.parse(Buffer.concat(chunks).toString("utf8"));}catch{return send(res,400,{status:"refused",code:"invalid_payload"});}
   const {done,...reply}=await dispatcher.handle(body);
   send(res,reply.status==="accepted"?202:reply.code==="invalid_payload"?400:200,reply);
  }catch{
   if(!res.headersSent)send(res,500,{error:"refused"});
  }
 });
 server.requestTimeout=15000;server.headersTimeout=10000;server.maxHeadersCount=24;
 return server;
}
