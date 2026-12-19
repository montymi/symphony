import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {vercelWorker,WORKER_EXIT,waitForWorker,transportDetail,workerWrapper} from "./vercel-launcher.mjs";
import {spawnSync} from "node:child_process";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {MAX_SANDBOX_MS} from "./lifecycle.mjs";
import {githubWriter,branchFor} from "./github-writer.mjs";

const run="sesh-"+"a".repeat(64), commit="b".repeat(40), tree="c".repeat(40), blob="d".repeat(40);
const broker="https://symphony.montymi.com";
const config={broker,run,repo:"montymi/sesh",commit,task:"Edit a.py",files:["a.py"]};
const args={repo:{name:config.repo,commit},claim:{service:"symphony",id:30,ready_revision:1,expires_at:new Date(Date.now()+120000).toISOString()},run,title:"Expose authorized ticket editing!",session:"Sesh",replacements:{"a.py":"x=2\n"}};

test("launcher supplies only the run credential to the worker, and restricts egress",async()=>{
 let createOptions, files, command;
 const vm={writeFiles:async f=>{files=f},runCommand:async c=>{command=c;return {exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{"a.py":"x=2\n"}})}}};
 const adapter=vercelWorker({Sandbox:{create:async opts=>{createOptions=opts;return vm}},token:"control-plane-secret",teamId:"team",projectId:"project",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"print('worker')"});
 assert.equal(await adapter.create({name:run,timeout:60000}),vm);
 assert.deepEqual(createOptions.networkPolicy,{allow:["symphony.montymi.com"]});
 assert.equal(createOptions.persistent,false);
 assert.deepEqual(createOptions.ports,[]);
 assert.equal(createOptions.source.snapshotId,"snap_test");
 const token="f".repeat(64);
 assert.equal((await adapter.launch(vm,{config,token})).run,run);
 const envelope=JSON.parse(files.find(x=>x.path==="symphony-envelope.json").content.toString());
 assert.deepEqual(envelope,{config,token});
 assert.ok(!JSON.stringify(files).includes("control-plane-secret"));
 assert.equal(command.cmd,"python3");
 await assert.rejects(adapter.launch(vm,{config:{...config,broker:"https://example.org"},token}));
 await assert.rejects(adapter.create({name:"other",timeout:60000}));
 // a long run may live as long as the lease allows, up to the cap, and no longer
 assert.equal(await adapter.create({name:run,timeout:MAX_SANDBOX_MS}),vm);
 await assert.rejects(adapter.create({name:run,timeout:MAX_SANDBOX_MS+1}));
});
test("launcher rejects failed or oversized worker output",async()=>{
 const adapter=vercelWorker({Sandbox:{create:async()=>{}},token:"t",teamId:"t",projectId:"p",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"x"});
 const vm={writeFiles:async()=>{},runCommand:async()=>({exitCode:1,stdout:async()=>""})};
 await assert.rejects(adapter.launch(vm,{config,token:"f".repeat(64)}));
 vm.runCommand=async()=>({exitCode:0,stdout:async()=>"x".repeat(65537)});
 await assert.rejects(adapter.launch(vm,{config,token:"f".repeat(64)}));
});
test("a failed worker says why by a fixed code and nothing else",async()=>{
 const adapter=vercelWorker({Sandbox:{create:async()=>{}},token:"t",teamId:"t",projectId:"p",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"x"});
 const run=exitCode=>({writeFiles:async()=>{},runCommand:async()=>({exitCode,stdout:async()=>"secret-looking output",stderr:async()=>"secret-looking error"})});
 for(const [exit,code] of Object.entries(WORKER_EXIT)){
  const e=await adapter.launch(run(Number(exit)),{config,token:"f".repeat(64)}).catch(x=>x);
  assert.equal(e.code,code);assert.match(e.code,/^[a-z_]{1,64}$/);
  assert.ok(!JSON.stringify([e.message,e.code]).includes("secret"));
 }
 for(const exit of [1,12,63,127,137]){
  const e=await adapter.launch(run(exit),{config,token:"f".repeat(64)}).catch(x=>x);
  assert.equal(e.code,"worker_failed");
 }
});
function gitMock(newFile=false,repoName="montymi/sesh",base="main"){
 const calls=[], root="https://api.github.com/repos/"+repoName, proposed="e".repeat(40), head="f".repeat(40);
 const fetcher=async(url,opts)=>{
  assert.ok(url.startsWith(root)); const path=url.slice(root.length),method=opts.method??"GET";
  assert.equal(opts.headers.Authorization,method==="GET"?"Bearer read":"Bearer write");
  const body=opts.body?JSON.parse(opts.body):undefined;calls.push({path,method,body});
  let data;
  if(path==="")data={default_branch:base};
  else if(path==="/git/ref/heads/"+base)data={object:{sha:commit}};
  else if(path==="/git/commits/"+commit)data={sha:commit,tree:{sha:tree}};
  else if(path==="/git/trees/"+tree)data={sha:tree,truncated:false,tree:[{path:"a.py",mode:"100644",type:"blob",sha:blob,size:4}]};
  else if(path==="/git/blobs/"+blob)data={sha:blob,size:4,encoding:"base64",content:Buffer.from("x=1\n").toString("base64")};
  else if(path==="/git/trees"&&method==="POST"){assert.deepEqual(body,{base_tree:tree,tree:[{path:newFile?"migration.py":"a.py",mode:"100644",type:"blob",content:"x=2\n"}]});data={sha:proposed};}
  else if(path==="/git/commits"&&method==="POST"){assert.deepEqual(body.parents,[commit]);data={sha:head};}
  else if(path==="/git/refs"&&method==="POST"){assert.match(body.ref,/^refs\/heads\/montymi\/[a-z0-9-]+\/[1-9][0-9]*\/[a-z0-9-]+$/);data={ref:body.ref,object:{sha:head}};}
  else if(path==="/pulls"&&method==="POST")data={number:7,html_url:"https://github.com/"+repoName+"/pull/7",head:{sha:head},base:{ref:base}};
  else throw Error("unexpected "+path);
  return new Response(JSON.stringify(data));
 };
 return {calls,fetcher};
}
test("writer creates branch and PR with separate controller credentials",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],fetcher});
 assert.equal(await write(args),"https://github.com/montymi/sesh/pull/7");
 assert.deepEqual(calls.filter(c=>c.method==="POST").map(c=>c.path),["/git/trees","/git/commits","/git/refs","/pulls"]);
 assert.equal(calls.find(c=>c.path==="/git/refs").body.ref,"refs/heads/montymi/sesh/30/expose-authorized-ticket-editing");
});
test("branch is montymi/sesh/<ticket>/<slug> from the approved title, or refused",()=>{
 assert.equal(branchFor(30,"Sesh","Expose authorized ticket editing!"),"montymi/sesh/30/expose-authorized-ticket-editing");
 assert.equal(branchFor(30,"Sesh","  ../../Évil; rm -rf /  "),"montymi/sesh/30/evil-rm-rf");
 assert.equal(branchFor(30,"Sesh","!!!"),"montymi/sesh/30/change");
 assert.equal(branchFor(60,"Styx","Controller broker ingress"),"montymi/styx/60/controller-broker-ingress");
 assert.equal(branchFor(7,"  My Project / 2026!  ","t"),"montymi/my-project-2026/7/t");
 assert.match(branchFor(30,"Sesh","x".repeat(200)),/^montymi\/sesh\/30\/x{40}$/);
 for(const [id,session,title] of [[0,"S","t"],[-1,"S","t"],[1.5,"S","t"],["30","S","t"],[30,"S",""],[30,"S","   "],[30,"S",undefined],[30,"S",7],[30,"","t"],[30,"   ","t"],[30,undefined,"t"]])assert.throws(()=>branchFor(id,session,title),/branch binding refused/);
});
test("writer refuses a missing title before any GitHub call",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],fetcher});
 await assert.rejects(write({...args,title:""}),/branch binding refused/);
 assert.equal(calls.length,0);
});
test("the writer is repository-agnostic: any policy repo, its own default branch, its own session in the branch name",async()=>{
 const {calls,fetcher}=gitMock(false,"montymi/rusty","master"),write=githubWriter({token:"write",readToken:"read",repo:"montymi/rusty",files:["a.py"],fetcher});
 const a={...args,repo:{name:"montymi/rusty",commit},claim:{...args.claim,id:61},session:"Styx",title:"Broker ingress"};
 assert.equal(await write(a),"https://github.com/montymi/rusty/pull/7");
 const ref=calls.find(c=>c.path==="/git/refs"),pr=calls.find(c=>c.path==="/pulls");
 assert.equal(ref.body.ref,"refs/heads/montymi/styx/61/broker-ingress");
 assert.equal([pr.body.base,pr.body.head,pr.body.title].join("|"),"master|montymi/styx/61/broker-ingress|Broker ingress");
 // a repo the policy does not name cannot even construct a writer, and a writer refuses another repo's binding
 for(const repo of ["evil/rusty","montymi/a/b","montymi/..","",undefined])assert.throws(()=>githubWriter({token:"write",readToken:"read",repo,files:["a.py"],fetcher}));
 await assert.rejects(write({...a,repo:{name:"montymi/sesh",commit}}),/writer binding refused/);
});
test("writer refuses out-of-scope changes, stale claims and no-op replacements",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],fetcher});
 await assert.rejects(write({...args,replacements:{"other.py":"x"}}));
 await assert.rejects(write({...args,claim:{...args.claim,expires_at:new Date(0).toISOString()}}));
 assert.equal(calls.length,0);
 await assert.rejects(write({...args,replacements:{"a.py":"x=1\n"}}));
 assert.equal(calls.filter(c=>c.method==="POST").length,0);
});

