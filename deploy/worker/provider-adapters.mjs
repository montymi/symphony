// Trusted controller only; workers never receive upstream credentials.
// Fixed upstream endpoints, no redirects, bounded responses, no retries.
import {normalizeChat,chatBytes} from "./chat-contract.mjs";
import {isRepo} from "./repo-policy.mjs";
import {isDiscoveryPath as discoveryPath} from "./scope-policy.mjs";
const MAX=131072;
// GitHub reads are small and quick; a model call may write a long reply, so it gets a larger bound and more time.
const MODEL_MAX=1048576,MODEL_TIMEOUT_MS=280000;
export async function jsonResponse(fetcher,url,options,{max=MAX,timeoutMs=15000}={}){
 const response=await fetcher(url,{...options,redirect:"error",signal:AbortSignal.timeout(timeoutMs)});
 if(!response.ok||!response.body)throw Object.assign(Error("upstream refused"),
  {code:response.status>=400&&response.status<500?"upstream_refused":"upstream_outcome_unknown"});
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
  if(entry.type!=="blob"||!["100644","100755"].includes(entry.mode)||!Number.isSafeInteger(entry.size)||entry.size<0||entry.size>262144)throw Error("not a bounded regular file");
  const blob=await get("/git/blobs/"+entry.sha);
  if(blob.sha!==entry.sha||blob.encoding!=="base64"||typeof blob.content!=="string"||blob.size!==entry.size)throw Error("invalid blob");
  const bytes=Buffer.from(blob.content,"base64");
  if(bytes.length!==entry.size||bytes.includes(0))throw Error("not a text file");
  return new TextDecoder("utf-8",{fatal:true}).decode(bytes);
 };
}
// Controller-only; the broker calls it only after the durable grant authorizes the operation. The caller must first
// verify a separate, signed discovery grant for this exact repository and base commit.
// Directory metadata and source are read-only; neither operation creates a write authorization.
export const MAX_DISCOVERY_ENTRIES=512;
export function githubDiscovery({token,repo,commit,fetcher=fetch}){
 if(typeof token!=="string"||!token||!isRepo(repo)||!shaPattern.test(commit))throw Error("invalid GitHub binding");
 const headers={Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"};
 const root="https://api.github.com/repos/"+repo;
 const get=path=>jsonResponse(fetcher,root+path,{headers});
 const read=githubReader({token,repo,commit,fetcher});
 return async op=>{
  if(op?.repo!==repo||op?.commit!==commit)throw Error("repository scope refused");
  if(op.kind==="repo.read"){
   if(!discoveryPath(op.path))throw Error("discovery path refused");
   return read(op);
  }
  if(op.kind!=="repo.list"||(op.path!=="."&&!discoveryPath(op.path)))throw Error("discovery path refused");
  const head=await get("/git/commits/"+commit);
  if(head.sha!==commit||!shaPattern.test(head.tree?.sha))throw Error("invalid commit");
  let tree=head.tree.sha;
  const treeAt=async sha=>{
   const data=await get("/git/trees/"+sha);
   if(data.sha!==sha||data.truncated||!Array.isArray(data.tree))throw Error("invalid tree");
   return data.tree;
  };
  // Walk only immutable, real directories. No symlinks, gitlinks, ref guessing or Contents API.
  if(op.path!==".")for(const part of op.path.split("/")){
   const entry=(await treeAt(tree)).find(e=>e.path===part);
   if(!entry||entry.type!=="tree"||entry.mode!=="040000"||!shaPattern.test(entry.sha))throw Error("not a directory");
   tree=entry.sha;
  }
  const entries=[];
  for(const e of await treeAt(tree)){
   if(typeof e?.path!=="string"||e.path.includes("/")||!discoveryPath(op.path==="."?e.path:op.path+"/"+e.path)||!shaPattern.test(e.sha))continue;
   if(e.type==="tree"&&e.mode==="040000")entries.push({name:e.path,type:"directory"});
   else if(e.type==="blob"&&["100644","100755"].includes(e.mode)&&Number.isSafeInteger(e.size)&&e.size>=0&&e.size<=262144)
    entries.push({name:e.path,type:"file",size:e.size});
  }
  // Fail rather than silently showing an incomplete directory or accepting an ambiguous tree.
  if(entries.length>MAX_DISCOVERY_ENTRIES||new Set(entries.map(e=>e.name)).size!==entries.length)throw Error("directory listing refused");
  entries.sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  const result=JSON.stringify({path:op.path,entries});
  if(Buffer.byteLength(result)>65536)throw Error("directory listing refused");
  return result;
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

// The provider's usage report, read strictly. Anything missing, non-integer, negative, out of range, inconsistent
// (total not the sum, cached tokens beyond the prompt) or not an object is refused, and the call keeps its whole
// reservation. Reasoning tokens are informational and never priced.
const USAGE_LIMIT=2_000_000_000;
export function readUsage(u){
 if(u===undefined||u===null)return {reason:"no_usage"};
 if(typeof u!=="object"||Array.isArray(u))return {reason:"invalid_usage"};
 const n=v=>Number.isSafeInteger(v)&&v>=0&&v<=USAGE_LIMIT?v:undefined;
 const prompt=n(u.prompt_tokens),completion=n(u.completion_tokens);
 if(prompt===undefined||completion===undefined)return {reason:"invalid_usage"};
 if(u.total_tokens!==undefined&&u.total_tokens!==prompt+completion)return {reason:"invalid_usage"};
 const cachedRaw=u.prompt_tokens_details?.cached_tokens??u.cached_tokens;
 let cached;
 if(cachedRaw!==undefined){cached=n(cachedRaw);if(cached===undefined||cached>prompt)return {reason:"invalid_usage"};}
 let reasoning=n(u.completion_tokens_details?.reasoning_tokens);
 if(reasoning!==undefined&&reasoning>completion)reasoning=undefined;
 return {usage:{prompt,completion,total:prompt+completion,...(cached!==undefined?{cached}:{}),...(reasoning!==undefined?{reasoning}:{})}};
}
// What the reported usage cost, in whole microdollars. Each side is rounded UP, as the reservation is, and a call is
// never free. Cached prompt tokens cost the operator's cached rate only when there is one (never above the input
// rate), otherwise the full input rate: conservative until the tariff says otherwise.
export function actualCost(usage,tariff){
 const input=BigInt(tariff.inputPerMillion),output=BigInt(tariff.outputPerMillion);
 const cachedRate=tariff.cachedInputPerMillion===undefined?input:BigInt(tariff.cachedInputPerMillion);
 const cached=BigInt(usage.cached??0),fresh=BigInt(usage.prompt)-cached;
 const up=v=>(v+999999n)/1000000n;
 const cost=up(fresh*input+cached*(cachedRate<input?cachedRate:input))+up(BigInt(usage.completion)*output);
 return cost<1n?1:Number(cost);
}
// How a conversation's bytes divide between who said what, and the tool definitions: what the model was made to read.
export function compositionOf(chat){
 const out={};
 for(const m of chat.messages)out[m.role]=(out[m.role]??0)+Buffer.byteLength(JSON.stringify(m));
 if(Array.isArray(chat.tools))out.tools=Buffer.byteLength(JSON.stringify(chat.tools));
 return out;
}
const briefCall=c=>{
 const name=String(c?.function?.name??"").slice(0,64),raw=c?.function?.arguments;
 let path,paths,reason;try{const a=typeof raw==="string"?JSON.parse(raw):raw;if(typeof a?.path==="string")path=a.path.slice(0,512);
  // The one call whose other arguments the owner has to act on.
  if(name==="request_scope"){if(Array.isArray(a?.paths))paths=a.paths.filter(p=>typeof p==="string").slice(0,16).map(p=>p.slice(0,512));
   if(typeof a?.reason==="string")reason=a.reason.slice(0,500);}}catch{}
 return {name,...(path?{path}:{}),...(paths?{paths}:{}),...(reason?{reason}:{}),argsBytes:typeof raw==="string"?Buffer.byteLength(raw):0};
};

// Subconscious-specific adapter. No worker-supplied endpoint or credentials.
// Pricing must be verified and supplied by the trusted controller.
export function subconsciousInference({token,baseURL,model,tariff,reserveSpend,settleSpend,settle=true,thinking,fetcher=fetch}){
 // thinking: "on" or "off" sends Subconscious's chat_template_kwargs.enable_thinking; unset leaves the provider's default.
 // It is the operator's setting, never the worker's: the worker's chat is validated against a strict subset.
 if(thinking!==undefined&&!(["on","off"].includes(thinking)))throw Error("invalid Subconscious configuration");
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
  try{await reserveSpend(op,Number(cost));}
  catch{throw Object.assign(Error("spend reservation refused"),{code:"spend_denied"});}
  const started=Date.now();
  const data=await jsonResponse(fetcher,baseURL+"/chat/completions",{
   method:"POST",headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},
   body:JSON.stringify({...chat,model,max_tokens:op.maxOutputTokens,stream:false,
    ...(thinking===undefined?{}:{chat_template_kwargs:{enable_thinking:thinking==="on"}})})
  },{max:MODEL_MAX,timeoutMs:MODEL_TIMEOUT_MS});
  if(data.model!==model||!Array.isArray(data.choices)||data.choices.length!==1)throw Error("invalid completion");
  const m=data.choices[0].message;
  if(!m||m.role!=="assistant"||(m.content!==null&&typeof m.content!=="string"))throw Error("invalid assistant");
  // Settle the reservation to what the call cost, BEFORE the answer goes back: the worker's next call must see the
  // credit. Best effort and fail-safe: a settlement that cannot be made leaves the whole reservation standing.
  if(typeof settleSpend==="function"){
   try{
    const read=settle?readUsage(data.usage):{reason:"disabled"};
    await settleSpend(op,{
     actual:read.usage?actualCost(read.usage,tariff):null,reason:read.reason??"",usage:read.usage??null,
     meta:{model:op.model,maxTokens:op.maxOutputTokens,conversationBytes:chatBytes(chat),finishReason:data.choices[0].finish_reason,
      latencyMs:Date.now()-started,toolCalls:Array.isArray(m.tool_calls)?m.tool_calls.slice(0,16).map(briefCall):[],composition:compositionOf(chat)}
    });
   }catch{}
  }
  // Preserve the wire completion for LangChain, including function calls.
  return JSON.stringify(data);
 };
}
