import {resolveParent} from "./contract.mjs";
// Trusted controller only. A run is "stopping" when its sandbox was told to stop and the controller died, or the
// provider's stop failed, before the run was marked "stopped". Nothing else ever finishes that, and one such run blocks
// every later dispatch. Runs live inside one controller process, so a run that is not "stopped" when the process
// starts is orphaned by definition. This asks the provider to stop each one again and marks it "stopped" only when the
// provider confirms. Stopping a sandbox is only one part of recovery: the dispatch lock also needs Sesh evidence.
import {parseRuntime,hasRuntimeEnv} from "./runtime-seam.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {loadSandbox as defaultLoad} from "./sandbox-loader.mjs";
import {policy} from "./policy.mjs";
import {fileScopeHash} from "./scope-policy.mjs";

const codeOf=e=>typeof e?.code==="string"&&/^[a-z_]{1,40}$/.test(e.code)?e.code:"stop_unconfirmed";

// A provider call that never answers must not hold boot recovery, and the run's lock, forever.
const bounded=(promise,ms)=>new Promise((resolve,reject)=>{
 const t=setTimeout(()=>reject(Object.assign(Error("stop timed out"),{code:"stop_timeout"})),ms);
 promise.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});
});

export async function reconcileOrphans({store,runs,stop,log=console.log,now=Date.now,stopTimeoutMs=20000}){
 const out={stopped:0,left:0,released:0};
 log("SESH_RECONCILE begin n"+runs.length);
 for(const run of runs){
  try{
   if(run.state==="starting"||run.state==="running")store.mark("stopping",run.name,run.state,now());
   else if(run.state!=="stopping")continue;
   await bounded(Promise.resolve().then(()=>stop(run.name)),stopTimeoutMs);
   store.mark("stopped",run.name,"stopping",now());
   out.stopped++;
   log("SESH_RECONCILE stopped t"+run.ticket_id+" r"+run.revision);
  }catch(e){
   out.left++;
   log("SESH_RECONCILE left "+run.state+" "+codeOf(e));
  }
 }
 return out;
}

// Boot recovery asks Symphony's own Sesh bridge for the ticket, and at that moment the bridge may not be listening yet:
// the read fails, the lock is kept ("sesh_unavailable"), and nothing retried it until the next dispatch. Ask again, a
// few times, a little later. Only that one code is retried: every other answer is a real decision about the lock.
export async function retryWhileUnavailable(attempt,{delays=[5000,15000,45000,120000,300000],wait=ms=>new Promise(r=>setTimeout(r,ms)),log=console.log}={}){
 let result=await attempt();
 for(const ms of delays){
  if(result?.code!=="sesh_unavailable")break;
  await wait(ms);
  log("SESH_LOCK retry after "+Math.round(ms/1000)+"s");
  result=await attempt();
 }
 return result;
}

// Read-only Sesh ticket states fence old claims: 'open' cannot be claimed, and becoming 'ready' again
// increments ready_revision. 'ready' at the SAME revision is not proof: a pre-crash claim may still commit.
// Neither lease expiry nor ticket reopening says anything about a sandbox or an uncertain PR write.
export async function reconcileDispatchLock({store,client,owner,log=console.log}){
 const evidence=store.dispatchRecovery();
 if(!evidence)return {released:false,code:"no_lock"};
 const {lock,preclaim,run,delivery}=evidence;
 const result=(released,code)=>{
  log("SESH_LOCK "+(released?"released":"retained")+" t"+lock.ticket_id+" r"+lock.revision+" "+code);
  return {released,code};
 };
 // The current process may be validating or writing a PR even after its sandbox stopped.
 if(lock.owner===owner)return {released:false,code:"in_flight"};
 if(run&&!["reserved","stopped"].includes(run.state))return result(false,"sandbox_stop_unconfirmed");
 if(delivery)return result(false,"delivery_"+delivery.state);
 if(!preclaim)return result(false,"preclaim_missing");
 if(run&&(run.repo!==preclaim.repo||run.commit_sha!==preclaim.commit_sha))return result(false,"run_binding_mismatch");
 let ticket;
 try{ticket=await client.readTicket(lock.ticket_id);}catch(e){log("SESH_LOCK read_failed "+(typeof e?.code==="string"&&/^[a-z_]{1,64}$/.test(e.code)?e.code:"unknown"));return result(false,"sesh_unavailable");}
 if(ticket?.id!==lock.ticket_id||!Number.isSafeInteger(ticket.ready_revision)||ticket.ready_revision<lock.revision||
    !/^(open|ready|doing|review|done)$/.test(ticket.status??"")||!/^sha256:[0-9a-f]{64}$/.test(ticket.text_hash??""))
  return result(false,"sesh_binding_mismatch");
 let fenced=ticket.status==="open"||ticket.ready_revision>lock.revision;
 if(!fenced){
  if(ticket.text_hash!==preclaim.text_hash)return result(false,"sesh_binding_mismatch");
  if(ticket.status!=="doing")return result(false,"claim_unresolved");
  if(!run)return result(false,"claim_receipt_missing");
  if(policy()?.service?.grants?.includes("sesh.release@1")!==true)return result(false,"claim_release_not_granted");
  // Reconstruct only the existing receipt, never replay claim. A lost release response is safe to retry;
  // if it succeeded, the next read sees 'open'. The bridge checks the exact claim id/revision/hash/nonce.
  const claim={service:policy().service.id,id:lock.ticket_id,claim_id:run.claim_id,ready_revision:lock.revision,
   text_hash:preclaim.text_hash,nonce:preclaim.nonce,expires_at:new Date(run.expires_at).toISOString()};
  try{fenced=await client.releaseClaim({claim,reason:"dispatch_failed"})===true;}
  catch{return result(false,"claim_release_unconfirmed");}
  if(!fenced)return result(false,"claim_release_unconfirmed");
 }
 return store.releaseReconciledDispatchLock(lock)?result(true,"claim_fenced"):result(false,"local_evidence_changed");
}

