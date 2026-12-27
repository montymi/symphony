import {advanceRef} from "./advance-ref.mjs";
// Trusted controller only. Never expose this adapter to a worker.
import {withinReplacementLimits} from "./edits.mjs";
import {githubReader} from "./provider-adapters.mjs";
import {apiRoot,isTicketId,slug} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {blobId,treeId,commitId} from "./git-objects.mjs";
import {validateReceipt,receiptBlock} from "./validation-receipt.mjs";
const SHA=/^[0-9a-f]{40}$/;
// The viewer needs to distinguish a refused Git object write from a PR
// request without exposing URLs, response bodies, headers or GitHub tokens.
function githubDetail(method,path,status){
 const target=path.startsWith("/git/blobs")?"blob":path.startsWith("/git/trees")?"tree":
  path.startsWith("/git/commits")?"commit":path.startsWith("/git/ref")?"ref":path.startsWith("/pulls")?"pr":"repo";
 const reason=({401:"auth",403:"forbidden",404:"missing",409:"conflict",422:"invalid",429:"limited"})[status]??
  (status>=500?"server":status===undefined?"network":"other");
 return (method==="GET"?"read":"write")+"_"+target+"_"+reason;
}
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
// The SQLite journal is supplied by the trusted controller, never by a worker. An exact
// commit (including author/date) is durable BEFORE the first GitHub mutation. Git objects
// and unique refs can be retried by identity; a PR POST cannot, so it has a durable CAS.
export function githubWriter({token,readToken,repo:repoName,files,newFiles=[],readMode,fetcher=fetch,now=Date.now,wait=ms=>new Promise(r=>setTimeout(r,ms))}){
 const ROOT=apiRoot(repoName);
 const stamps=new Map();
 if(typeof token!=="string"||!token||typeof readToken!=="string"||!readToken||!Array.isArray(files)||!Array.isArray(newFiles)||files.length<1||files.length+newFiles.length>16||new Set([...files,...newFiles]).size!==files.length+newFiles.length||![...files,...newFiles].every(safe))throw Error("invalid writer scope");
 const scope={files:[...files].sort(),newFiles:[...newFiles].sort(),...(readMode===undefined?{}:{readMode})};
 const scopeHash=fileScopeHash(scope),allowed=new Set([...files,...newFiles]),additions=new Set(newFiles);
 const fail=(code,status)=>Object.assign(Error(code),{code,...(status===undefined?{}:{status})});
// Reading pull requests uses the write credential: the read credential stays contents-only, which is all a source read needs.
 const request=async(method,path,body)=>{
  let res;
  try{res=await fetcher(ROOT+path,{method,redirect:"error",signal:AbortSignal.timeout(15000),headers:{Authorization:"Bearer "+(method==="GET"&&!path.startsWith("/pulls")?readToken:token),Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28","Content-Type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)})});}
  catch{throw Object.assign(fail("delivery_github_unavailable"),{detail:githubDetail(method,path)});}
  if(!res.ok||!res.body)throw Object.assign(fail("delivery_github_refused",res.status),{detail:githubDetail(method,path,res.status)});
  const reader=res.body.getReader();let size=0;const chunks=[];
  try{for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>262144)throw fail("delivery_response_large");chunks.push(Buffer.from(value));}}
  finally{await reader.cancel().catch(()=>{});}
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
 };
 const get=path=>request("GET",path),post=(path,body)=>request("POST",path,body);
 const maybe=async path=>{try{return await get(path);}catch(e){if(e.status===404)return undefined;throw e;}};
 const fresh=p=>{if(!Number.isSafeInteger(p.expiresAt)||now()>=p.expiresAt-30000)throw fail("delivery_claim_expired");};
 // The files this run may write have not changed between two commits of the base branch, `from` being an ancestor of `to`, judged
 // from a complete GitHub comparison. Anything it cannot establish (not an ancestor, a long or truncated comparison) is refused.
 const scopeUntouched=async(from,to)=>{
  const cmp=await get("/compare/"+from+"..."+to+"?per_page=100");
  const files=cmp?.files;
  if(cmp?.status!=="ahead"||cmp.behind_by!==0||!Number.isSafeInteger(cmp.total_commits)||cmp.total_commits>250||!Array.isArray(files)||files.length>=100)
   throw fail("delivery_base_changed");
  const owned=new Set([...scope.files,...scope.newFiles]);
  if(files.some(f=>owned.has(f?.filename)||(f?.previous_filename&&owned.has(f.previous_filename))))throw fail("delivery_base_changed");
 };
 // A new PR must find the base branch exactly where its tree was built. A refinement edits a draft that is not merged, so the
 // branch moving on is not what it must refuse: losing the base the draft was built on, or a change under a file it may write, is.
 const assertBase=async p=>{
  const head=(await get("/git/ref/heads/"+p.baseName)).object?.sha;
  if(head===p.base)return;
  if(!p.target||typeof head!=="string"||!SHA.test(head))throw fail("delivery_base_changed");
  await scopeUntouched(p.base,head);
 };
 // A refinement's parent was built on `target.base`, which is the signed base unless the base branch moved before this run was
 // approved. Then the new commit has two parents: the draft's head and the new base, so the draft is brought up to date in one
 // commit and the PR diff stays its own changes. An older plan recorded no parent base: the same one.
 const parentBase=p=>p.target?.base??p.base;
 const parentsOf=p=>p.target?(parentBase(p)===p.base?[p.target.head]:[p.target.head,p.base]):[p.base];
 // The blob a path has in a tree, or undefined. Directories are read one level at a time and checked against their own id.
 const blobIn=async(treeSha,path,dirs)=>{
  let sha=treeSha;const parts=path.split("/");
  for(const [i,part] of parts.entries()){
   let t=dirs.get(sha);
   if(!t){
    t=await get("/git/trees/"+sha);
    if(t.sha!==sha||t.truncated||!Array.isArray(t.tree)||treeId(t.tree)!==sha)throw Error("invalid tree");
    dirs.set(sha,t);
   }
   const e=t.tree.find(x=>x.path===part);
   if(!e)return undefined;
   if(i===parts.length-1)return e.type==="blob"?e.sha:undefined;
   if(e.type!=="tree")return undefined;
   sha=e.sha;
  }
 };
 const marker=p=>`<!-- symphony run=${p.run} base=${p.base} head=${p.head} -->`;
 // Row ids, paths and counts only; the approved wording stays in Sesh.
 const cell=s=>"`"+s.replace(/[`|]/g,"?")+"`";
 const acceptanceBlock=a=>"\n\n### Acceptance criteria\n\n| Row | Source | Test | Shown by the checks |\n| --- | --- | --- | --- |\n"+
  a.cases.map(c=>`| ${c.id} | ${cell(c.source)} | ${cell(c.test)} | ${c.edit?"passed on the old code as the old behavior, then ":""}failed on the old code, passes on the new |`).join("\n")+
  "\n\nEach test carries its row's Given, When and Then as comments. Check that the code under each step does what it says."+
  (a.corrections?` **The tests were corrected ${a.corrections===1?"once":a.corrections+" times"} after they first failed.** Check that they were not weakened.`:"");
 const bodyFor=p=>(p.target?p.target.priorBody+"\n\n## Refinement from "+p.target.head+"\n\nTechnical contract \`"+p.target.contract+"\`\n\n":"")+`Ticket #${p.ticketId} in ${p.session}; symphony run ${p.run}; approved revision ${p.revision}. Controller-validated proposal; human review required.`+
  (p.validation&&p.acceptance?acceptanceBlock(p.acceptance):"")+(p.validation?receiptBlock(p.validation):"")+"\n\n"+marker(p);
 const checkPlan=p=>{
  if(!p||p.version!==1||p.repo!==repoName||!RUN.test(p.run)||!isTicketId(p.ticketId)||!Number.isSafeInteger(p.revision)||p.revision<1||
    !Number.isSafeInteger(p.claimId)||p.claimId<1||!/^sha256:[0-9a-f]{64}$/.test(p.textHash??"")||!Number.isSafeInteger(p.expiresAt)||
    !BRANCH.test(p.baseName??"")||p.baseName.includes("..")||p.branch!==(p.target?p.target.branch:branchFor(p.ticketId,p.session,p.title))||
    fileScopeHash(p.scope)!==scopeHash||!SHA.test(p.base??"")||!SHA.test(p.baseTree??"")||!SHA.test(p.tree??"")||p.commit?.tree!==p.tree||
    JSON.stringify(p.commit.parents)!==JSON.stringify(parentsOf(p))||commitId(p.commit)!==p.head||
    (p.acceptance!==undefined&&(!Array.isArray(p.acceptance.cases)||!p.acceptance.cases.length||p.acceptance.cases.length>24||
      p.acceptance.cases.some(c=>!/^B[1-9]\d{0,3}$/.test(c?.id)||!allowed.has(c.source)||!allowed.has(c.test)||typeof c.edit!=="boolean")||
      !Number.isSafeInteger(p.acceptance.corrections)||p.acceptance.corrections<0))||
    p.body!==bodyFor(p))throw fail("delivery_plan_invalid");
  if(p.target){
   const t=p.target;
   if(!RUN.test(t.run)||t.run===p.run||!Number.isSafeInteger(t.number)||t.number<1||!SHA.test(t.head)||
    !/^[a-f0-9]{64}$/.test(t.contract)||commitId(t.commit)!==t.head||t.commit.tree!==t.tree||(t.base!==undefined&&!SHA.test(t.base))||
    t.session!==p.session||p.branch!==branchFor(t.ticket,t.session,t.title)||t.baseName!==p.baseName||
    p.branch===p.baseName||typeof t.priorBody!=="string"||Buffer.byteLength(p.body)>60000)
    throw fail("delivery_plan_invalid");
  }
  if(p.validation)validateReceipt(p.validation,p);
  if(p.payload){
   if(!Array.isArray(p.payload.blobs)||!Array.isArray(p.payload.trees)||p.payload.blobs.some(b=>typeof b.content!=="string"||blobId(b.content)!==b.sha)||
     p.payload.trees.some(t=>treeId(t.tree)!==t.sha)||p.payload.trees.at(-1)?.sha!==p.tree)throw fail("delivery_plan_invalid");
  }
 };
 const checkedEntries=replacements=>{
  const entries=Object.entries(replacements);
  if(!entries.length||entries.length>allowed.size||!withinReplacementLimits(replacements)||entries.some(([p,v])=>!allowed.has(p)||typeof v!=="string"||v.includes("\0")||!v.isWellFormed()))throw Error("writer scope refused");
  return entries;
 };
 const buildTree=async(repo,entries,plan)=>{
  const base=await get("/git/commits/"+repo.commit);
  if(base.sha!==repo.commit||!SHA.test(base.tree?.sha))throw Error("invalid base");
  plan.baseTree=base.tree.sha;
  const dirs=new Map();
  const directory=async(path,sha)=>{
   if(dirs.has(path))return dirs.get(path);
   const t=await get("/git/trees/"+sha);
   if(t.sha!==sha||t.truncated||!Array.isArray(t.tree)||treeId(t.tree)!==sha)throw Error("invalid tree");
   const node={path,entries:t.tree.map(({path,mode,type,sha})=>({path,mode,type,sha}))};dirs.set(path,node);return node;
  };
  const read=githubReader({token:readToken,repo:repoName,commit:repo.commit,fetcher}),blobs=[];
  await directory("",base.tree.sha);
  for(const [path,content] of entries){
   const parts=path.split("/"),name=parts.pop();let parent=dirs.get(""),dir="";
   for(const part of parts){
    const e=parent.entries.find(e=>e.path===part);
    if(e?.type!=="tree"||e.mode!=="040000")throw Error("parent is not a directory");
    dir=dir?dir+"/"+part:part;parent=await directory(dir,e.sha);
   }
   const old=parent.entries.find(e=>e.path===name);
   if(additions.has(path)){if(old)throw Error("new file already exists");}
   else{
    if(old?.type!=="blob"||!["100644","100755"].includes(old.mode))throw Error("not a regular file");
    if(await read({kind:"repo.read",repo:repoName,commit:repo.commit,path})===content)throw Error("no-op replacement");
   }
   const sha=blobId(content);blobs.push({sha,content});
   parent.entries=parent.entries.filter(e=>e.path!==name).concat({path:name,mode:old?.mode??"100644",type:"blob",sha});
  }
  const trees=[];
  for(const d of [...dirs.values()].sort((a,b)=>b.path.split("/").length-a.path.split("/").length||(a.path?0:1)-(b.path?0:1))){
   const sha=treeId(d.entries);trees.push({sha,tree:d.entries});
   if(d.path){const parts=d.path.split("/"),name=parts.pop(),parent=dirs.get(parts.join("/"));parent.entries.find(e=>e.path===name).sha=sha;}
  }
  plan.tree=trees.at(-1).sha;
  return {blobs,trees};
 };
 const prepare=async({repo,replacements,claim,run,title,session,target,acceptance})=>{
  if(repo?.name!==repoName||!SHA.test(repo.commit)||!isTicketId(claim?.id)||claim.service!==policy().service.id||!Number.isSafeInteger(claim.ready_revision)||claim.ready_revision<1||
    !Number.isSafeInteger(claim.claim_id)||claim.claim_id<1||!/^sha256:[0-9a-f]{64}$/.test(claim.text_hash??"")||!RUN.test(run)||!replacements||Array.isArray(replacements)||typeof replacements!=="object")throw Error("writer binding refused");
  const entries=checkedEntries(replacements);
  const branch=target?.branch??branchFor(claim.id,session,title),headline=title.split("\n")[0].trim().slice(0,200);
  const plan={version:1,run,repo:repoName,ticketId:claim.id,revision:claim.ready_revision,claimId:claim.claim_id,textHash:claim.text_hash,
   expiresAt:Date.parse(claim.expires_at),branch,base:repo.commit,title,session,scope,...(target?{target}:{}),...(acceptance?{acceptance}:{})};
  fresh(plan);
  plan.baseName=(await get("")).default_branch;
  if(typeof plan.baseName!=="string"||!BRANCH.test(plan.baseName)||plan.baseName.includes(".."))throw Error("invalid default branch");
  await assertBase(plan);
  plan.payload=await buildTree(repo,entries,plan);
  // One stamp per run, so preparing the same edits again (the in-run checks, then delivery) gives the same commit and the
  // same validation receipt still describes it.
  if(!stamps.has(run)){if(stamps.size>=64)stamps.clear();stamps.set(run,new Date(Math.floor(now()/1000)*1000).toISOString().replace(".000Z","Z"));}
  const person={name:policy().service.id,email:policy().service.id+"@users.noreply.github.com",date:stamps.get(run)};
  plan.commit={message:headline+"\n\nTicket #"+claim.id+" in "+session+", approved revision "+claim.ready_revision+". Symphony run "+run+".\n",tree:plan.tree,parents:parentsOf(plan),author:person,committer:person};
  plan.head=commitId(plan.commit);
  plan.body=bodyFor(plan);
  checkPlan(plan);return plan;
 };
 const verifyPR=(p,pr)=>{
  if(pr?.state!=="open"||!Number.isSafeInteger(pr.number)||pr.number<1||pr.html_url!==ROOT.replace("api.github.com/repos/","github.com/")+"/pull/"+pr.number||
   pr.body!==p.body||pr.head?.repo?.full_name!==repoName||pr.base?.repo?.full_name!==repoName||pr.head.ref!==p.branch||pr.head.sha!==p.head||pr.base.ref!==p.baseName||(pr.base.sha!==p.base&&!(p.target&&pr.base.sha===parentBase(p))))throw fail("delivery_pr_mismatch");
  return pr;
 };
 const findPR=async p=>{
  const query=new URLSearchParams({state:"all",head:repoName.split("/")[0]+":"+p.branch,base:p.baseName,per_page:"100"});
  const list=await get("/pulls?"+query);
  if(!Array.isArray(list)||list.length>1)throw fail("delivery_pr_ambiguous");
  if(!list.length)return undefined;
  if(!Number.isSafeInteger(list[0].number)||list[0].number<1)throw fail("delivery_pr_mismatch");
  return verifyPR(p,await get("/pulls/"+list[0].number));
 };
 const draft=async(p,head,bodies)=>{
  const t=p.target;
  if((await get("")).default_branch!==p.baseName)throw fail("delivery_base_changed");
  await assertBase(p);
  const pr=await get("/pulls/"+t.number);
  if(pr.number!==t.number||pr.draft!==true||!bodies.includes(pr.body))throw fail("delivery_pr_mismatch");
  verifyPR({...p,head,body:pr.body},pr);
  const ref=await get("/git/ref/heads/"+p.branch);
  if(ref.ref!=="refs/heads/"+p.branch||ref.object?.sha!==head)throw fail("delivery_branch_mismatch");
  return pr;
 };
 const upload=async p=>{
  for(const b of p.payload.blobs){fresh(p);if((await post("/git/blobs",{content:b.content,encoding:"utf-8"})).sha!==b.sha)throw fail("delivery_object_mismatch");}
  for(const t of p.payload.trees){fresh(p);if((await post("/git/trees",{tree:t.tree})).sha!==t.sha)throw fail("delivery_object_mismatch");}
  fresh(p);
  if((await post("/git/commits",p.commit)).sha!==p.head)throw fail("delivery_object_mismatch");
 };
 // GitHub moves a pull request's head a moment after its branch. Wait while it still shows the draft's old head; any other
 // value, and a head that never moves, go on to the exact checks, which refuse it.
 const settled=async t=>{
  for(const ms of [500,1000,2000,4000,8000]){
   if((await get("/pulls/"+t.number)).head?.sha!==t.head)return;
   await wait(ms);
  }
 };
 const refine=async(p,journal,allowCreate)=>{
  const t=p.target;
  const current=await get("/git/ref/heads/"+p.branch);
  if(current.object?.sha!==p.head){
   if(!allowCreate||!p.payload||p.prAttempted)throw fail("delivery_branch_mismatch");
   await draft(p,t.head,[t.priorBody]);
   await upload(p);
   await draft(p,t.head,[t.priorBody]);
   fresh(p);
   if(await journal.attempt()!==true)throw fail("delivery_pr_unknown");
   fresh(p);
   try{await advanceRef(p,token,fetcher);}catch{/* reconcile by exact identity below */}
  }
  const c=await get("/git/commits/"+p.head);
  if(c.sha!==p.head||c.tree?.sha!==p.tree||JSON.stringify(c.parents?.map(x=>x.sha))!==JSON.stringify(parentsOf(p)))throw fail("delivery_commit_mismatch");
  await settled(t);
  const pr=await draft(p,p.head,[t.priorBody,p.body]);
  if(pr.body!==p.body){
   if(!allowCreate)throw fail("delivery_pr_mismatch");
   fresh(p);
   await request("PATCH","/pulls/"+t.number,{body:p.body});
  }
  return (await draft(p,p.head,[p.body])).html_url;
 };
 const deliver=async(p,journal,{allowCreate=false}={})=>{
  checkPlan(p);validateReceipt(p.validation,p);if(typeof journal?.attempt!=="function")throw fail("delivery_journal_required");
  await assertBase(p);
  if(p.target)return refine(p,journal,allowCreate);
  const path="/git/ref/heads/"+p.branch;
  let ref=await maybe(path);
  if(!ref){
   if(!allowCreate||!p.payload||p.prAttempted)throw fail("delivery_branch_missing");
   fresh(p);
   await upload(p);
   fresh(p);await assertBase(p);
   try{await post("/git/refs",{ref:"refs/heads/"+p.branch,sha:p.head});}
   catch(e){ref=await maybe(path);if(!ref)throw e;}
   ref=await get(path);
  }
  if(ref.ref!=="refs/heads/"+p.branch||ref.object?.sha!==p.head)throw fail("delivery_branch_mismatch");
  const commit=await get("/git/commits/"+p.head);
  if(commit.sha!==p.head||commit.tree?.sha!==p.tree||commit.parents?.length!==1||commit.parents[0].sha!==p.base)throw fail("delivery_commit_mismatch");
  let pr=await findPR(p);
  if(!pr){
   if(!allowCreate)throw fail("delivery_pr_missing");
   fresh(p);await assertBase(p);
   // An empty read is not proof that an earlier POST cannot still commit. Keep the
   // unknown attempt for owner review; never issue a second PR creation request.
   if(p.prAttempted||await journal.attempt()!==true)throw fail("delivery_pr_unknown");
   try{pr=await post("/pulls",{title:p.title.split("\n")[0].trim().slice(0,200),head:p.branch,base:p.baseName,body:p.body,draft:true});}
   catch(e){pr=await findPR(p);if(!pr)throw e;}
   pr=verifyPR(p,await get("/pulls/"+pr.number));
  }
  verifyPR(p,pr);
  const final=await get(path);
  if(final.ref!=="refs/heads/"+p.branch||final.object?.sha!==p.head)throw fail("delivery_branch_mismatch");
  await assertBase(p);return pr.html_url;
 };
 const write=async args=>{
  if(typeof args?.journal?.save!=="function"||typeof args.journal.attempt!=="function")throw fail("delivery_journal_required");
  const plan=args.prepared??await prepare(args);
  if(args.repo?.name!==plan.repo||args.repo.commit!==plan.base||args.run!==plan.run||args.claim?.id!==plan.ticketId||args.claim.ready_revision!==plan.revision||args.claim.text_hash!==plan.textHash||args.claim.claim_id!==plan.claimId)throw fail("delivery_plan_invalid");
  validateReceipt(args.validation,plan);
  const candidate={...plan,validation:args.validation};candidate.body=bodyFor(candidate);
  const p=await args.journal.save(candidate);
  return deliver(p,args.journal,{allowCreate:true});
 };
 write.verifyParent=async(target,repo,replacements)=>{
  if(repo.name!==repoName||commitId(target.commit)!==target.head)throw fail("delivery_plan_invalid");
  const p={target,base:repo.commit,branch:target.branch,baseName:target.baseName};
  await draft(p,target.head,[target.priorBody]);
  if(target.base!==undefined&&target.base!==repo.commit){
   // The draft was built on an older base. It must be an ancestor of this one with the signed files untouched since; then the
   // proposal replayed here must give the draft's own file contents for each file it touches (the rest of the tree differs by design).
   if(!SHA.test(target.base)||!SHA.test(target.tree))throw fail("delivery_plan_invalid");
   await scopeUntouched(target.base,repo.commit);
   if(replacements){
    const dirs=new Map();
    for(const [path,content] of checkedEntries(replacements)){
     if(await blobIn(target.tree,path,dirs)!==blobId(content))throw fail("delivery_parent_mismatch");
    }
   }
   return;
  }
  if(replacements){
   await buildTree(repo,checkedEntries(replacements),p);
   if(p.tree!==target.tree)throw fail("delivery_parent_mismatch");
  }
 };
 write.prepare=prepare;write.recover=deliver;return write;
}
