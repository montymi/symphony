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
import {setTimeout as sleep} from "node:timers/promises";
import {checkFeedback} from "./check-feedback.mjs";
import {assertionIds} from "./red-assertions.mjs";
import {withinReplacementLimits} from "./edits.mjs";
import {SeamError} from "./dispatch-seams.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";
import {isRepo,isTicketId,repoUrl} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";
import {maxSandboxMs} from "./lifecycle.mjs";
import {commitBytes,commitId} from "./git-objects.mjs";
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
// The HTTP status itself, when the SDK reports one: a number only, so nothing of the provider's message is kept.
export function createStatus(e){
 const n=Number(e?.response?.status??e?.status??e?.statusCode);
 return Number.isInteger(n)&&n>=400&&n<=599?n:undefined;
}
const MAX_TAIL=12288;
// What a failing check printed, made safe to hand to an agent and a person: no escape sequences or control characters, no
// credential-shaped text, and only the end of it (where test runners print what failed). It is data, never an instruction.
function sanitized(text){
 let s=String(text).replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g,"").replace(/\r\n?/g,"\n").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g,"");
 s=s.replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,"$1***@")
  .replace(/\b(authorization\s*[:=]\s*)(bearer\s+)?\S+/gi,"$1***")
  .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,"***")
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,"***")
  .replace(/\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]*)\s*[=:]\s*\S+/gi,"$1=***");
 return s;
}
export function scrubOutput(text,max=MAX_TAIL){
 let s=sanitized(text);
 const b=Buffer.from(s);
 if(b.length>max)s="[earlier output omitted]\n"+b.subarray(b.length-max).toString("utf8").replace(/^\uFFFD+/,"");
 return s;
}
const FLOOD_SCAN=4194304,FLOOD_TAIL=8192,FLOOD_LINE=160,FLOOD_TOP=8;
// What a failing check that printed more than MAX_OUTPUT was flooded with: how much it printed, the lines it repeated most
// and the end of it. A flood is nearly always one warning printed hundreds of times, which the tail alone does not show.
export function floodReport(out,err,exitCode){
 const bytes=Buffer.byteLength(out)+Buffer.byteLength(err);
 const text=sanitized((out+(out&&err?"\n":"")+err).slice(-FLOOD_SCAN));
 const counts=new Map();
 for(const raw of text.split("\n")){
  const line=raw.trim().slice(0,FLOOD_LINE);
  // Stack frames repeat more than the message above them and say less.
  if(line.length>=12&&!/^at\s/.test(line))counts.set(line,(counts.get(line)??0)+1);
 }
 const top=[...counts].filter(([,n])=>n>=3).sort((a,b)=>b[1]-a[1]).slice(0,FLOOD_TOP);
 return `The check exited with code ${Number.isInteger(exitCode)?exitCode:"unknown"} and printed ${bytes} bytes; only ${MAX_OUTPUT} are kept, so failures may be missing below.\n`+
  (top.length?"Most repeated lines:\n"+top.map(([line,n])=>`  ${n}x ${line}`).join("\n")+"\n":"")+
  "End of the output:\n"+scrubOutput(text,FLOOD_TAIL);
}
async function bounded(p,ms){ // overall deadline independent of the SDK honouring the abort signal
 let timer;
 try{return await Promise.race([p,new Promise((_,rej)=>{timer=setTimeout(()=>rej(refused("timeout")),ms);})]);}
 finally{clearTimeout(timer);}
}
// The SDK may resume on command execution and updates its cached session on
// stop. Bind confirmation to the ID captured at creation. Always attempt stop.
function sessionIdOf(vm){
 try{return vm.currentSession().sessionId;}catch{return null;}
}
async function stopAndConfirm(vm,id){
 const deadline=new AbortController(),{signal}=deadline;
 const confirm=async()=>{
  const current=sessionIdOf(vm);
  const request=new AbortController();
  let ack,timedOut=false;
  try{ack=await bounded(vm.stop({signal:request.signal}),5000);}
  catch(error){
   // Reserve the rest of the deadline for independent confirmation if the reply timed out.
   if(error?.code!=="validation_timeout"&&error?.name!=="TimeoutError")throw error;
   timedOut=true;
  }finally{request.abort();}
  if(typeof id!=="string"||!ID.test(id)||current!==id)throw refused("cleanup_failed");
  if(!timedOut){
   if(ack?.id!==id)throw refused("cleanup_failed");
   if(ack.status==="stopped")return;
   if(ack.status!=="stopping")throw refused("cleanup_failed");
  }
  // A read-only list scoped to this sandbox cannot resume it or create another VM.
  for(let delay=100;;delay=Math.min(delay*2,1000)){
   signal.throwIfAborted();
   const {sessions}=await vm.listSessions({limit:1,signal});
   const session=sessions?.[0];
   if(session?.id!==id)throw refused("cleanup_failed");
   if(session.status==="stopped"&&(!timedOut||session.stopReason==="requested"))return;
   if(session.status!=="stopping"&&session.status!=="running")throw refused("cleanup_failed");
   await sleep(delay,undefined,{signal});
  }
 };
 try{await bounded(confirm(),10000);}
 finally{deadline.abort();}
}
async function run(vm,spec,ms,feedback){
 const r=await bounded(vm.runCommand({cmd:spec.cmd,args:[...spec.args],...(spec.cwd?{cwd:spec.cwd}:{}),
  ...(feedback?{stdout:feedback.stdout,stderr:feedback.stderr}:{}),signal:AbortSignal.timeout(ms)}),ms);
 const out=await bounded(r.stdout(),ms),err=await bounded(r.stderr?.()??"",ms);
 if(typeof out!=="string"||typeof err!=="string")throw refused("output_truncated");
 if(r.exitCode!==0){
  // The exit code decides whether a check passed. How much it printed only decides whether its failures can be read whole:
  // a noisy check that exits 0 passed, and a failing one over the limit says what flooded it instead of nothing.
  // The 12 KiB diagnostic tail can omit entire Jest failures. Match the
  // whole command result before anything is clipped, never the advisory live stream.
  const ids=[...new Set([out,err].flatMap(s=>assertionIds(sanitized(s))))];
  if(Buffer.byteLength(out)+Buffer.byteLength(err)>MAX_OUTPUT){
   // A flood hides what failed from the reader, not from the match above: the named assertions that failed were read from
   // all of it, so with them the check is a failed one whose diagnostic says what flooded it. With none it stays unreadable.
   const output=floodReport(out,err,r.exitCode);
   throw ids.length?Object.assign(refused("check_failed"),{output,assertionIds:ids}):Object.assign(refused("output_truncated"),{output});
  }
  throw Object.assign(refused("check_failed"),{output:scrubOutput(out+(out&&err?"\n":"")+err),assertionIds:ids});
 }
 return out;
}
// Common provisioning for the independent smoke and the candidate validator.
function sandboxOptions(c,profile,repo,timeout){
 return {token:c.token,teamId:c.teamId,projectId:c.projectId,
  ...(profile.image?{image:profile.image}:{}),
  source:{type:"git",url:repoUrl(repo.name),revision:repo.commit,depth:1,...(c.gitToken?{username:"x-access-token",password:c.gitToken}:{})},
  persistent:false,timeout,resources:{vcpus:2},ports:[],networkPolicy:{allow:[...profile.hosts]}};
}