// A report that was saved but not known to have arrived (docs/contracts/report-runs.md). Send exactly the stored text again: Sesh
// answers the same for the same rows, whatever happened to the ticket or the lease since. Only when Sesh definitely refuses it
// and the claim can no longer take it is the report given up; then the ordinary claim release may follow.
export async function reconcileReport({store,client,owner,log=console.log,now=Date.now}){
 const evidence=store.dispatchRecovery();
 if(!evidence?.report||evidence.report.state==="refused")return undefined;
 const {lock,preclaim,run,report}=evidence;
 const result=(released,code)=>{
  log("SESH_REPORT "+(released?"released":"retained")+" t"+lock.ticket_id+" r"+lock.revision+" "+code);
  return {released,code};
 };
 if(lock.owner===owner)return {released:false,code:"in_flight"};
 if(run?.state!=="stopped")return result(false,"sandbox_stop_unconfirmed");
 const free=code=>store.releaseReconciledDispatchLock(lock)?result(true,code):result(false,"local_evidence_changed");
 if(report.state==="accepted")return free("report_accepted");
 if(!preclaim||preclaim.repo!==run.repo||preclaim.commit_sha!==run.commit_sha)return result(false,"report_binding_mismatch");
 const claim={service:policy().service.id,id:lock.ticket_id,claim_id:run.claim_id,ready_revision:lock.revision,
  text_hash:preclaim.text_hash,nonce:preclaim.nonce,expires_at:new Date(run.expires_at).toISOString()};
 let refused=false;
 try{
  if(await client.sendReport({claim,report:report.text})===true){
   store.acceptReport(run.name,now());
   try{store.recordTrace?.(run.name,"report.recovered",{});}catch{}
   return free("report_accepted");
  }
 }catch(e){refused=e?.outcome==="refused";}
 if(!refused)return result(false,"report_unconfirmed");
 let ticket;
 try{ticket=await client.readTicket(lock.ticket_id);}catch{return result(false,"sesh_unavailable");}
 if(ticket?.id!==lock.ticket_id||!Number.isSafeInteger(ticket.ready_revision)||ticket.ready_revision<lock.revision||
    !/^(open|ready|doing|review|done)$/.test(ticket.status??""))return result(false,"sesh_binding_mismatch");
 const live=ticket.ready_revision===lock.revision&&ticket.status==="doing";
 // A refusal while the claim is live may pass (a grant or a deployment in between): keep the report and try again.
 if(live&&now()<run.expires_at)return result(false,"report_refused");
 // 'ready' at the same revision fences nothing (see reconcileDispatchLock).
 if(ticket.ready_revision===lock.revision&&ticket.status==="ready")return result(false,"claim_unresolved");
 store.refuseReport(run.name,now());
 return live?undefined:free("report_refused");
}

