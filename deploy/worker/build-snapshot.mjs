// Operator tool, run once by the owner outside any run: builds the reviewed worker snapshot
// (SYMPHONY_RUNTIME_SNAPSHOT_ID) in the runtime Vercel project.
//
//   SYMPHONY_RUNTIME_VERCEL_TOKEN=... SYMPHONY_RUNTIME_VERCEL_TEAM_ID=... \
//   SYMPHONY_RUNTIME_VERCEL_PROJECT_ID=... node deploy/worker/build-snapshot.mjs
//
// It prints the new snapshot id and nothing else. It holds no credential but the runtime sandbox
// token, reaches only the Python package hosts, installs only the exact pins of requirements.lock
// into the system site-packages (the only ones `python3 -I`, which the worker runs under, reads),
// and snapshots only after the worker's imports load as an unprivileged user under `python3 -I`.
// A failed check stops the sandbox and snapshots nothing. Command output is never put in an error.
import {readFile} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {loadSandbox} from "./sandbox-loader.mjs";

export class SnapshotError extends Error{constructor(code){super(code);this.name="SnapshotError";this.code=code}}
const fail=code=>new SnapshotError(code);
const SECRET=/^[\x21-\x7e]{8,512}$/,ID=/^[A-Za-z0-9_-]{1,128}$/,SNAP=/^snap_[A-Za-z0-9_-]+$/;
const PIN=/^[A-Za-z0-9][A-Za-z0-9._-]*==[0-9][A-Za-z0-9.+!_-]*$/;
const HOSTS=Object.freeze(["pypi.org","files.pythonhosted.org"]);
const CHECK="import deepagents, langchain_openai, httpx";
const TIMEOUT=600000;

function config(env){
 const token=env?.SYMPHONY_RUNTIME_VERCEL_TOKEN,teamId=env?.SYMPHONY_RUNTIME_VERCEL_TEAM_ID,projectId=env?.SYMPHONY_RUNTIME_VERCEL_PROJECT_ID;
 if(!SECRET.test(token??"")||!ID.test(teamId??"")||!ID.test(projectId??""))throw fail("snapshot_config_invalid");
 return {token,teamId,projectId};
}
function pins(text){
 const lines=typeof text==="string"?text.split("\n").filter(l=>l!==""):[];
 if(!lines.length||lines.length>200||!lines.every(l=>PIN.test(l)))throw fail("snapshot_requirements_invalid");
 return lines.join("\n")+"\n";
}

export async function buildSnapshot({Sandbox,env,requirements}){
 const c=config(env),reqs=pins(requirements);
 if(typeof Sandbox?.create!=="function")throw fail("snapshot_sandbox_unavailable");
 let vm,id,failure;
 try{
  vm=await Sandbox.create({token:c.token,teamId:c.teamId,projectId:c.projectId,persistent:false,timeout:TIMEOUT,
   resources:{vcpus:2},ports:[],networkPolicy:{allow:[...HOSTS]}});
  await vm.writeFiles([{path:"requirements.lock",content:Buffer.from(reqs)}]);
  const install=await vm.runCommand({cmd:"python3",args:["-m","pip","install","--no-cache-dir","--disable-pip-version-check","--ignore-installed","-r","requirements.lock"],sudo:true});
  if(install.exitCode!==0)throw fail("snapshot_install_failed");
  const check=await vm.runCommand({cmd:"python3",args:["-I","-c",CHECK]});
  if(check.exitCode!==0)throw fail("snapshot_import_check_failed");
  // snapshot() stops the sandbox itself.
  const snap=await vm.snapshot({expiration:0});
  id=snap?.snapshotId;
  if(typeof id!=="string"||!SNAP.test(id))throw fail("snapshot_id_invalid");
  vm=undefined;
 }catch(e){failure=e instanceof SnapshotError?e:fail("snapshot_failed")}
 if(vm){try{await vm.stop()}catch{failure??=fail("snapshot_cleanup_failed")}}
 if(failure)throw failure;
 return id;
}

if(process.argv[1]===fileURLToPath(import.meta.url)){
 try{
  const requirements=await readFile(new URL("./requirements.lock",import.meta.url),"utf8");
  console.log(await buildSnapshot({Sandbox:await loadSandbox(),env:process.env,requirements}));
 }catch(e){
  console.error(e instanceof SnapshotError?e.code:"snapshot_failed");
  process.exit(1);
 }
}
