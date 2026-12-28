// A content-free view of historical controller records, never an admission,
// approval certificate, current entitlement check, or permission to replay work.
import {fileScopeHash} from "./scope-policy.mjs";
import {validationEvidence} from "./validation-evidence.mjs";

const sha40=/^[0-9a-f]{40}$/,sha64=/^[0-9a-f]{64}$/,textHash=/^sha256:[0-9a-f]{64}$/;
const runId=/^sesh-[0-9a-f]{64}$/;
// Historical evidence must not depend on today's repository/check policy.
const repoName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const object=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const matches=(v,re)=>typeof v==="string"&&re.test(v);
const positive=v=>Number.isSafeInteger(v)&&v>0;
const timestamp=v=>Number.isSafeInteger(v)&&v>=0;
const same=(a,b,keys)=>keys.every(([left,right=left])=>a[left]===b[right]);
class InconsistentRecords extends Error {}
const requireRecord=condition=>{if(!condition)throw new InconsistentRecords();};
const absent=()=>({status:"unrecorded"});
const shell=status=>({version:1,status,basis:"historical_records"});
const unavailable=status=>({...shell(status),...Object.fromEntries(
 ["approval","admission","claim","scope","validation","delivery"].map(k=>[k,{status:"unavailable"}]))});

function scopeRecord(scope){
 requireRecord(object(scope)&&Array.isArray(scope.files)&&Array.isArray(scope.newFiles)&&scope.files.length>0&&
  scope.files.length+scope.newFiles.length<=16&&(scope.readMode===undefined||scope.readMode==="repository"));
 const paths=[...scope.files,...scope.newFiles];
 requireRecord(paths.every(p=>typeof p==="string"&&p.length>0&&p.length<=512&&p.isWellFormed()&&!/[\x00-\x1f\x7f]/.test(p))&&
  new Set(paths).size===paths.length);
 return {hash:fileScopeHash(scope),readMode:scope.readMode??"scoped",files:scope.files.length,newFiles:scope.newFiles.length};
}

