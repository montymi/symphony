// The worker snapshot is built once, by the owner, outside any run. The builder must hold no
// credential but the runtime sandbox token, reach only the Python package hosts, and refuse to
// snapshot an image whose worker imports do not load under `python3 -I` (which ignores user
// site-packages and PYTHONPATH).
import test from "node:test";
import assert from "node:assert/strict";
import {buildSnapshot,SnapshotError} from "./build-snapshot.mjs";

const env={SYMPHONY_RUNTIME_VERCEL_TOKEN:"tok_runtime_123",SYMPHONY_RUNTIME_VERCEL_TEAM_ID:"team_abc",SYMPHONY_RUNTIME_VERCEL_PROJECT_ID:"prj_abc"};
const lock="httpx==0.28.1\n";

function fakeSandbox({importExit=0,stopFails=false}={}){
 const calls={create:null,files:[],commands:[],snapshot:0,stop:0};
 const vm={
  async writeFiles(f){calls.files.push(...f)},
  async runCommand(p){calls.commands.push(p);const isImport=p.args?.includes("-I");return {exitCode:isImport?importExit:0,stdout:async()=>"",stderr:async()=>"boom"}},
  async snapshot(o){calls.snapshot++;calls.snapshotOpts=o;return {snapshotId:"snap_Abc123"}},
  async stop(){calls.stop++;if(stopFails)throw Error("x")}
 };
 return {calls,Sandbox:{async create(p){calls.create=p;return vm}}};
}
const run=(o,e=env)=>{const f=fakeSandbox(o);return {f,p:buildSnapshot({Sandbox:f.Sandbox,env:e,requirements:lock})}};

test("builds a snapshot after the worker imports load under python3 -I, and returns only its id",async()=>{
 const {f,p}=run();
 assert.equal(await p,"snap_Abc123");
 assert.equal(f.calls.create.token,"tok_runtime_123");
 assert.equal(f.calls.create.teamId,"team_abc");
 assert.equal(f.calls.create.projectId,"prj_abc");
 assert.equal(f.calls.create.persistent,false);
 assert.deepEqual(f.calls.create.ports,[]);
 assert.deepEqual(f.calls.create.networkPolicy,{allow:["pypi.org","files.pythonhosted.org"]});
 assert.deepEqual(f.calls.files.map(x=>x.path),["requirements.lock"]);
 const install=f.calls.commands[0];
 assert.equal(install.cmd,"python3");
 assert.ok(install.args.includes("--no-cache-dir")&&install.args.includes("-r")&&install.args.includes("requirements.lock"));
 assert.ok(install.args.includes("--ignore-installed"),"pip must ignore the distro-owned packages it cannot uninstall");
 assert.equal(install.sudo,true,"system site-packages are the only ones python3 -I reads");
 const check=f.calls.commands.at(-1);
 assert.deepEqual(check.args.slice(0,2),["-I","-c"]);
 for(const m of ["deepagents","langchain_openai","httpx"])assert.match(check.args[2],new RegExp(m));
 assert.ok(!check.sudo,"the import check runs as the unprivileged user the worker runs as");
 assert.equal(f.calls.snapshot,1);
 assert.equal(f.calls.snapshotOpts.expiration,0);
});

test("a failed import check never snapshots, and the sandbox is stopped",async()=>{
 const {f,p}=run({importExit:1});
 await assert.rejects(p,{code:"snapshot_import_check_failed"});
 assert.equal(f.calls.snapshot,0);
 assert.equal(f.calls.stop,1);
});

test("the sandbox is stopped when the build throws, and the error carries no command output",async()=>{
 const f=fakeSandbox();
 f.Sandbox.create=async()=>({async writeFiles(){throw Error("secret-ish detail")},async stop(){f.calls.stop++}});
 await assert.rejects(buildSnapshot({Sandbox:f.Sandbox,env,requirements:lock}),e=>e instanceof SnapshotError&&!/secret/.test(e.message));
 assert.equal(f.calls.stop,1);
});

test("refuses missing or malformed credentials and ids before creating anything",async()=>{
 for(const bad of [{},{...env,SYMPHONY_RUNTIME_VERCEL_TOKEN:""},{...env,SYMPHONY_RUNTIME_VERCEL_TEAM_ID:"a b"},{...env,SYMPHONY_RUNTIME_VERCEL_PROJECT_ID:"x".repeat(200)}]){
  const f=fakeSandbox();
  await assert.rejects(buildSnapshot({Sandbox:f.Sandbox,env:bad,requirements:lock}),{code:"snapshot_config_invalid"});
  assert.equal(f.calls.create,null);
 }
});

test("refuses requirements that are not a pinned list",async()=>{
 for(const bad of ["","httpx\n","httpx>=1\n","-e .\n","https://x/y.whl\n","httpx==1 --index-url http://evil\n","a==1\x00\n"]){
  const f=fakeSandbox();
  await assert.rejects(buildSnapshot({Sandbox:f.Sandbox,env,requirements:bad}),{code:"snapshot_requirements_invalid"});
  assert.equal(f.calls.create,null);
 }
});

test("refuses a snapshot id that is not snap_",async()=>{
 const f=fakeSandbox();
 const real=f.Sandbox.create;
 f.Sandbox.create=async p=>{const vm=await real(p);vm.snapshot=async()=>({snapshotId:"nope"});return vm};
 await assert.rejects(buildSnapshot({Sandbox:f.Sandbox,env,requirements:lock}),{code:"snapshot_id_invalid"});
});