// A delivery is never handled by ordinary lock/claim release. Verify the journal against
// its original preclaim, then GitHub, then the idempotent Sesh submit. No new worker or claim.
export async function reconcileDelivery({store,client,runtime,owner,log=console.log,now=Date.now}){
 const evidence=store.dispatchRecovery();
 if(!evidence?.delivery)return undefined;
 const {lock,preclaim,run,delivery}=evidence;
 const result=(released,code)=>{
  log("SESH_DELIVERY "+(released?"released":"retained")+" t"+lock.ticket_id+" r"+lock.revision+" "+code);
  return {released,code};
 };
 if(lock.owner===owner)return {released:false,code:"in_flight"};
 if(run?.state!=="stopped"||store.unresolved().length)return result(false,"sandbox_stop_unconfirmed");
 if(typeof runtime?.recoverDelivery!=="function")return result(false,"delivery_recovery_unconfigured");
 const p=store.getDeliveryIntent(run.name);
 if(!p)return result(false,"delivery_intent_missing");
 try{store.requireValidationReceipt(run.name,p);}catch{return result(false,"delivery_validation_missing");}
 try{
  if(!preclaim||preclaim.repo!==run.repo||preclaim.commit_sha!==run.commit_sha||p.run!==run.name||p.repo!==run.repo||p.base!==run.commit_sha||
    p.ticketId!==lock.ticket_id||p.revision!==lock.revision||p.claimId!==run.claim_id||p.textHash!==preclaim.text_hash||p.expiresAt!==run.expires_at||
    fileScopeHash(p.scope)!==JSON.parse(preclaim.evidence).fileScopeHash)return result(false,"delivery_binding_mismatch");
 }catch{return result(false,"delivery_binding_mismatch");}
 let ticket;
 try{ticket=await client.readTicket(lock.ticket_id);}catch(e){log("SESH_LOCK read_failed "+(typeof e?.code==="string"&&/^[a-z_]{1,64}$/.test(e.code)?e.code:"unknown"));return result(false,"sesh_unavailable");}
 if(ticket?.id!==lock.ticket_id||ticket.ready_revision!==lock.revision||ticket.text_hash!==preclaim.text_hash||!["doing","review","done"].includes(ticket.status))
  return result(false,"delivery_sesh_mismatch");
 // The owner closed this exact revision and its claim has expired, so nothing is left to submit. Free the slot
 // without reading or writing GitHub; the delivery journal stays as the record of what was not confirmed.
 if(ticket.status==="done"){
  if(now()<run.expires_at)return result(false,"delivery_claim_live");
  return store.releaseClosedDeliveryLock(lock,run.name)?result(true,"delivery_ticket_closed"):result(false,"local_evidence_changed");
 }
 if(ticket.status==="doing"&&now()>=run.expires_at-30000)return result(false,"delivery_claim_expired");
 const claim={service:policy().service.id,id:lock.ticket_id,claim_id:run.claim_id,ready_revision:lock.revision,
  text_hash:preclaim.text_hash,nonce:preclaim.nonce,expires_at:new Date(run.expires_at).toISOString()};
 try{
  const approval=JSON.parse(preclaim.evidence);
  if(approval.target||p.target){
   const parent=await resolveParent({store,spec:{parent:approval.target,id:approval.contract},
    binding:{ticketId:p.ticketId,session:p.session},repo:{name:p.repo,commit:p.base},scope:p.scope,
    subject:approval.subject,readParent:id=>client.readTicket(id)});
   if(JSON.stringify(p.target)!==JSON.stringify(parent.target))return result(false,"delivery_binding_mismatch");
  }
  // A review ticket can only confirm an existing PR/submit. It never authorizes creation.
  const pr=await runtime.recoverDelivery(p,{attempt:()=>store.beginPRAttempt(run.name)},
   {allowCreate:ticket.status==="doing"&&delivery.state==="writing"});
  if(delivery.state==="writing")store.recordPR(run.name,pr);
  else if(delivery.pr!==pr)return result(false,"delivery_receipt_mismatch");
  // Sesh validates the original id/revision/hash/nonce and PR, including an exact replay
  // after a lost response. Seeing 'review' alone is never treated as submission proof.
  if(await client.submit({claim,pr})!==true)return result(false,"delivery_submit_unconfirmed");
  if(delivery.state!=="submitted")store.markSubmitted(run.name,pr);
  const released=store.releaseSubmittedDispatchLock(lock,run.name,pr);
  // The run ended with the failure that interrupted delivery; say that delivery then completed, so the timeline does not end on it.
  if(released)try{store.recordTrace?.(run.name,"delivery.recovered",{pr});}catch{}
  return released?result(true,"delivery_submitted"):result(false,"local_evidence_changed");
 }catch(e){
  const code=typeof e?.code==="string"&&/^delivery_[a-z_]{1,32}$/.test(e.code)?e.code:"delivery_unconfirmed";
  return result(false,code);
 }
}

// `runs` is read once, by the caller, before dispatch can start a run of its own; only those are touched.
export async function reconcileOnBoot({env=process.env,store,runs,loadSandbox=defaultLoad,log=console.log}){
 if(!runs.length){log("SESH_RECONCILE none");return {stopped:0,left:0,released:0,skipped:false};}
 if(!hasRuntimeEnv(env)){log("SESH_RECONCILE skipped runtime_not_configured");return {stopped:0,left:runs.length,released:0,skipped:true};}
 try{
  const c=parseRuntime(env);
  const Sandbox=await loadSandbox();
  const worker=vercelWorker({Sandbox,token:c.token,teamId:c.teamId,projectId:c.projectId,snapshotId:c.snapshotId,broker:c.broker});
  return await reconcileOrphans({store,runs,stop:n=>worker.stop(n),log});
 }catch(e){
  log("SESH_RECONCILE skipped "+codeOf(e));
  return {stopped:0,left:runs.length,released:0,skipped:true};
 }
}