export function authorityEvidence(store,run,validation=validationEvidence(store,run)){
 try{
  requireRecord(object(run)&&matches(run.name,runId)&&positive(run.ticket_id)&&positive(run.revision)&&positive(run.claim_id)&&
   matches(run.repo,repoName)&&matches(run.commit_sha,sha40)&&timestamp(run.expires_at)&&timestamp(run.updated_at)&&
   ["reserved","starting","running","stopping","stopped"].includes(run.state));
  // No envelope, subject, approval text, model trace, nonce or remote service is read.
  const pre=store.getPreclaim?.(run.ticket_id,run.revision);
  const intent=store.getDeliveryIntent?.(run.name);
  const delivery=store.getDelivery?.(run.name);
  const report=store.getReportState?.(run.name);
  const out={...shell("partial"),approval:absent(),admission:absent(),
   claim:{status:"recorded",id:run.claim_id,run:run.name,repo:run.repo,base:run.commit_sha,expiresAt:run.expires_at},
   scope:absent(),validation:absent(),delivery:absent()};
  let metadata,reportRun=false;
  if(pre!==undefined){
   requireRecord(object(pre)&&same(pre,run,[["ticket_id"],["revision"],["repo"],["commit_sha"]])&&
    matches(pre.text_hash,textHash)&&matches(pre.admission_digest,sha64)&&timestamp(pre.created_at)&&
    typeof pre.evidence==="string"&&Buffer.byteLength(pre.evidence)<=4096);
   try{metadata=JSON.parse(pre.evidence);}catch{throw new InconsistentRecords();}
   requireRecord(object(metadata)&&matches(metadata.fileScopeHash,sha64)&&
    (metadata.readMode===undefined||metadata.readMode==="repository"));
   reportRun=metadata.effect==="report";
   if(reportRun)requireRecord(metadata.readMode==="repository");
   const seshReady=metadata.authorization==="sesh_owner_ready";
   if(metadata.authorization!==undefined)requireRecord(seshReady&&reportRun);
   out.approval={status:"recorded",ticketId:pre.ticket_id,revision:pre.revision,textHash:pre.text_hash,
    recordedAt:pre.created_at,method:seshReady?"sesh_owner_ready":"unrecorded",
    ...(seshReady?{evidenceDigest:pre.admission_digest}:{})};
   // This digest covers mapped context and scope. It is NOT a signature or a
   // digest of the signed admission envelope; its profile was not retained here.
   out.admission=seshReady?{status:"not_required",reason:"sesh_owner_ready_report"}:
    {status:"recorded",evidenceDigest:pre.admission_digest,signatureProfile:"unrecorded"};
   out.scope={status:"recorded",hash:metadata.fileScopeHash,readMode:metadata.readMode??"scoped",...(metadata.effect==="report"?{effect:"report"}:{})};
  }
  if(intent!==undefined){
   requireRecord(object(intent)&&intent.version===1&&same(intent,run,[["run","name"],["repo"],["ticketId","ticket_id"],
    ["revision"],["claimId","claim_id"],["base","commit_sha"],["expiresAt","expires_at"]])&&
    matches(intent.textHash,textHash)&&[intent.baseTree,intent.head,intent.tree].every(v=>matches(v,sha40)));
   const scope=scopeRecord(intent.scope);
   if(pre!==undefined)requireRecord(intent.textHash===pre.text_hash&&scope.hash===metadata.fileScopeHash&&
    intent.scope.readMode===metadata.readMode);
   out.scope={status:pre===undefined?"recorded":"matched",...scope};
  }
  requireRecord(object(validation)&&["passed","failed","incomplete","unrecorded","unavailable"].includes(validation.status));
  if(validation.status==="unavailable")return unavailable("unavailable");
  if(report!==undefined){
   requireRecord(object(report)&&report.run_name===run.name&&run.state==="stopped"&&
    ["pending","accepted","refused"].includes(report.state)&&timestamp(report.updated_at)&&report.updated_at>=run.updated_at&&
    (metadata===undefined||reportRun));
   reportRun=true;
   out.delivery={kind:"report",status:report.state,updatedAt:report.updated_at};
  }
  if(reportRun){
   // A read-only report has no PR intent or candidate validation. Conflicting
   // write records cannot be projected as report authority, even historically.
   requireRecord(intent===undefined&&delivery===undefined&&validation.status==="unrecorded");
   out.validation={status:"not_required",reason:"read_only_report"};
   if(pre!==undefined&&report?.state==="accepted")out.status="reported";
  }else if(validation.status!=="unrecorded"){
   requireRecord(matches(validation.id,sha64)&&validation.base===run.commit_sha&&
    [validation.base,validation.baseTree,validation.head,validation.tree].every(v=>matches(v,sha40)));
   if(intent!==undefined)requireRecord(same(validation,intent,[["base"],["baseTree"],["head"],["tree"]]));
   out.validation={status:validation.status,id:validation.id,base:validation.base,baseTree:validation.baseTree,
    head:validation.head,tree:validation.tree};
  }
  if(delivery!==undefined){
   requireRecord(object(delivery)&&delivery.run_name===run.name&&run.state==="stopped"&&
    ["writing","pr_recorded","submitted"].includes(delivery.state)&&timestamp(delivery.updated_at));
   const prefix="https://github.com/"+run.repo+"/pull/";
   requireRecord(delivery.state==="writing"?delivery.pr===null:
    typeof delivery.pr==="string"&&delivery.pr.startsWith(prefix)&&/^[1-9][0-9]{0,9}$/.test(delivery.pr.slice(prefix.length)));
   if(intent!==undefined&&validation.status!=="unrecorded")requireRecord(validation.status==="passed");
   out.delivery={status:delivery.state,...(delivery.pr===null?{}:{pr:delivery.pr}),updatedAt:delivery.updated_at};
  }
  // An intent belongs to a delivery row. Missing historical evidence is a gap;
  // conflicting recorded identities must never look like a complete chain.
  requireRecord(intent===undefined||delivery!==undefined);
  if(pre!==undefined&&intent!==undefined&&validation.status==="passed"&&delivery?.state==="submitted")out.status="matched";
  return out;
 }catch(error){return unavailable(error instanceof InconsistentRecords?"inconsistent":"unavailable");}
}
