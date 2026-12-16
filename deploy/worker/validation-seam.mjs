// VALIDATION seam: runs a fixed, operator-reviewed list of checks in a TRUSTED Vercel sandbox
// (outside the worker) against the pinned commit plus the proposed replacements. Resolves exactly
// `true` only if every check exited 0 within its timeout with bounded output; everything else throws.
// Checks come only from operator env, parsed once at startup. Ticket text, worker output and
// replacements can never choose, add, alter or skip a check.
//   SYMPHONY_VALIDATION_VERCEL_TOKEN / _TEAM_ID / _PROJECT_ID   control-plane credentials (a dedicated project)
//   SYMPHONY_VALIDATION_ALLOWED_HOSTS   comma-separated exact hostnames reachable from the sandbox (1..8, no wildcard)
//   SYMPHONY_VALIDATION_CHECKS          JSON array (1..8) of {name,cwd,cmd,args,timeoutMs}; cmd in python3|npm|npx|node, no shell
//   SYMPHONY_VALIDATION_GIT_READ_TOKEN  OPTIONAL read-only single-repo token, only if montymi/sesh is not publicly cloneable
import {SeamError} from "./dispatch-seams.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";
export const VALIDATION_ENV_KEYS=Object.freeze(["SYMPHONY_VALIDATION_VERCEL_TOKEN","SYMPHONY_VALIDATION_VERCEL_TEAM_ID","SYMPHONY_VALIDATION_VERCEL_PROJECT_ID","SYMPHONY_VALIDATION_ALLOWED_HOSTS","SYMPHONY_VALIDATION_CHECKS","SYMPHONY_VALIDATION_GIT_READ_TOKEN"]);
const REQUIRED=VALIDATION_ENV_KEYS.slice(0,5);
const REPO_URL="https://github.com/montymi/sesh.git",MAX_OUTPUT=1048576,MAX_FILES=16,MAX_BYTES=65536;
const SHA=/^[0-9a-f]{40}$/,SECRET=/^[\x21-\x7e]{8,512}$/,ID=/^[A-Za-z0-9_-]{1,128}$/;
const HOST=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CMDS=new Set(["python3","npm","npx","node"]),SEG=/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const invalid=()=>new SeamError("invalid_validation_config");
const refused=c=>new SeamError("validation_"+c);
export const hasValidationEnv=env=>!!env&&typeof env==="object"&&VALIDATION_ENV_KEYS.some(k=>env[k]!==undefined);
const relPath=p=>p==="."||(typeof p==="string"&&p.length<=512&&p.split("/").every(s=>SEG.test(s)&&!s.endsWith(".")));
const safeWrite=p=>typeof p==="string"&&p.length<=512&&p.split("/").every(s=>SEG.test(s)&&!s.endsWith("."));
function parseChecks(raw){
 let list;
 try{list=JSON.parse(raw);}catch{throw invalid();}
 if(!Array.isArray(list)||list.length<1||list.length>8)throw invalid();
 const names=new Set();
 return list.map(c=>{
  if(!c||typeof c!=="object"||Array.isArray(c)||Object.keys(c).sort().join()!=="args,cmd,cwd,name,timeoutMs")throw invalid();
  const {name,cwd,cmd,args,timeoutMs}=c;
  if(typeof name!=="string"||!/^[a-z0-9-]{1,32}$/.test(name)||names.has(name)||!relPath(cwd)||!CMDS.has(cmd)||
     !Array.isArray(args)||args.length>16||!args.every(a=>typeof a==="string"&&a.length<=256&&!/[\x00-\x1f\x7f]/.test(a))||
     !Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>900000)throw invalid();
  names.add(name);
  return Object.freeze({name,cwd,cmd,args:Object.freeze([...args]),timeoutMs});
 });
}
export function parseValidation(env){
 if(!env||typeof env!=="object"||REQUIRED.some(k=>env[k]===undefined))throw invalid();
 const e=k=>env["SYMPHONY_VALIDATION_"+k];
 if(typeof e("VERCEL_TOKEN")!=="string"||!SECRET.test(e("VERCEL_TOKEN"))||!ID.test(e("VERCEL_TEAM_ID")??"")||!ID.test(e("VERCEL_PROJECT_ID")??""))throw invalid();
 const gitToken=e("GIT_READ_TOKEN");
 if(gitToken!==undefined&&(typeof gitToken!=="string"||!SECRET.test(gitToken)||gitToken===e("VERCEL_TOKEN")))throw invalid();
 const rawHosts=e("ALLOWED_HOSTS");
 if(typeof rawHosts!=="string")throw invalid();
 const hosts=rawHosts.split(",");
 if(hosts.length>8||new Set(hosts).size!==hosts.length||!hosts.every(h=>HOST.test(h)))throw invalid();
 const checks=parseChecks(e("CHECKS"));
 const total=checks.reduce((n,c)=>n+c.timeoutMs,0);
 return Object.freeze({token:e("VERCEL_TOKEN"),teamId:e("VERCEL_TEAM_ID"),projectId:e("VERCEL_PROJECT_ID"),hosts:Object.freeze(hosts),checks:Object.freeze(checks),gitToken,
  sandboxTimeout:Math.min(total+120000,3600000)});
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
   if(repo?.name!=="montymi/sesh"||!SHA.test(repo.commit??"")||claim?.id!==30||!replacements||typeof replacements!=="object"||Array.isArray(replacements))throw refused("binding");
   const entries=Object.entries(replacements);
   if(!entries.length||entries.length>MAX_FILES||Buffer.byteLength(JSON.stringify(replacements))>MAX_BYTES||
      entries.some(([p,v])=>!safeWrite(p)||typeof v!=="string"||v.includes("\x00")))throw refused("proposal");
   const Sandbox=await load();
   if(typeof Sandbox?.create!=="function")throw refused("sandbox_unavailable");
   let vm,passed=false,failure;
   try{
    vm=await Sandbox.create({token:c.token,teamId:c.teamId,projectId:c.projectId,
     source:{type:"git",url:REPO_URL,revision:repo.commit,depth:1,...(c.gitToken?{username:"x-access-token",password:c.gitToken}:{})},
     persistent:false,timeout:c.sandboxTimeout,resources:{vcpus:2},ports:[],networkPolicy:{allow:[...c.hosts]}});
    // The checkout must be exactly the pinned commit before anything proposed is applied.
    const head=await run(vm,{cmd:"git",args:["rev-parse","HEAD"],timeoutMs:30000},30000);
    if(head.trim()!==repo.commit)throw refused("commit_mismatch");
    await vm.writeFiles(entries.map(([path,v])=>({path,content:Buffer.from(v)})));
    for(const check of c.checks)await run(vm,check,check.timeoutMs);
    passed=true;
   }catch(e){failure=e;}
   // The sandbox is always stopped; a failed stop is itself a refusal.
   if(vm){try{await vm.stop();}catch{passed=false;failure??=refused("cleanup_failed");}}
   if(!passed)throw failure instanceof SeamError?failure:refused("failed");
   return true;
  }});
}