async function cloneRoot(vm,repo,ms,strict=false){
 for(const cwd of [`/vercel/${repo.name.split("/")[1]}`,"/vercel/sandbox"]){
  try{
   const root=await run(vm,{cmd:"git",args:["rev-parse","--show-toplevel"],cwd},ms);
   if(!strict||root.trim()===cwd)return cwd;
  }catch(error){
   if(strict&&error?.code!=="validation_check_failed")throw error;
  }
 }
}

function providerStatus(error){
 const status=error?.response?.status??error?.status??error?.statusCode;
 return Number.isInteger(status)&&status>=400&&status<600?status:null;
}
function category(error,status,stage){
 if(status===401||status===403)return "authentication";
 if(status===429||status===402)return "quota";
 if(status===408||error?.code==="validation_timeout"||error?.name==="TimeoutError")return "timeout";
 if(status>=500)return "provider_outage";
 if(status!==null||stage==="configuration")return "configuration";
 if(stage==="cleanup")return "cleanup_failed";
 if(error instanceof SeamError)return "test_failed";
 return "provider_error";
}

// This path has no store, broker, claim, candidate, or writer. Output is an allowlist,
// even for SDK errors, and the timeout of the VM itself bounds any lost create.
export async function validatorPreflight({env,repo,loadSandbox:load=loadSandbox,now=Date.now}){
 const started=now(),timeout=Math.min(120000,maxSandboxMs(env));
 const release=env.RAILWAY_GIT_COMMIT_SHA;
 const receipt={version:1,release:typeof release==="string"&&SHA.test(release)?release:null,
  project:"validation",environment:["production","staging","development"].includes(env.RAILWAY_ENVIRONMENT_NAME)?env.RAILWAY_ENVIRONMENT_NAME:"other",
  stage:"configuration",category:null,providerStatus:null,cleanup:"not_created",passed:false};
 let vm,sessionId;
 try{
  const c=parseValidation(env);
  if(!isRepo(repo?.name)||typeof repo.commit!=="string"||!SHA.test(repo.commit))throw invalid();
  const profile=policy().profileFor(repo.name);
  const Sandbox=await bounded(load(),5000);
  if(typeof Sandbox?.create!=="function")throw invalid();
  receipt.stage="create";
  receipt.cleanup="unconfirmed";
  const pending=Promise.resolve(Sandbox.create({...sandboxOptions(c,profile,repo,timeout),signal:AbortSignal.timeout(45000)}));
  try{vm=await bounded(pending,45000);}
  catch(e){
   // An SDK ignoring cancellation may still return a handle after our deadline.
   pending.then(late=>late.stop({signal:AbortSignal.timeout(10000)})).catch(()=>{});
   throw e;
  }
  sessionId=sessionIdOf(vm);
  receipt.stage="verify_root";
  const cwd=await bounded(cloneRoot(vm,repo,5000,true),12000);
  if(!cwd)throw refused("missing_checkout");
  const git=args=>bounded(run(vm,{cmd:"git",args,cwd},5000),6000);
  receipt.stage="verify_head";
  if((await git(["rev-parse","HEAD"])).trim()!==repo.commit)throw refused("commit_mismatch");
  receipt.stage="verify_tree";
  if(!SHA.test((await git(["rev-parse","HEAD^{tree}"])).trim()))throw refused("tree_mismatch");
  receipt.stage="verify_diff";
  await git(["diff","--exit-code","HEAD","--"]);
  receipt.stage="cleanup";
 }catch(error){
  receipt.providerStatus=providerStatus(error);
  receipt.category=category(error,receipt.providerStatus,receipt.stage);
 }finally{
  if(vm){
   try{
    await stopAndConfirm(vm,sessionId);
    receipt.cleanup="stopped";
   }catch(error){
    if(!receipt.category){
     receipt.providerStatus=providerStatus(error);
     receipt.category=category(error,receipt.providerStatus,"cleanup");
    }
   }
  }
 }
 receipt.passed=receipt.category===null&&receipt.cleanup==="stopped";
 receipt.durationMs=Math.max(0,now()-started);
 return Object.freeze(receipt);
}
export function createValidationSeam({env,loadSandbox:load=loadSandbox,now=Date.now,log=console.log}){
 // Pin preflight to the same configuration snapshot as candidate validation.
 const c=parseValidation(env);
 const keys=[...VALIDATION_ENV_KEYS,"SYMPHONY_RUNTIME_MAX_SANDBOX_MS","RAILWAY_GIT_COMMIT_SHA","RAILWAY_ENVIRONMENT_NAME"];
 env=Object.freeze(Object.fromEntries(keys.map(key=>[key,env[key]])));
 return Object.freeze({configured:true,
  async preflight(repo){
   const receipt=await validatorPreflight({env,repo,loadSandbox:load,now});
   log("VALIDATOR_PREFLIGHT "+JSON.stringify(receipt));
   // bootstrap_health.exs forwards only SESH_* and up to four fixed codes.
   log(`SESH_VALIDATOR_PREFLIGHT ${receipt.stage} ${receipt.category??"passed"} ${receipt.cleanup} http_${receipt.providerStatus??"none"}`);
   return receipt;
  },
  async validate({repo,replacements,claim,plan,onFailure,continueRed,onProgress,skipBase=false}={}){
   if(!isRepo(repo?.name)||!SHA.test(repo.commit??"")||!isTicketId(claim?.id)||!replacements||typeof replacements!=="object"||Array.isArray(replacements))throw refused("binding");
   const entries=Object.entries(replacements);
   if(!entries.length||entries.length>MAX_FILES||!withinReplacementLimits(replacements)||
      entries.some(([p,v])=>!safeWrite(p)||typeof v!=="string"||v.includes("\x00")))throw refused("proposal");
   // The repository's profile, from the operator's policy. isRepo() already guarantees one exists.
   const profile=policy().profileFor(repo.name);
   if(!plan||plan.repo!==repo.name||plan.base!==repo.commit||plan.ticketId!==claim.id||!SHA.test(plan.baseTree??"")||!SHA.test(plan.tree??"")||commitId(plan.commit)!==plan.head||plan.commit.tree!==plan.tree||plan.commit.parents[0]!==(plan.target?.head??repo.commit)||plan.commit.parents.length>(plan.target?2:1)||(plan.commit.parents.length===2&&plan.commit.parents[1]!==plan.base)||(plan.target&&commitId(plan.target.commit)!==plan.target.head))throw refused("plan_mismatch");
   const receipt={version:1,run:plan.run,repo:plan.repo,ticketId:plan.ticketId,revision:plan.revision,base:plan.base,baseTree:plan.baseTree,tree:plan.tree,head:plan.head,
    configHash:checkConfigHash(repo.name),startedAt:now(),finishedAt:now(),cleanup:"unconfirmed",
    checks:["base","candidate"].flatMap(on=>profile.checks.map(c=>({name:c.name,on,outcome:"not_run",durationMs:0,commit:null,tree:null})))};
   // Bounded by the same plan ceiling as the worker sandbox (SYMPHONY_RUNTIME_MAX_SANDBOX_MS): Vercel refuses a longer one on Hobby.
   const sandboxTimeout=Math.min(2*profile.checks.reduce((n,k)=>n+k.timeoutMs,0)+120000,maxSandboxMs(env));
   // Progress is advisory. Only the returned receipt is validation evidence.
   const emit=(stage,detail={})=>{
    try{Promise.resolve(onProgress?.({stage,total:receipt.checks.length,...detail})).catch(()=>{});}catch{}
   };
   emit("provisioning");
   const Sandbox=await load();
   if(typeof Sandbox?.create!=="function")throw refused("sandbox_unavailable");
   let vm,sessionId,passed=false,failure,stage="create",status;
   try{
    vm=await Sandbox.create(sandboxOptions(c,profile,repo,sandboxTimeout));
    sessionId=sessionIdOf(vm);
    emit("checkout");
    // Where the clone is. The universal image clones into /vercel/<repo> while commands start in /vercel, so a command with no
    // directory finds no repository; an older image clones into its default directory. Commands and writes use the clone's own path.
    const root=await cloneRoot(vm,repo,30000);
    const at=cwd=>root?(cwd&&cwd!=="."?`${root}/${cwd}`:root):cwd;
    const inRoot=(spec,ms,feedback)=>run(vm,root?{...spec,cwd:at(spec.cwd)}:spec,ms,feedback);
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
      const index=(on==="base"?0:profile.checks.length)+i;
      const r=receipt.checks[index],start=now();
      Object.assign(r,{commit:head,tree});
      const elapsed=()=>Math.max(0,Math.min(check.timeoutMs+30000,now()-start));
      const update=(outcome,sample)=>emit("check",{on,check:check.name,index:index+1,outcome,durationMs:elapsed(),...sample});
      update("running");
      const feedback=onProgress?checkFeedback(sample=>update("running",sample)):undefined;
      try{await inRoot(check,check.timeoutMs,feedback);await exact(head,tree);r.outcome="passed";}
      catch(e){
       r.outcome=e?.code==="validation_timeout"?"timeout":e?.code==="validation_output_truncated"?"output_limit":e?.code==="validation_check_failed"?"failed":"error";
       // Only the controller gets the bounded diagnostic. No output enters the receipt.
       const detail={on,name:check.name,outcome:r.outcome,output:typeof e?.output==="string"?e.output:""};
       if(on==="candidate"&&r.outcome==="failed"&&continueRed)detail.assertionIds=e.assertionIds??[];
       if(typeof onFailure==="function")try{onFailure(detail);}catch{}
       // Only an explicitly matched candidate assertion in a test-only round
       // can continue to the next suite. Preserve the failure in the receipt.
       if(on==="candidate"&&r.outcome==="failed"&&continueRed?.(detail)===true)continue;
       throw e;
      }
      finally{
       r.durationMs=elapsed();
       update(r.outcome,feedback?.finish());
      }
     }
    };
    // `skipBase`: the controller holds a trusted receipt that these base checks already passed on this exact base tree and config,
    // so an in-run round proves only the candidate. The base entries stay not_run, and such a receipt can never certify delivery.
    if(skipBase!==true){
     await exact(repo.commit,plan.baseTree,true);
     stage="base_checks";
     await checks("base",repo.commit,plan.baseTree);
    }
    emit("candidate");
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
    // The sandbox clones only the signed main commit. The cumulative edits
    // were replayed against it. Materialize the verified prior commit as
    // the immediate parent without giving the VM another network credential.
    if(plan.target){
     const parent="/tmp/symphony-validation-parent";
     await vm.writeFiles([{path:parent,content:commitBytes(plan.target.commit)}]);
     if((await git(["hash-object","-w","-t","commit",parent])).trim()!==plan.target.head)throw refused("parent_mismatch");
    }
    const message="/tmp/symphony-validation-commit-message";
    await vm.writeFiles([{path:message,content:Buffer.from(plan.commit.message)}]);
    const a=plan.commit.author,committer=plan.commit.committer;
    const head=await inRoot({cmd:"env",args:[`GIT_AUTHOR_NAME=${a.name}`,`GIT_AUTHOR_EMAIL=${a.email}`,`GIT_AUTHOR_DATE=${a.date}`,
     `GIT_COMMITTER_NAME=${committer.name}`,`GIT_COMMITTER_EMAIL=${committer.email}`,`GIT_COMMITTER_DATE=${committer.date}`,
     "git","-c","commit.gpgsign=false","commit-tree",plan.tree,...plan.commit.parents.flatMap(x=>["-p",x]),"-F",message]},30000);
    if(head.trim()!==plan.head)throw refused("commit_mismatch");
    stage="checkout";
    await git(["checkout","--detach",plan.head]);
    stage="candidate_checks";
    await checks("candidate",plan.head,plan.tree);
    passed=true;
   }catch(e){failure=e;if(stage==="create"&&!(e instanceof SeamError)){stage=createReason(e);status=createStatus(e);}}
   // Where it stopped, as a fixed word the controller's detail filter lets through (no output or text enters it).
   if(failure&&typeof failure==='object'&&failure.detail===undefined)failure.detail=stage;
   // The sandbox is always stopped; a failed stop is itself a refusal.
   if(vm){
    emit("cleanup");
    try{await stopAndConfirm(vm,sessionId);receipt.cleanup="stopped";}
    catch{passed=false;failure??=Object.assign(refused("cleanup_failed"),{detail:"cleanup"});}
   }
   receipt.finishedAt=now();validateReceipt(receipt,plan,{requirePassed:false});
   // No output, exception text or credentials enter the evidence. A failed check returns
   // a bounded failed/not_run receipt; setup/integrity failures throw and cannot certify a SHA.
   if(!passed&&receipt.checks.every(c=>["passed","not_run"].includes(c.outcome))){const e=failure instanceof SeamError?failure:refused("failed");if(e.detail===undefined)e.detail=stage;if(status!==undefined)e.status=status;throw e;}
   return receipt;
  }});
}
