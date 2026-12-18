// Trusted controller only. A run is "stopping" when its sandbox was told to stop and the controller died, or the
// provider's stop failed, before the run was marked "stopped". Nothing else ever finishes that, and one such run blocks
// every later dispatch. Runs live inside one controller process, so a run that is not "stopped" when the process
// starts is orphaned by definition. This asks the provider to stop each one again and marks it "stopped" only when the
// provider confirms. A stop that is not confirmed leaves the run exactly as it was.
import {parseRuntime,hasRuntimeEnv} from "./runtime-seam.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {loadSandbox as defaultLoad} from "./sandbox-loader.mjs";

const codeOf=e=>typeof e?.code==="string"&&/^[a-z_]{1,40}$/.test(e.code)?e.code:"stop_unconfirmed";

// A provider call that never answers must not hold boot recovery, and the run's lock, forever.
const bounded=(promise,ms)=>new Promise((resolve,reject)=>{
 const t=setTimeout(()=>reject(Object.assign(Error("stop timed out"),{code:"stop_timeout"})),ms);
 promise.then(v=>{clearTimeout(t);resolve(v);},e=>{clearTimeout(t);reject(e);});
});

export async function reconcileOrphans({store,runs,stop,log=console.log,now=Date.now,stopTimeoutMs=20000}){
 const out={stopped:0,left:0,released:0};
 log("RUN_RECONCILE begin runs="+runs.length);
 for(const run of runs){
  const tag=run.name.slice(0,13);
  try{
   if(run.state==="starting"||run.state==="running")store.mark("stopping",run.name,run.state,now());
   else if(run.state!=="stopping")continue;
   await bounded(Promise.resolve().then(()=>stop(run.name)),stopTimeoutMs);
   store.mark("stopped",run.name,"stopping",now());
   out.stopped++;
   if(store.releaseLockOfStoppedRun(run.name))out.released++;
   log("RUN_RECONCILE stopped "+tag+" ticket="+run.ticket_id+" revision="+run.revision);
  }catch(e){
   out.left++;
   log("RUN_RECONCILE left "+tag+" "+run.state+" "+codeOf(e));
  }
 }
 return out;
}

// `runs` is read once, by the caller, before dispatch can start a run of its own; only those are touched.
export async function reconcileOnBoot({env=process.env,store,runs,loadSandbox=defaultLoad,log=console.log}){
 if(!runs.length){log("RUN_RECONCILE none runs=0");return {stopped:0,left:0,released:0,skipped:false};}
 if(!hasRuntimeEnv(env)){log("RUN_RECONCILE skipped runtime_not_configured runs="+runs.length);return {stopped:0,left:runs.length,released:0,skipped:true};}
 try{
  const c=parseRuntime(env);
  const Sandbox=await loadSandbox();
  const worker=vercelWorker({Sandbox,token:c.token,teamId:c.teamId,projectId:c.projectId,snapshotId:c.snapshotId,broker:c.broker});
  return await reconcileOrphans({store,runs,stop:n=>worker.stop(n),log});
 }catch(e){
  log("RUN_RECONCILE skipped "+codeOf(e)+" runs="+runs.length);
  return {stopped:0,left:runs.length,released:0,skipped:true};
 }
}
