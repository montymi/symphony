// Trusted controller only; workers never receive upstream credentials.
// Fixed upstream endpoints, no redirects, bounded responses, no retries.
import {normalizeChat,chatBytes} from "./chat-contract.mjs";
import {isRepo} from "./repo-policy.mjs";
const MAX=131072;
// GitHub reads are small and quick; a model call may write a long reply, so it gets a larger bound and more time.
const MODEL_MAX=524288,MODEL_TIMEOUT_MS=280000;
async function jsonResponse(fetcher,url,options,{max=MAX,timeoutMs=15000}={}){
 const response=await fetcher(url,{...options,redirect:"error",signal:AbortSignal.timeout(timeoutMs)});
 if(!response.ok||!response.body)throw Error("upstream refused");
 const reader=response.body.getReader();let size=0;const chunks=[];
 try{
  for(;;){const {done,value}=await reader.read();if(done)break;
   size+=value.byteLength;if(size>max)throw Error("upstream response too large");chunks.push(Buffer.from(value));
  }
 }finally{await reader.cancel().catch(()=>{});}
 return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
const shaPattern=/^[0-9a-f]{40}$/;
const safePath=p=>typeof p==="string"&&p.length>0&&p.length<=512&&!/[\\%\x00-\x1f\x7f]/.test(p)&&p.split("/").every(s=>s&&s!=="."&&s!==".."&&s.toLowerCase()!==".git");
export function githubReader({token,repo,commit,fetcher=fetch}){
 if(typeof token!=="string"||!token||!isRepo(repo)||!shaPattern.test(commit))throw Error("invalid GitHub binding");
 const headers={Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"};
 const root="https://api.github.com/repos/"+repo;
 const get=path=>jsonResponse(fetcher,root+path,{headers});
 return async op=>{
  if(op.kind!=="repo.read"||op.repo!==repo||op.commit!==commit||!safePath(op.path))throw Error("repository scope refused");
  // Walk immutable Git trees, not Contents API (which may follow symlinks).
  const head=await get("/git/commits/"+commit);
  if(head.sha!==commit||!shaPattern.test(head.tree?.sha))throw Error("invalid commit");
  let tree=head.tree.sha,entry;
  const parts=op.path.split("/");
  if(parts.length>20)throw Error("path too deep");
  for(let i=0;i<parts.length;i++){
   const data=await get("/git/trees/"+tree);
   if(data.sha!==tree||data.truncated||!Array.isArray(data.tree))throw Error("invalid tree");
   entry=data.tree.find(e=>e.path===parts[i]);
   if(!entry||!shaPattern.test(entry.sha))throw Error("path not found");
   if(i<parts.length-1){
    if(entry.type!=="tree"||entry.mode!=="040000")throw Error("not a directory");
    tree=entry.sha;
   }
  }
  if(entry.type!=="blob"||!["100644","100755"].includes(entry.mode)||!Number.isSafeInteger(entry.size)||entry.size<0||entry.size>65536)throw Error("not a bounded regular file");
  const blob=await get("/git/blobs/"+entry.sha);
  if(blob.sha!==entry.sha||blob.encoding!=="base64"||typeof blob.content!=="string"||blob.size!==entry.size)throw Error("invalid blob");
  const bytes=Buffer.from(blob.content,"base64");
  if(bytes.length!==entry.size||bytes.includes(0))throw Error("not a text file");
  return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
 };
}
// Only an owner-approved fixed-price provider contract may be supplied.
// The ledger reserves integer microdollars before any call, with no refund.
export function modelInference({token,models,reserveSpend,fetcher=fetch}){
 if(typeof token!=="string"||!token||typeof reserveSpend!=="function"||!models||typeof models!=="object")throw Error("invalid model configuration");
 return async op=>{
  if(op.kind!=="model.infer"||typeof op.input!=="string"||Buffer.byteLength(op.input)>65536||
     !Number.isSafeInteger(op.maxOutputTokens)||op.maxOutputTokens<1||!Object.hasOwn(models,op.model))throw Error("model scope refused");
  const price=models[op.model];
  // Operator-supplied conservative upper bound, including provider framing.
  // Prices in microdollars per 1M tokens; no automatic routing/fallback.
  for(const n of [price.inputPerMillion,price.outputPerMillion,price.overheadTokens])if(!Number.isSafeInteger(n)||n<0)throw Error("invalid tariff");
  if(price.inputPerMillion<1||price.outputPerMillion<1||price.overheadTokens<64)throw Error("invalid tariff");
  const input=BigInt(Buffer.byteLength(op.input)+price.overheadTokens),output=BigInt(op.maxOutputTokens);
  const cost=(input*BigInt(price.inputPerMillion)+output*BigInt(price.outputPerMillion)+999999n)/1000000n;
  if(cost<=0n||cost>BigInt(Number.MAX_SAFE_INTEGER))throw Error("invalid reservation");
  await reserveSpend(op,Number(cost));
  const data=await jsonResponse(fetcher,"https://openrouter.ai/api/v1/chat/completions",{
   method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
   body:JSON.stringify({model:op.model,messages:[{role:"user",content:op.input}],max_tokens:op.maxOutputTokens,stream:false,provider:{allow_fallbacks:false,require_parameters:true,max_price:{prompt:price.inputPerMillion/1000000,completion:price.outputPerMillion/1000000}}})
  });
  if(data.model!==op.model||!Array.isArray(data.choices)||data.choices.length!==1||typeof data.choices[0]?.message?.content!=="string")throw Error("invalid model response");
  return data.choices[0].message.content;
 };
}

// Subconscious-specific adapter. No worker-supplied endpoint or credentials.
// Pricing must be verified and supplied by the trusted controller.
export function subconsciousInference({token,baseURL,model,tariff,reserveSpend,fetcher=fetch}){
 if(typeof token!=="string"||!token||typeof baseURL!=="string"||!baseURL.startsWith("https://")||baseURL.endsWith("/")||/[@?#\s]/.test(baseURL)||
    typeof model!=="string"||!model||typeof reserveSpend!=="function"||!tariff)throw Error("invalid Subconscious configuration");
 for(const n of [tariff.inputPerMillion,tariff.outputPerMillion,tariff.overheadTokens])
  if(!Number.isSafeInteger(n)||n<1)throw Error("invalid tariff");
 if(tariff.overheadTokens<64)throw Error("invalid overhead");
 return async op=>{
  if(op.kind!=="model.infer"||op.model!==model||!Number.isSafeInteger(op.maxOutputTokens)||op.maxOutputTokens<1)throw Error("model scope refused");
  const chat=normalizeChat(op.chat??{messages:[{role:"user",content:op.input}]});
  const cost=(BigInt(chatBytes(chat)+tariff.overheadTokens)*BigInt(tariff.inputPerMillion)+BigInt(op.maxOutputTokens)*BigInt(tariff.outputPerMillion)+999999n)/1000000n;
  if(cost<=0n||cost>BigInt(Number.MAX_SAFE_INTEGER))throw Error("invalid reservation");
  await reserveSpend(op,Number(cost));
  const data=await jsonResponse(fetcher,baseURL+"/chat/completions",{
   method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
   body:JSON.stringify({...chat,model,max_tokens:op.maxOutputTokens,stream:false})
  },{max:MODEL_MAX,timeoutMs:MODEL_TIMEOUT_MS});
  if(data.model!==model||!Array.isArray(data.choices)||data.choices.length!==1)throw Error("invalid completion");
  const m=data.choices[0].message;
  if(!m||m.role!=="assistant"||(m.content!==null&&typeof m.content!=="string"))throw Error("invalid assistant");
  // Preserve the wire completion for LangChain, including function calls.
  return JSON.stringify(data);
 };
}
