// Read-only, advisory observations. Never used by dispatch, delivery or submit.
// Only a controller-recorded PR with a valid final receipt can trigger a read.
import {apiRoot,isPrUrl} from "./repo-policy.mjs";
import {jsonResponse} from "./provider-adapters.mjs";
import {checkConfigHash} from "./validation-receipt.mjs";
import {commitId} from "./git-objects.mjs";
import {fileScopeHash} from "./scope-policy.mjs";

const positive=n=>Number.isSafeInteger(n)&&n>0;
const unavailable=()=>({status:"unavailable"});
const extra=/^(edge|inferred)-(boundary|empty|concurrency|permissions|compatibility|recovery|performance|accessibility)$/;

// Optional exact lines in submitted GitHub reviews. All references resolve
// against controller data. Unknown fields, prose and proposed test results
// never cross the projection. Even a valid link is not a coverage claim.
function links(body,matrix,v){
 if(!matrix?.hasCandidate||typeof body!=="string"||body.length>16384)return [];
 const output=[];
 for(const line of body.split(/\r?\n/)){
  if(!line.startsWith("Symphony-QA/1 "))continue;
  const [,id,criterion,path,test,check,severity,state,...rest]=line.split(" ");
  if(rest.length||id!==v.id||!(matrix.criteria.some(c=>c.id===criterion)||extra.test(criterion))||
    !["info","low","medium","high","critical"].includes(severity)||
    !["open","resolved","planned","skipped","blocked","linked"].includes(state))continue;
  const file=matrix.files.findIndex(f=>f.path===path&&f.blob);
  const spec=matrix.files.findIndex(f=>f.path===test&&f.test);
  const step=v.checks.findIndex(c=>c.name===check&&c.on==="candidate");
  if(file<0||(test!=="-"&&spec<0)||(check!=="-"&&step<0))continue;
  output.push({criterion,file,spec,step,severity,state});
  if(output.length===16)break;
 }
 return output;
}
function projectReviews(list,pr,matrix,v){
 // One complete page only. Partial pages could conceal a conflicting review.
 if(!Array.isArray(list)||list.length>=100)throw Error("incomplete reviews");
 const reviews=[];
 for(const r of list){
  if(!positive(r?.id)||!positive(r.user?.id)||typeof r.state!=="string")throw Error("invalid review");
  if(r.commit_id!==v.head||r.user.id===pr.user.id||r.user.type!=="User"||
     !["MEMBER","OWNER","COLLABORATOR"].includes(r.author_association)||
     !["APPROVED","CHANGES_REQUESTED","COMMENTED"].includes(r.state)||!positive(Date.parse(r.submitted_at)))continue;
  reviews.push({id:r.id,reviewer:r.user.id,state:r.state,at:Date.parse(r.submitted_at),links:links(r.body,matrix,v)});
 }
 const states=new Set(reviews.map(r=>r.state));
 const conflict=states.has("APPROVED")&&(states.has("CHANGES_REQUESTED")||
  reviews.some(r=>r.links.some(l=>l.state==="open"||l.state==="blocked")));
 return {reviews,conflict};
}
export function createReviewReader({token,fetcher=fetch,now=Date.now}){
 if(typeof token!=="string"||!token)return;
 const cache=new Map();
 const headers={Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"};
 async function inspect(plan,url,matrix,v){
  const number=Number(url.split("/").at(-1));
  const root=apiRoot(plan.repo)+"/pulls/"+number;
  const strictFetch=async(...args)=>{
   const response=await fetcher(...args);
   if(response.status!==200||response.headers.has("link")){
    await response.body?.cancel();
    throw Object.assign(Error("incomplete GitHub evidence"),{refused:[401,403,404].includes(response.status)});
   }
   return response;
  };
  const get=path=>jsonResponse(strictFetch,root+path,{method:"GET",headers},{timeoutMs:2500,max:262144});
  // Read the head last. Never present reviews for an obsolete candidate.
  const result=await get("/reviews?per_page=100").catch(()=>null);
  // A refusal is the token's rights, which only the owner can change. GitHub answers 404 for what a token may not see.
  let pr;
  try{pr=await get("");}catch(error){return {...unavailable(),reason:error?.refused?"github_refused":"github_failed"};}
  const at=now();
  if(pr?.number!==number||pr.html_url!==url||!positive(pr.user?.id)||!["open","closed"].includes(pr.state))return unavailable();
  if(pr.state!=="open")return {status:"closed",at};
  if(pr.head?.repo?.full_name!==plan.repo||pr.base?.repo?.full_name!==plan.repo||
     pr.head.ref!==plan.branch||pr.base.ref!==plan.baseName||pr.head.sha!==v.head||pr.base.sha!==v.base)return {status:"stale",at};
  const current={status:"matched",at};
  try{return {...current,...projectReviews(result,pr,matrix,v)};}catch{return current;}
 }
 return (plan,url,matrix,v)=>{
  if(!isPrUrl(plan.repo,url))return unavailable();
  const key=JSON.stringify([plan.run,url,plan.branch,plan.baseName,v.id,!!matrix?.hasCandidate]);
  const hit=cache.get(key);
  if(hit&&now()>=hit.start&&now()-hit.start<60000)return hit.value;
  if(cache.size>=32)cache.delete(cache.keys().next().value);
  const value=inspect(plan,url,matrix,v).catch(unavailable);
  cache.set(key,{start:now(),value});
  return value;
 };
}

export function qualityEvidence(store,run,v,reader){
 let matrix;
 try{matrix=store.quality?.get(run.name,v.id);}catch{return unavailable();}
 const result={matrix,status:"unverified"};
 try{
  if(!v.id)return result;
  if(checkConfigHash(run.repo)!==v.configHash)return {...result,status:"policy_changed"};
  const delivery=store.getDelivery?.(run.name);
  if(delivery?.state==="writing")return {...result,status:"delivery_unconfirmed"};
  if(!delivery?.pr)return {...result,status:"no_pr"};
  const plan=store.getDeliveryIntent(run.name);
  const pre=store.getPreclaim(run.ticket_id,run.revision);
  if(!isPrUrl(run.repo,delivery.pr)||!["pr_recorded","submitted"].includes(delivery.state)||
    !plan||plan.run!==run.name||plan.repo!==run.repo||plan.ticketId!==run.ticket_id||plan.revision!==run.revision||
    plan.claimId!==run.claim_id||!pre||pre.text_hash!==plan.textHash||pre.commit_sha!==run.commit_sha||pre.repo!==run.repo||
    JSON.parse(pre.evidence).fileScopeHash!==fileScopeHash(plan.scope)||
    plan.base!==v.base||plan.tree!==v.tree||plan.baseTree!==v.baseTree||plan.head!==v.head||
    plan.commit.tree!==plan.tree||plan.commit.parents[0]!==(plan.target?.head??plan.base)||commitId(plan.commit)!==v.head)return unavailable();
  const record=store.requireValidationReceipt(run.name,plan);
  if(record.id!==v.id||record.pr!==delivery.pr||v.status!=="passed")return unavailable();
  if(!reader)return result;
  return Promise.resolve(reader(plan,delivery.pr,matrix,v)).then(observation=>({matrix,...observation}),unavailable);
 }catch{return unavailable();}
}