test("writer creates only explicitly approved absent files and refuses overwrite",async()=>{
 const {calls,fetcher}=gitMock(true),write=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],newFiles:["migration.py"],fetcher});
 await assert.rejects(write({...args,replacements:{"unknown.py":"x"}}));
 assert.equal(calls.length,0);
 assert.equal(await write({...args,replacements:{"migration.py":"x=2\n"}}),"https://github.com/montymi/sesh/pull/7");
 const other=gitMock(),bad=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["other.py"],newFiles:["a.py"],fetcher:other.fetcher});
 await assert.rejects(bad(args),/already exists/);
 assert.equal(other.calls.filter(c=>c.method==="POST").length,0);
 assert.throws(()=>githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",files:["a.py"],newFiles:["a.py"],fetcher}));
});

test("a dropped connection while waiting for the worker does not end the run, and a real failure says what kind",async()=>{
 const done={exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{}})};
 let tries=0;
 const flaky={wait:async()=>{if(++tries<3)throw Object.assign(Error("fetch failed"),{code:"ECONNRESET"});return done}};
 assert.equal(await waitForWorker(flaky,{backoff:0,wait:async()=>{}}),done);
 assert.equal(tries,3);
 const dead={wait:async()=>{throw Object.assign(Error("socket hang up"),{code:"ECONNRESET"})}};
 await assert.rejects(waitForWorker(dead,{retries:2,backoff:0,wait:async()=>{}}),/socket hang up/);
 assert.equal(await waitForWorker(done),done);          // an already finished command is not waited for
 assert.deepEqual(["timeout","connection","provider_error","provider_refused","unknown"],[
  transportDetail(Object.assign(Error("x"),{name:"TimeoutError"})),transportDetail(Error("fetch failed")),
  transportDetail({status:502}),transportDetail({response:{status:403}}),transportDetail(Error("odd"))]);
});
test("the worker is started detached, and a transport failure is a fixed code and detail with no provider text",async()=>{
 const adapter=vercelWorker({Sandbox:{create:async()=>{}},token:"t",teamId:"t",projectId:"p",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"x"});
 let command;
 const vm={writeFiles:async()=>{},runCommand:async c=>{command=c;return {exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{}})}}};
 await adapter.launch(vm,{config,token:"f".repeat(64)});
 assert.equal(command.detached,true);
 const broken={writeFiles:async()=>{},runCommand:async()=>{throw Object.assign(Error("secret-looking provider text"),{name:"TimeoutError"})}};
 const e=await adapter.launch(broken,{config,token:"f".repeat(64)}).catch(x=>x);
 assert.deepEqual([e.code,e.detail],["worker_failed","timeout"]);
 assert.ok(!String(e.message).includes("secret"));
});

