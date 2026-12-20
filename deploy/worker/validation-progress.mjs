// Advisory events for the existing per-run viewer. Pick fields individually:
// subprocess output, SDK errors and worker input are never event payloads.
import {policy} from "./policy.mjs";

const counters=["tests","passed","failed","errors","skipped","packages"];
const stages=["provisioning","checkout","candidate","check","cleanup","complete","incomplete"];
const outcomes=["running","passed","failed","timeout","output_limit","error"];
const reasons=["create","create_auth","create_limit","create_rejected","create_upstream","verify_base",
 "verify_head","verify_tree","verify_diff","base_checks","clean","write_files","git_add","tree","commit",
 "checkout","candidate_checks","cleanup"];

export function validationReason(error){
 if(error?.code==="validation_receipt_mismatch")return "receipt";
 const detail=error?.detail;
 return reasons.includes(detail)?detail:"validation";
}

export function validationProgress(store,run,repo,contract,round,phase){
 const ids=contract?.cases.map(c=>c.id)??[];
 return event=>{
  try{
   if(!stages.includes(event.stage))return;
   const checks=policy().profileFor(repo.name).checks;
   const total=checks.length*2;
   const data={round,phase,stage:event.stage,total};
   if(event.stage==="incomplete")data.reason=validationReason(event.error);
   if(event.stage==="check"){
    const {index,on,check,outcome,durationMs,stats,specs}=event;
    if(!Number.isInteger(index)||index<1||index>total||on!==(index<=checks.length?"base":"candidate")||
       check!==checks[(index-1)%checks.length].name||!outcomes.includes(outcome)||
       !Number.isSafeInteger(durationMs)||durationMs<0||durationMs>930000)return;
    Object.assign(data,{index,on,check,outcome,durationMs});
    const counts=counters.filter(k=>Number.isInteger(stats?.[k])&&stats[k]>=0&&stats[k]<=9999999);
    if(counts.length)data.stats=Object.fromEntries(counts.map(k=>[k,stats[k]]));
    const observed=Array.isArray(specs)?ids.filter(id=>specs.includes(id)):[];
    if(observed.length)data.specs=observed;
   }
   store.recordTrace?.(run,"checks.progress",data);
  }catch{} // A missing viewer or full trace cannot change a validation result.
 };
}
