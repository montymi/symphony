// Trusted controller. All injected operations are privileged; no worker chooses them.
import {planRun,withReservedWorker} from "./lifecycle.mjs";
import {githubReader,subconsciousInference} from "./provider-adapters.mjs";
export async function executeApproved({store,claim,repo,session,task,files,newFiles=[],architecture,broker,create,launch,validate,writePR,submit,limits,spend}){
 if(!Array.isArray(files)||!Array.isArray(newFiles)||files.length<1||files.length+newFiles.length>16||new Set([...files,...newFiles]).size!==files.length+newFiles.length||
    [...files,...newFiles].some(p=>typeof p!=="string"||!p||p.length>512||p.split("/").some(x=>!x||[".","..",".git"].includes(x.toLowerCase()))||/[%\\\\\x00-\x1f]/.test(p))||
    typeof task!=="string"||Buffer.byteLength(task)>16384||!task||
    (architecture!==undefined&&(!["available","unavailable"].includes(architecture?.status)||
      (architecture.status==="available"&&(typeof architecture.context!=="string"||!architecture.context||Buffer.byteLength(architecture.context)>12000))))||
    typeof broker!=="string"||!/^https:\/\/[a-z0-9.-]+(?::[0-9]+)?$/.test(broker))throw Error("invalid approved scope");
 const plan=planRun(claim,repo),reservation=store.reserve(plan,claim);
 const result=await withReservedWorker({plan,reservation,create,mark:(...args)=>store.mark(...args),execute:async(vm)=>{
   const token=store.grantBroker(plan.name,{...limits,files});
   try{
     store.grantSpend(plan.name,spend);
     return await launch(vm,{config:{broker,run:plan.name,repo:repo.name,commit:repo.commit,task,files,...(newFiles.length?{newFiles}:{}),...(architecture?.status==="available"?{architecture:architecture.context}:{})},token});
   }finally{store.revokeBroker(plan.name);}
 }});
 if(!result||result.run!==plan.name||result.repo!==repo.name||result.commit!==repo.commit||
    !result.replacements||typeof result.replacements!=="object"||Array.isArray(result.replacements)||
    !Object.keys(result.replacements).length||Buffer.byteLength(JSON.stringify(result.replacements))>65536||
    Object.entries(result.replacements).some(([p,v])=>(!files.includes(p)&&!newFiles.includes(p))||typeof v!=="string"||v.includes("\x00")))throw Error("invalid worker proposal");
 if(Date.now()>=plan.expiresAt-30000||store.get(plan.name)?.state!=="stopped")throw Error("claim expired or cleanup unconfirmed");
 if(await validate({repo,replacements:result.replacements,claim})!==true)throw Error("proposal validation refused");
 if(Date.now()>=plan.expiresAt-30000)throw Error("claim expired");
 store.beginDelivery(plan.name);
 const pr=await writePR({repo,replacements:result.replacements,claim,run:plan.name,title:task.split("\n")[0],session});
 if(typeof pr!=="string"||!pr.startsWith("https://github.com/"+repo.name+"/pull/")||!/^\d+$/.test(pr.split("/").at(-1)))throw Error("invalid PR reference");
 store.recordPR(plan.name,pr);
 if(Date.now()>=plan.expiresAt-30000)throw Error("claim expired after PR creation; reconcile recorded receipt");
 if(await submit({claim,pr})!==true)throw Error("submission not confirmed; reconcile manually");
 store.markSubmitted(plan.name,pr);
 return {run:plan.name,pr};
}
export function controllerProviders({store,githubToken,provider}){
 return {readFile:op=>githubReader({token:githubToken,repo:op.repo,commit:op.commit})(op),
 infer:subconsciousInference({...provider,reserveSpend:(op,cost)=>store.reserveSpend(op,cost)})};
}