test("wrapper emits only exact allowlisted transport labels on exit 7",()=>{
 const dir=mkdtempSync(join(tmpdir(),"wrap-"));
 try{
  for(const [value,code,expected] of [["RemoteProtocolError",7,"RemoteProtocolError"],["ArbitraryAlphabeticCanary",7,""],["RemoteProtocolError: extra",7,""],["RemoteProtocolError\nextra",7,""],["RemoteProtocolError",8,""],["RemoteProtocolError ",7,""]]){
   writeFileSync(join(dir,"symphony-envelope.json"),"{}");
   writeFileSync(join(dir,"symphony-worker.py"),"import sys\nprint("+JSON.stringify(value)+")\nsys.exit("+code+")\n");
   const r=spawnSync("python3",["-I","-c",workerWrapper],{cwd:dir,encoding:"utf8"});
   assert.deepEqual([r.status,r.stdout],[code,expected]);
  }
  writeFileSync(join(dir,"symphony-envelope.json"),"{}");
  writeFileSync(join(dir,"symphony-worker.py"),"print('{\"ok\":1}')\n");
  const ok=spawnSync("python3",["-I","-c",workerWrapper],{cwd:dir,encoding:"utf8"});
  assert.deepEqual([ok.status,ok.stdout.trim()],[0,'{"ok":1}']);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("controller rejects arbitrary stdout and non-transport exits",async()=>{
 const adapter=vercelWorker({Sandbox:{create:async()=>{}},token:"t",teamId:"t",projectId:"p",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"x"});
 const vm=(exitCode,out)=>({writeFiles:async()=>{},runCommand:async()=>({exitCode,stdout:async()=>out,stderr:async()=>""})});
 const e=await adapter.launch(vm(7,"RemoteProtocolError"),{config,token:"f".repeat(64)}).catch(x=>x);
 assert.deepEqual([e.code,e.detail],["worker_broker_unreachable","remoteprotocolerror"]);
 for(const [exit,out] of [[7,"ArbitraryAlphabeticCanary"],[7,"RemoteProtocolError\n"],[7,"RemoteProtocolError: extra"],[8,"RemoteProtocolError"]]){
  const bad=await adapter.launch(vm(exit,out),{config,token:"f".repeat(64)}).catch(x=>x);
  assert.equal(bad.detail,undefined);
 }
});
