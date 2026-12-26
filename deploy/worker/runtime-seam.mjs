// RUNTIME seam: composes vercelWorker (create/launch), githubWriter bound to the admitted scope,
// the broker URL, broker limits and the monetary spend limit. Operator environment only, parsed
// strictly and all-or-none at startup. There are NO defaults for credentials or limits.
// Credentials stay in the closures of the trusted controller: the sandbox receives only the
// per-run broker envelope that vercelWorker writes (never Styx JWT, orchestrator env, Symphony
// secrets, Vercel/GitHub tokens). Nothing here reads process.env.
//   SYMPHONY_RUNTIME_VERCEL_TOKEN / _TEAM_ID / _PROJECT_ID   control-plane sandbox credentials
//   SYMPHONY_RUNTIME_SNAPSHOT_ID                             reviewed worker snapshot (snap_...)
//   SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN / _GITHUB_READ_TOKEN distinct write (branch+PR) and read tokens
// The broker origin is policy (policy.mjs broker.origin); SYMPHONY_RUNTIME_BROKER_URL is retired and refuses startup.
//   SYMPHONY_RUNTIME_BROKER_MODELS                           comma-separated model allowlist (1..4)
//   SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS / _TOTAL_UNITS / _READS / _CALLS   positive integer broker limits
//   SYMPHONY_RUNTIME_SPEND_MICRODOLLARS                      monetary cap for the run (1..100000000)
import {SeamError} from "./dispatch-seams.mjs";
import {vercelWorker} from "./vercel-launcher.mjs";
import {policy} from "./policy.mjs";
import {githubReader,githubDiscovery} from "./provider-adapters.mjs";
import {allowedContext} from "./ariadne.mjs";
import {githubWriter} from "./github-writer.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";
import {isRepo} from "./repo-policy.mjs";
import {DISCOVERY_MODE,REPORT_EFFECT} from "./scope-policy.mjs";
export const RUNTIME_ENV_KEYS=Object.freeze(["SYMPHONY_RUNTIME_VERCEL_TOKEN","SYMPHONY_RUNTIME_VERCEL_TEAM_ID","SYMPHONY_RUNTIME_VERCEL_PROJECT_ID","SYMPHONY_RUNTIME_SNAPSHOT_ID","SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN","SYMPHONY_RUNTIME_GITHUB_READ_TOKEN","SYMPHONY_RUNTIME_BROKER_MODELS","SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS","SYMPHONY_RUNTIME_TOTAL_UNITS","SYMPHONY_RUNTIME_READS","SYMPHONY_RUNTIME_CALLS","SYMPHONY_RUNTIME_SPEND_MICRODOLLARS"]);
const invalid=()=>new SeamError("invalid_runtime_config");
const SHA=/^[0-9a-f]{40}$/,SECRET=/^[\x21-\x7e]{8,512}$/,ID=/^[A-Za-z0-9_-]{1,128}$/,MODEL=/^[A-Za-z0-9._\/-]{1,128}$/;
const ENVELOPE=new Set(["broker","run","repo","commit","task","files","newFiles","architecture","maxOutputTokens","readMode","proposalJournal","repairRounds","contextVerbs"]);
const REPORT_ENVELOPE=new Set(["broker","run","repo","commit","task","files","readMode","report","contextVerbs","maxOutputTokens","architecture"]);
const secret=v=>{if(typeof v!=="string"||!SECRET.test(v))throw invalid();return v;};
const int=(v,max)=>{if(typeof v!=="string"||!/^[1-9][0-9]{0,11}$/.test(v))throw invalid();const n=Number(v);if(!Number.isSafeInteger(n)||n>max)throw invalid();return n;};
const RETIRED="SYMPHONY_RUNTIME_BROKER_URL";
// Optional: a report run's own monetary cap, never above the run cap. Unset it is half of it.
export const REPORT_SPEND_KEY="SYMPHONY_RUNTIME_REPORT_SPEND_MICRODOLLARS";
export const hasRuntimeEnv=env=>!!env&&typeof env==="object"&&[...RUNTIME_ENV_KEYS,RETIRED].some(k=>env[k]!==undefined);
export function parseRuntime(env){
 if(!env||typeof env!=="object"||RUNTIME_ENV_KEYS.some(k=>env[k]===undefined)||env[RETIRED]!==undefined)throw invalid();
 const e=k=>env["SYMPHONY_RUNTIME_"+k];
 const token=secret(e("VERCEL_TOKEN")),write=secret(e("GITHUB_WRITE_TOKEN")),read=secret(e("GITHUB_READ_TOKEN"));
 if(new Set([token,write,read]).size!==3)throw invalid();
 const teamId=e("VERCEL_TEAM_ID"),projectId=e("VERCEL_PROJECT_ID"),snapshotId=e("SNAPSHOT_ID");
 if(!ID.test(teamId??"")||!ID.test(projectId??"")||!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId??""))throw invalid();
 const rawModels=e("BROKER_MODELS");
 if(typeof rawModels!=="string")throw invalid();
 const models=rawModels.split(",");
 if(models.length>4||new Set(models).size!==models.length||!models.every(m=>MODEL.test(m)))throw invalid();
 const limits=Object.freeze({models:Object.freeze(models),maxOutputTokens:int(e("MAX_OUTPUT_TOKENS"),131072),totalUnits:int(e("TOTAL_UNITS"),1000000000),reads:int(e("READS"),10000),calls:int(e("CALLS"),10000)});
 const spend=int(e("SPEND_MICRODOLLARS"),100000000);
 const reportSpend=env[REPORT_SPEND_KEY]===undefined?Math.max(1,Math.floor(spend/2)):int(env[REPORT_SPEND_KEY],spend);
 return Object.freeze({token,teamId,projectId,snapshotId,write,read,broker:policy().brokerOrigin,limits,spend,reportSpend});
}
const checkScope=s=>{
 if(!s||(s.readMode!==undefined&&s.readMode!==DISCOVERY_MODE)||!isRepo(s.repo?.name)||!SHA.test(s.repo.commit??"")||!Array.isArray(s.files)||!Array.isArray(s.newFiles))throw new SeamError("runtime_scope_invalid");
};
export function createRuntimeSeam({env,loadSandbox:load=loadSandbox,fetcher}){
 const c=parseRuntime(env); // env is snapshotted here; later mutation cannot change credentials or limits
 const writer=scope=>githubWriter({token:c.write,readToken:c.read,repo:scope.repo.name,files:[...scope.files],newFiles:[...scope.newFiles],readMode:scope.readMode,...(fetcher?{fetcher}:{})});
 return Object.freeze({configured:true,
  // Recovery has no sandbox SDK, launch, claim, validation or new admission side effect.
  async recoverDelivery(plan,journal,options){
   const scope={repo:{name:plan.repo,commit:plan.base},...plan.scope};checkScope(scope);
   return writer(scope).recover(plan,journal,options);
  },
  // A report run (docs/contracts/report-runs.md): what it needs to read and be stopped, and nothing that could write. The write
  // token is never handed to anything here, so there is no writer to misuse.
  async buildReport(scope){
   checkScope(scope);
   if(scope.effect!==REPORT_EFFECT||scope.readMode!==DISCOVERY_MODE||scope.newFiles.length||!scope.files.length)throw new SeamError("runtime_scope_invalid");
   const Sandbox=await load();
   const worker=vercelWorker({Sandbox,token:c.token,teamId:c.teamId,projectId:c.projectId,snapshotId:c.snapshotId,broker:c.broker});
   const reader=githubDiscovery({token:c.read,repo:scope.repo.name,commit:scope.repo.commit,...(fetcher?{fetcher}:{})});
   return Object.freeze({broker:c.broker,create:worker.create,
    readSource:path=>reader({kind:"repo.read",repo:scope.repo.name,commit:scope.repo.commit,path,readMode:DISCOVERY_MODE}),
    launch:async(vm,{config,token}={})=>{
     const verbs=config?.contextVerbs;
     if(!config||typeof config!=="object"||!Object.keys(config).every(k=>REPORT_ENVELOPE.has(k))||config.repo!==scope.repo.name||config.commit!==scope.repo.commit||
        config.readMode!==DISCOVERY_MODE||!Array.isArray(config.report?.rows)||!Array.isArray(config.files)||[...config.files].sort().join("\n")!==[...scope.files].sort().join("\n")||
        config.report.rows.some(r=>!scope.files.includes(r?.path))||
        (verbs!==undefined&&(!Array.isArray(verbs)||!verbs.length||new Set(verbs).size!==verbs.length||!verbs.every(v=>allowedContext(v,config.readMode))||typeof config.architecture!=="string"||!config.architecture)))
      throw Error("launch outside admitted scope");
     return worker.launch(vm,{config,token});
    },
    limits:c.limits,spend:c.reportSpend});
  },
  async build(scope){
   checkScope(scope);
   if(scope.effect!==undefined)throw new SeamError("runtime_scope_invalid");
   const Sandbox=await load();
   const worker=vercelWorker({Sandbox,token:c.token,teamId:c.teamId,projectId:c.projectId,snapshotId:c.snapshotId,broker:c.broker});
   const write=writer(scope);
   const allowed=new Set([...scope.files,...scope.newFiles]);
   const sameList=(received,approved)=>Array.isArray(received)&&received.length===approved.length&&received.every((p,i)=>p===approved[i]);
   // The controller's own read of an admitted existing file at the pinned commit, to apply the worker's edits to.
   const reader=githubReader({token:c.read,repo:scope.repo.name,commit:scope.repo.commit,...(fetcher?{fetcher}:{})});
   const existing=new Set(scope.files);
   return Object.freeze({
    broker:c.broker,create:worker.create,
    readSource:async path=>{
     if(!existing.has(path))throw Error("read outside admitted scope");
     return reader({kind:"repo.read",repo:scope.repo.name,commit:scope.repo.commit,path});
    },
    verifyParent:write.verifyParent,
    preparePR:async args=>{
     if(args?.repo?.name!==scope.repo.name||args.repo.commit!==scope.repo.commit)throw Error("write outside admitted scope");
     return write.prepare(args);
    },
    verifyPR:async(plan,pr)=>(await write.recover(plan,{attempt:()=>false},{allowCreate:false}))===pr,
    // Only the fixed run envelope keys can reach the sandbox, and only for this admitted scope.
    launch:async(vm,{config,token}={})=>{
     // Only advertise the controller's read tools. The broker still checks the actual run grant.
     const verbs=config?.contextVerbs;
     if(verbs!==undefined&&(!Array.isArray(verbs)||!verbs.length||new Set(verbs).size!==verbs.length||
        !verbs.every(v=>allowedContext(v,config.readMode))||typeof config.architecture!=="string"||!config.architecture))throw Error("launch outside admitted scope");
     if(!config||typeof config!=="object"||!Object.keys(config).every(k=>ENVELOPE.has(k))||config.repo!==scope.repo.name||config.commit!==scope.repo.commit||
        (config.proposalJournal!==undefined&&config.proposalJournal!==true)||(config.repairRounds!==undefined&&!(Number.isSafeInteger(config.repairRounds)&&config.repairRounds>=1&&config.repairRounds<=5))||config.readMode!==scope.readMode||!sameList(config.files,scope.files)||!sameList(config.newFiles??[],scope.newFiles))throw Error("launch outside admitted scope");
     return worker.launch(vm,{config,token});
    },
    // Writes are bound to the admitted repo, pinned commit and file scope; anything else is refused before any GitHub call.
    writePR:async args=>{
     const r=args?.replacements;
     if(args?.repo?.name!==scope.repo.name||args.repo.commit!==scope.repo.commit||!r||typeof r!=="object"||Array.isArray(r)||!Object.keys(r).every(p=>allowed.has(p)))throw Error("write outside admitted scope");
     return write(args);
    },
    limits:c.limits,spend:c.spend});
  }});
}
