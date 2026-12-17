// Trusted controller only. Never expose this adapter to a worker.
import {githubReader} from "./provider-adapters.mjs";
const SHA=/^[0-9a-f]{40}$/;
const RUN=/^sesh-[0-9a-f]{64}$/;
// Every branch is montymi/<session>/<ticket>/<description>; the description is the slug of the approved,
// hash-verified ticket title (never worker output), so a branch always names the work it carries.
const SLUG=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const branchFor=(ticket,title)=>{
 if(!Number.isSafeInteger(ticket)||ticket<1||typeof title!=="string"||!title.trim())throw Error("branch binding refused");
 const slug=title.normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,40).replace(/-+$/,"")||"change";
 const branch="montymi/sesh/"+ticket+"/"+slug;
 if(!SLUG.test(slug)||branch.length>80)throw Error("branch binding refused");
 return branch;
};
const ROOT="https://api.github.com/repos/montymi/sesh";
const safe=p=>typeof p==="string"&&p.length<=512&&p.split("/").every(x=>x&&x!=="."&&x!==".."&&x.toLowerCase()!==".git")&&!/[%\\\x00-\x1f\x7f]/.test(p);
export function githubWriter({token,readToken,files,newFiles=[],fetcher=fetch}){
 if(typeof token!=="string"||!token||typeof readToken!=="string"||!readToken||!Array.isArray(files)||!Array.isArray(newFiles)||files.length<1||files.length+newFiles.length>16||new Set([...files,...newFiles]).size!==files.length+newFiles.length||![...files,...newFiles].every(safe))throw Error("invalid writer scope");
 const allowed=new Set([...files,...newFiles]), additions=new Set(newFiles);
 const request=async(method,path,body,credential=token)=>{
  const res=await fetcher(ROOT+path,{method,redirect:"error",signal:AbortSignal.timeout(15000),headers:{Authorization:"Bearer "+credential,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});
  if(!res.ok||!res.body)throw Error("GitHub operation refused: "+res.status);
  const reader=res.body.getReader();let size=0;const chunks=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>262144)throw Error("GitHub response too large");chunks.push(Buffer.from(value));}}finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
 };
 const get=path=>request("GET",path,undefined,readToken);
 const post=(path,body)=>request("POST",path,body);
 return async({repo,replacements,claim,run,title})=>{
  if(repo?.name!=="montymi/sesh"||!SHA.test(repo.commit)||claim?.id!==30||claim.service!=="symphony"||!Number.isSafeInteger(claim.ready_revision)||claim.ready_revision<1||!RUN.test(run)||!replacements||Array.isArray(replacements)||typeof replacements!=="object")throw Error("writer binding refused");
  const branch=branchFor(claim.id,title);
  const entries=Object.entries(replacements);
  if(!entries.length||entries.length>allowed.size||Buffer.byteLength(JSON.stringify(replacements))>65536||entries.some(([p,v])=>!allowed.has(p)||typeof v!=="string"||v.includes("\x00")))throw Error("writer scope refused");
  const fresh=()=>{if(!Number.isFinite(Date.parse(claim.expires_at))||Date.now()>=Date.parse(claim.expires_at)-30000)throw Error("claim expired");};
  const assertBase=async()=>{const ref=await get("/git/ref/heads/main");if(ref.object?.sha!==repo.commit)throw Error("base changed");};
  fresh();await assertBase();
  const base=await get("/git/commits/"+repo.commit);
  if(base.sha!==repo.commit||!SHA.test(base.tree?.sha))throw Error("invalid base");
  const read=githubReader({token:readToken,repo:repo.name,commit:repo.commit,fetcher});
  const tree=[];
  for(const [path,content] of entries){
   const isNew=additions.has(path),parts=path.split("/");
   let sha=base.tree.sha,entry;
   for(let i=0;i<parts.length;i++){
    const t=await get("/git/trees/"+sha);
    if(t.sha!==sha||t.truncated||!Array.isArray(t.tree))throw Error("invalid tree");
    entry=t.tree.find(e=>e.path===parts[i]);
    if(i===parts.length-1&&isNew){if(entry)throw Error("new file already exists");break;}
    if(!entry||!SHA.test(entry.sha))throw Error("invalid file");
    if(i<parts.length-1&&(entry.type!=="tree"||entry.mode!=="040000"))throw Error("parent is not a directory");
    sha=entry.sha;
   }
   if(isNew){tree.push({path,mode:"100644",type:"blob",content});continue;}
   if(entry.type!=="blob"||!["100644","100755"].includes(entry.mode))throw Error("not a regular file");
   const original=await read({kind:"repo.read",repo:repo.name,commit:repo.commit,path});
   if(original===content)throw Error("no-op replacement");
   tree.push({path,mode:entry.mode,type:"blob",content});
  }
  fresh();await assertBase();
  const proposed=await post("/git/trees",{base_tree:base.tree.sha,tree});
  if(!SHA.test(proposed.sha))throw Error("invalid proposed tree");
  const commit=await post("/git/commits",{message:"Sesh #30: approved revision "+claim.ready_revision,tree:proposed.sha,parents:[repo.commit]});
  if(!SHA.test(commit.sha))throw Error("invalid proposed commit");
  fresh();await assertBase();
  const ref=await post("/git/refs",{ref:"refs/heads/"+branch,sha:commit.sha});
  if(ref.ref!=="refs/heads/"+branch||ref.object?.sha!==commit.sha)throw Error("unconfirmed branch");
  fresh();await assertBase();
  const pr=await post("/pulls",{title:"Sesh #30: approved ticket edit",head:branch,base:"main",body:"Symphony run "+run+"; approved revision "+claim.ready_revision+". Controller-validated proposal; human review required."});
  if(!Number.isSafeInteger(pr.number)||pr.number<1||pr.html_url!==ROOT.replace("api.github.com/repos/","github.com/")+"/pull/"+pr.number||pr.head?.sha!==commit.sha||pr.base?.ref!=="main")throw Error("unconfirmed PR");
  return pr.html_url;
 };
}
