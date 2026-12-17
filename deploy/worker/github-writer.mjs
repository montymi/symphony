// Trusted controller only. Never expose this adapter to a worker.
import {withinReplacementLimits} from "./edits.mjs";
import {githubReader} from "./provider-adapters.mjs";
import {apiRoot,isRepo,isTicketId,slug} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
const SHA=/^[0-9a-f]{40}$/;
const RUN=/^sesh-[0-9a-f]{64}$/;
// Every branch is <prefix>/<session>/<ticket>/<description> (the prefix is operator policy). The session is the ticket's Sesh session and
// the description the slug of its title, both read from the live, hash-verified ticket (never worker
// output), so a branch always names the work it carries and whose it is.
const SLUG=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const branchFor=(ticket,session,title)=>{
 if(!isTicketId(ticket)||typeof session!=="string"||!session.trim()||typeof title!=="string"||!title.trim())throw Error("branch binding refused");
 const s=slug(session,30,"session"),d=slug(title,40,"change");
 const branch=policy().branchPrefix+"/"+s+"/"+ticket+"/"+d;
 if(!SLUG.test(s)||!SLUG.test(d)||branch.length>100)throw Error("branch binding refused");
 return branch;
};
const BRANCH=/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
const safe=p=>typeof p==="string"&&p.length<=512&&p.split("/").every(x=>x&&x!=="."&&x!==".."&&x.toLowerCase()!==".git")&&!/[%\\\x00-\x1f\x7f]/.test(p);
export function githubWriter({token,readToken,repo:repoName,files,newFiles=[],fetcher=fetch}){
 const ROOT=apiRoot(repoName); // throws unless the policy names this repository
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
 return async({repo,replacements,claim,run,title,session})=>{
  if(repo?.name!==repoName||!SHA.test(repo.commit)||!isTicketId(claim?.id)||claim.service!==policy().service.id||!Number.isSafeInteger(claim.ready_revision)||claim.ready_revision<1||!RUN.test(run)||!replacements||Array.isArray(replacements)||typeof replacements!=="object")throw Error("writer binding refused");
  const branch=branchFor(claim.id,session,title);
  const headline=String(title).split("\n")[0].trim().slice(0,200);
  const entries=Object.entries(replacements);
  if(!entries.length||entries.length>allowed.size||!withinReplacementLimits(replacements)||entries.some(([p,v])=>!allowed.has(p)||typeof v!=="string"||v.includes("\x00")))throw Error("writer scope refused");
  const fresh=()=>{if(!Number.isFinite(Date.parse(claim.expires_at))||Date.now()>=Date.parse(claim.expires_at)-30000)throw Error("claim expired");};
  // The base is the repository's default branch (main, master, ...), read once and pinned for this write.
  fresh(); // an expired claim makes no GitHub call at all
  const baseName=(await get("")).default_branch;
  if(typeof baseName!=="string"||!BRANCH.test(baseName)||baseName.includes(".."))throw Error("invalid default branch");
  const assertBase=async()=>{const ref=await get("/git/ref/heads/"+baseName);if(ref.object?.sha!==repo.commit)throw Error("base changed");};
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
  const commit=await post("/git/commits",{message:headline+"\n\nTicket #"+claim.id+" in "+session+", approved revision "+claim.ready_revision+". Symphony run "+run+".",tree:proposed.sha,parents:[repo.commit]});
  if(!SHA.test(commit.sha))throw Error("invalid proposed commit");
  fresh();await assertBase();
  const ref=await post("/git/refs",{ref:"refs/heads/"+branch,sha:commit.sha});
  if(ref.ref!=="refs/heads/"+branch||ref.object?.sha!==commit.sha)throw Error("unconfirmed branch");
  fresh();await assertBase();
  const pr=await post("/pulls",{title:headline,head:branch,base:baseName,body:"Ticket #"+claim.id+" in "+session+"; symphony run "+run+"; approved revision "+claim.ready_revision+". Controller-validated proposal; human review required."});
  if(!Number.isSafeInteger(pr.number)||pr.number<1||pr.html_url!==ROOT.replace("api.github.com/repos/","github.com/")+"/pull/"+pr.number||pr.head?.sha!==commit.sha||pr.base?.ref!==baseName)throw Error("unconfirmed PR");
  return pr.html_url;
 };
}
