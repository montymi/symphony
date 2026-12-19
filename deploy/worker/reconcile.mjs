// Trusted controller only. A run is "stopping" when its sandbox was told to stop and the controller died, or the
// provider's stop failed, before the run was marked "stopped". Nothing else ever finishes that, and one such run blocks
// every later dispatch. Runs live inside one controller process, so a run that is not "stopped" when the process
// starts is orphaned by definition. This asks the provider to stop each one again and marks it "stopped" only when the
// provider confirms. Stopping a sandbox is only one part of recovery: the dispatch lock also needs Sesh evidence.
import {parseRuntime,hasRuntimeEnv} from "./runtime-seam.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {loadSandbox as defaultLoad} from "./sandbox-loader.mjs";
import {policy} from "./policy.mjs";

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
 try{ticket=await client.readTicket(lock.ticket_id);}catch{return result(false,"sesh_unavailable");}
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
