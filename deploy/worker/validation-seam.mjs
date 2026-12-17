// VALIDATION seam: runs the repository's operator-defined checks in a TRUSTED sandbox (outside the worker)
// against the pinned commit plus the proposed replacements. Resolves exactly `true` only if every check
// exited 0 within its timeout with bounded output; everything else throws. Nothing here names a language,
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
async function bounded(p,ms){ // overall deadline independent of the SDK honouring the abort signal
 let timer;
 try{return await Promise.race([p,new Promise((_,rej)=>{timer=setTimeout(()=>rej(refused("timeout")),ms);})]);}
 finally{clearTimeout(timer);}
}
async function run(vm,spec,ms){
 const r=await bounded(vm.runCommand({cmd:spec.cmd,args:[...spec.args],...(spec.cwd?{cwd:spec.cwd}:{}),signal:AbortSignal.timeout(ms)}),ms);
 const out=await bounded(r.stdout(),ms),err=await bounded(r.stderr?.()??"",ms);
 if(typeof out!=="string"||typeof err!=="string"||Buffer.byteLength(out)+Buffer.byteLength(err)>MAX_OUTPUT)throw refused("output_truncated");
 if(r.exitCode!==0)throw refused("check_failed");
 return out;
}
export function createValidationSeam({env,loadSandbox:load=loadSandbox}){
 const c=parseValidation(env);
 return Object.freeze({configured:true,
  async validate({repo,replacements,claim}={}){
   if(!isRepo(repo?.name)||!SHA.test(repo.commit??"")||!isTicketId(claim?.id)||!replacements||typeof replacements!=="object"||Array.isArray(replacements))throw refused("binding");
   const entries=Object.entries(replacements);
   if(!entries.length||entries.length>MAX_FILES||!withinReplacementLimits(replacements)||
      entries.some(([p,v])=>!safeWrite(p)||typeof v!=="string"||v.includes("\x00")))throw refused("proposal");
   // The repository's profile, from the operator's policy. isRepo() already guarantees one exists.
   const profile=policy().profileFor(repo.name);
   const sandboxTimeout=Math.min(profile.checks.reduce((n,k)=>n+k.timeoutMs,0)+120000,3600000);
   const Sandbox=await load();
   if(typeof Sandbox?.create!=="function")throw refused("sandbox_unavailable");
   let vm,passed=false,failure;
   try{
    vm=await Sandbox.create({token:c.token,teamId:c.teamId,projectId:c.projectId,
     ...(profile.image?{image:profile.image}:{}),
     source:{type:"git",url:repoUrl(repo.name),revision:repo.commit,depth:1,...(c.gitToken?{username:"x-access-token",password:c.gitToken}:{})},
     persistent:false,timeout:sandboxTimeout,resources:{vcpus:2},ports:[],networkPolicy:{allow:[...profile.hosts]}});
    // The checkout must be exactly the pinned commit before anything proposed is applied.
    const head=await run(vm,{cmd:"git",args:["rev-parse","HEAD"],timeoutMs:30000},30000);
    if(head.trim()!==repo.commit)throw refused("commit_mismatch");
    await vm.writeFiles(entries.map(([path,v])=>({path,content:Buffer.from(v)})));
    for(const check of profile.checks)await run(vm,check,check.timeoutMs);
    passed=true;
   }catch(e){failure=e;}
   // The sandbox is always stopped; a failed stop is itself a refusal.
   if(vm){try{await vm.stop();}catch{passed=false;failure??=refused("cleanup_failed");}}
   if(!passed)throw failure instanceof SeamError?failure:refused("failed");
   return true;
  }});
}
