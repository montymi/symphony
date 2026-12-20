// VALIDATION seam: runs the repository's operator-defined checks in a TRUSTED sandbox (outside the worker)
// on the exact base and planned candidate commit. Returns bounded content-free evidence after stopping
// the sandbox; successful delivery requires every configured check on both commits. Nothing here names a language,
// a tool or a repository: the checks, their hosts and the sandbox image come from the repository's profile
// in the operator's policy (policy.mjs). A repository with no profile is refused. Ticket text, worker
// output and replacements can never choose, add, alter or skip a check.
//   SYMPHONY_VALIDATION_VERCEL_TOKEN / _TEAM_ID / _PROJECT_ID   control-plane credentials (a dedicated project)
//   SYMPHONY_VALIDATION_GIT_READ_TOKEN  OPTIONAL read-only token for the checkout, only if the repository is not publicly cloneable
// SYMPHONY_VALIDATION_CHECKS and _ALLOWED_HOSTS are retired: they now live in the policy, and their presence
// refuses startup so a stale copy can never silently disagree with it.
import {withinReplacementLimits} from "./edits.mjs";
import {SeamError} from "./dispatch-seams.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";
import {isRepo,isTicketId,repoUrl} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
import {maxSandboxMs} from "./lifecycle.mjs";
import {commitId} from "./git-objects.mjs";
import {checkConfigHash,validateReceipt} from "./validation-receipt.mjs";
export const VALIDATION_ENV_KEYS=Object.freeze(["SYMPHONY_VALIDATION_VERCEL_TOKEN","SYMPHONY_VALIDATION_VERCEL_TEAM_ID","SYMPHONY_VALIDATION_VERCEL_PROJECT_ID","SYMPHONY_VALIDATION_GIT_READ_TOKEN"]);
const RETIRED=Object.freeze(["SYMPHONY_VALIDATION_ALLOWED_HOSTS","SYMPHONY_VALIDATION_CHECKS"]);
const REQUIRED=VALIDATION_ENV_KEYS.slice(0,3);
const MAX_OUTPUT=1048576,MAX_FILES=16;
const SHA=/^[0-9a-f]{40}$/,SECRET=/^[\x21-\x7e]{8,512}$/,ID=/^[A-Za-z0-9_-]{1,128}$/;
const SEG=/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const invalid=()=>new SeamError("invalid_validation_config");
const refused=c=>new SeamError("validation_"+c);
export const hasValidationEnv=env=>!!env&&typeof env==="object"&&[...VALIDATION_ENV_KEYS,...RETIRED].some(k=>env[k]!==undefined);
const safeWrite=p=>typeof p==="string"&&p.length<=512&&p.split("/").every(s=>SEG.test(s)&&!s.endsWith("."));
export function parseValidation(env){
 if(!env||typeof env!=="object"||REQUIRED.some(k=>env[k]===undefined)||RETIRED.some(k=>env[k]!==undefined))throw invalid();
 const e=k=>env["SYMPHONY_VALIDATION_"+k];
 if(typeof e("VERCEL_TOKEN")!=="string"||!SECRET.test(e("VERCEL_TOKEN"))||!ID.test(e("VERCEL_TEAM_ID")??"")||!ID.test(e("VERCEL_PROJECT_ID")??""))throw invalid();
 const gitToken=e("GIT_READ_TOKEN");
 if(gitToken!==undefined&&(typeof gitToken!=="string"||!SECRET.test(gitToken)||gitToken===e("VERCEL_TOKEN")))throw invalid();
 return Object.freeze({token:e("VERCEL_TOKEN"),teamId:e("VERCEL_TEAM_ID"),projectId:e("VERCEL_PROJECT_ID"),gitToken});
}
// Why Sandbox.create threw, as a fixed word from the HTTP status the SDK reports. Never the message, which can carry URLs or credentials.
export function createReason(e){
 const n=Number(e?.response?.status??e?.status??e?.statusCode);
 if(n===401||n===403)return"create_auth";
 if(n===429)return"create_limit";
 if(n>=400&&n<500)return"create_rejected";
 if(n>=500&&n<600)return"create_upstream";
 return"create";
}
const MAX_TAIL=12288;
// What a failing check printed, made safe to hand to an agent and a person: no escape sequences or control characters, no
// credential-shaped text, and only the end of it (where test runners print what failed). It is data, never an instruction.
export function scrubOutput(text){
 let s=String(text).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g,"").replace(/\r\n?/g,"\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,"");
 s=s.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,"$1***@")
  .replace(/\b(authorization\s*[:=]\s*)(bearer\s+)?\S+/gi,"$1***")
  .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,"***")
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,"***")
  .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*)\s*[=:]\s*\S+/gi,"$1=***");
 const b=Buffer.from(s);
 if(b.length>MAX_TAIL)s="[earlier output omitted]\n"+b.subarray(b.length-MAX_TAIL).toString("utf8").replace(/^\uFFFD+/,"");
 return s;
}
async function bounded(p,ms){ // overall deadline independent of the SDK honouring the abort signal
 let timer;
 try{return await Promise.race([p,new Promise((_,rej)=>{timer=setTimeout(()=>rej(refused("timeout")),ms);})]);}
 finally{clearTimeout(timer);}
}
async function run(vm,spec,ms){
 const r=await bounded(vm.runCommand({cmd:spec.cmd,args:[...spec.args],...(spec.cwd?{cwd:spec.cwd}:{}),signal:AbortSignal.timeout(ms)}),ms);
 const out=await bounded(r.stdout(),ms),err=await bounded(r.stderr?.()??"",ms);
 if(typeof out!=="string"||typeof err!=="string"||Buffer.byteLength(out)+Buffer.byteLength(err)>MAX_OUTPUT)throw refused("output_truncated");
 if(r.exitCode!==0)throw Object.assign(refused("check_failed"),{output:scrubOutput(out+(out&&err?"\n":"")+err)});
 return out;
}
export function createValidationSeam({env,loadSandbox:load=loadSandbox,now=Date.now}){
 const c=parseValidation(env);
 return Object.freeze({configured:true,
  async validate({repo,replacements,claim,plan,onFailure}={}){
   if(!isRepo(repo?.name)||!SHA.test(repo.commit??"")||!isTicketId(claim?.id)||!replacements||typeof replacements!=="object"||Array.isArray(replacements))throw refused("binding");
   const entries=Object.entries(replacements);
   if(!entries.length||entries.length>MAX_FILES||!withinReplacementLimits(replacements)||
      entries.some(([p,v])=>!safeWrite(p)||typeof v!=="string"||v.includes("\x00")))throw refused("proposal");
   // The repository's profile, from the operator's policy. isRepo() already guarantees one exists.
   const profile=policy().profileFor(repo.name);
   if(!plan||plan.repo!==repo.name||plan.base!==repo.commit||plan.ticketId!==claim.id||!SHA.test(plan.baseTree??"")||!SHA.test(plan.tree??"")||commitId(plan.commit)!==plan.head||plan.commit.tree!==plan.tree||plan.commit.parents[0]!==repo.commit)throw refused("plan_mismatch");
   const receipt={version:1,run:plan.run,repo:plan.repo,ticketId:plan.ticketId,revision:plan.revision,base:plan.base,baseTree:plan.baseTree,tree:plan.tree,head:plan.head,
    configHash:checkConfigHash(repo.name),startedAt:now(),finishedAt:now(),cleanup:"unconfirmed",
    checks:["base","candidate"].flatMap(on=>profile.checks.map(c=>({name:c.name,on,outcome:"not_run",durationMs:0,commit:null,tree:null})))};
   // Bounded by the same plan ceiling as the worker sandbox (SYMPHONY_RUNTIME_MAX_SANDBOX_MS): Vercel refuses a longer one on Hobby.
   const sandboxTimeout=Math.min(2*profile.checks.reduce((n,k)=>n+k.timeoutMs,0)+120000,maxSandboxMs(env));
   const Sandbox=await load();
   if(typeof Sandbox?.create!=="function")throw refused("sandbox_unavailable");
   let vm,passed=false,failure,stage="create";
   try{
    vm=await Sandbox.create({token:c.token,teamId:c.teamId,projectId:c.projectId,
     ...(profile.image?{image:profile.image}:{}),
     source:{type:"git",url:repoUrl(repo.name),revision:repo.commit,depth:1,...(c.gitToken?{username:"x-access-token",password:c.gitToken}:{})},
     persistent:false,timeout:sandboxTimeout,resources:{vcpus:2},ports:[],networkPolicy:{allow:[...profile.hosts]}});
    // Where the clone is. The universal image clones into /vercel/<repo> while commands start in /vercel, so a command with no
    // directory finds no repository; an older image clones into its default directory. Commands and writes use the clone's own path.
    let root;
    for(const d of [`/vercel/${repo.name.split("/")[1]}`,"/vercel/sandbox"]){
     try{await run(vm,{cmd:"git",args:["rev-parse","--show-toplevel"],cwd:d},30000);root=d;break;}catch{}
    }
    const at=cwd=>root?(cwd&&cwd!=="."?`${root}/${cwd}`:root):cwd;
    const inRoot=(spec,ms)=>run(vm,root?{...spec,cwd:at(spec.cwd)}:spec,ms);
    stage="verify_base";
    const git=async args=>inRoot({cmd:"git",args},30000);
    // `named` makes the first check say which of the three git commands refused (verify_head, verify_tree, verify_diff).
    const exact=async(head,tree,named)=>{
     if(named)stage="verify_head";
     const h=(await git(["rev-parse","HEAD"])).trim();
     if(named)stage="verify_tree";
     const t=(await git(["rev-parse","HEAD^{tree}"])).trim();
     if(h!==head||t!==tree)throw refused("commit_mismatch");
     if(named)stage="verify_diff";
     await git(["diff","--exit-code","HEAD","--"]);
     if(named)stage="verify_base";
    };
    const checks=async(on,head,tree)=>{
     for(const [i,check] of profile.checks.entries()){
      await exact(head,tree);
      const r=receipt.checks[(on==="base"?0:profile.checks.length)+i],start=now();
      Object.assign(r,{commit:head,tree});
      try{await inRoot(check,check.timeoutMs);await exact(head,tree);r.outcome="passed";}
      catch(e){
       r.outcome=e?.code==="validation_timeout"?"timeout":e?.code==="validation_output_truncated"?"output_limit":e?.code==="validation_check_failed"?"failed":"error";
       // Only the first failure is reported (the checks stop there), outside the receipt, and a broken callback never changes the result.
       if(typeof onFailure==="function")try{onFailure({on,name:check.name,outcome:r.outcome,output:typeof e?.output==="string"?e.output:""});}catch{}
       throw e;
      }
      finally{r.durationMs=Math.max(0,Math.min(check.timeoutMs+30000,now()-start));}
     }
    };
    await exact(repo.commit,plan.baseTree,true);
    stage="base_checks";
    await checks("base",repo.commit,plan.baseTree);
    stage="clean";
    // Candidate checks start without generated base artifacts (including ignored bytecode
    // and dependencies). Otherwise a cache can accidentally test base code under a new HEAD.
    await git(["clean","-ffdqx"]);
    stage="write_files";
    await vm.writeFiles(entries.map(([path,v])=>({path:root?`${root}/${path}`:path,content:Buffer.from(v)})));
    stage="git_add";
    await git(["add","--",...entries.map(([path])=>path)]);
    stage="tree";
    if((await git(["write-tree"])).trim()!==plan.tree)throw refused("tree_mismatch");
    stage="commit";
    const message="/tmp/symphony-validation-commit-message";
    await vm.writeFiles([{path:message,content:Buffer.from(plan.commit.message)}]);
    const a=plan.commit.author,committer=plan.commit.committer;
    const head=await inRoot({cmd:"env",args:[`GIT_AUTHOR_NAME=${a.name}`,`GIT_AUTHOR_EMAIL=${a.email}`,`GIT_AUTHOR_DATE=${a.date}`,
     `GIT_COMMITTER_NAME=${committer.name}`,`GIT_COMMITTER_EMAIL=${committer.email}`,`GIT_COMMITTER_DATE=${committer.date}`,
     "git","-c","commit.gpgsign=false","commit-tree",plan.tree,"-p",plan.base,"-F",message]},30000);
    if(head.trim()!==plan.head)throw refused("commit_mismatch");
    stage="checkout";
    await git(["checkout","--detach",plan.head]);
    stage="candidate_checks";
    await checks("candidate",plan.head,plan.tree);
    passed=true;
   }catch(e){failure=e;if(stage==="create"&&!(e instanceof SeamError))stage=createReason(e);}
   // Where it stopped, as a fixed word the controller's detail filter lets through (no output or text enters it).
   if(failure&&typeof failure==='object'&&failure.detail===undefined)failure.detail=stage;
   // The sandbox is always stopped; a failed stop is itself a refusal.
   if(vm){try{await vm.stop();receipt.cleanup="stopped";}catch{passed=false;failure??=refused("cleanup_failed");}}
   receipt.finishedAt=now();validateReceipt(receipt,plan,{requirePassed:false});
   // No output, exception text or credentials enter the evidence. A failed check returns
   // a bounded failed/not_run receipt; setup/integrity failures throw and cannot certify a SHA.
   if(!passed&&receipt.checks.every(c=>["passed","not_run"].includes(c.outcome))){const e=failure instanceof SeamError?failure:refused("failed");if(e.detail===undefined)e.detail=stage;throw e;}
   return receipt;
  }});
}
