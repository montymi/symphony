import test from "node:test";
import assert from "node:assert/strict";
import {vercelWorker} from "./vercel-launcher.mjs";
import {githubWriter,branchFor} from "./github-writer.mjs";

const run="sesh-"+"a".repeat(64), commit="b".repeat(40), tree="c".repeat(40), blob="d".repeat(40);
const broker="https://symphony.montymi.com";
const config={broker,run,repo:"montymi/sesh",commit,task:"Edit a.py",files:["a.py"]};
const args={repo:{name:config.repo,commit},claim:{service:"symphony",id:30,ready_revision:1,expires_at:new Date(Date.now()+120000).toISOString()},run,title:"Expose authorized ticket editing!",replacements:{"a.py":"x=2\n"}};

test("launcher supplies only the run credential to the worker, and restricts egress",async()=>{
 let createOptions, files, command;
 const vm={writeFiles:async f=>{files=f},runCommand:async c=>{command=c;return {exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{"a.py":"x=2\n"}})}}};
 const adapter=vercelWorker({Sandbox:{create:async opts=>{createOptions=opts;return vm}},token:"control-plane-secret",teamId:"team",projectId:"project",snapshotId:"snap_test",workerSource:"print('worker')"});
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
});
test("launcher rejects failed or oversized worker output",async()=>{
 const adapter=vercelWorker({Sandbox:{create:async()=>{}},token:"t",teamId:"t",projectId:"p",snapshotId:"snap_test",workerSource:"x"});
 const vm={writeFiles:async()=>{},runCommand:async()=>({exitCode:1,stdout:async()=>""})};
 await assert.rejects(adapter.launch(vm,{config,token:"f".repeat(64)}));
 vm.runCommand=async()=>({exitCode:0,stdout:async()=>"x".repeat(65537)});
 await assert.rejects(adapter.launch(vm,{config,token:"f".repeat(64)}));
});
function gitMock(newFile=false){
 const calls=[], root="https://api.github.com/repos/montymi/sesh", proposed="e".repeat(40), head="f".repeat(40);
 const fetcher=async(url,opts)=>{
  assert.ok(url.startsWith(root)); const path=url.slice(root.length),method=opts.method??"GET";
  assert.equal(opts.headers.Authorization,method==="GET"?"Bearer read":"Bearer write");
  const body=opts.body?JSON.parse(opts.body):undefined;calls.push({path,method,body});
  let data;
  if(path==="/git/ref/heads/main")data={object:{sha:commit}};
  else if(path==="/git/commits/"+commit)data={sha:commit,tree:{sha:tree}};
  else if(path==="/git/trees/"+tree)data={sha:tree,truncated:false,tree:[{path:"a.py",mode:"100644",type:"blob",sha:blob,size:4}]};
  else if(path==="/git/blobs/"+blob)data={sha:blob,size:4,encoding:"base64",content:Buffer.from("x=1\n").toString("base64")};
  else if(path==="/git/trees"&&method==="POST"){assert.deepEqual(body,{base_tree:tree,tree:[{path:newFile?"migration.py":"a.py",mode:"100644",type:"blob",content:"x=2\n"}]});data={sha:proposed};}
  else if(path==="/git/commits"&&method==="POST"){assert.deepEqual(body.parents,[commit]);data={sha:head};}
  else if(path==="/git/refs"&&method==="POST"){assert.equal(body.ref,"refs/heads/montymi/sesh/30/expose-authorized-ticket-editing");data={ref:body.ref,object:{sha:head}};}
  else if(path==="/pulls"&&method==="POST")data={number:7,html_url:"https://github.com/montymi/sesh/pull/7",head:{sha:head},base:{ref:"main"}};
  else throw Error("unexpected "+path);
  return new Response(JSON.stringify(data));
 };
 return {calls,fetcher};
}
test("writer creates branch and PR with separate controller credentials",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",files:["a.py"],fetcher});
 assert.equal(await write(args),"https://github.com/montymi/sesh/pull/7");
 assert.deepEqual(calls.filter(c=>c.method==="POST").map(c=>c.path),["/git/trees","/git/commits","/git/refs","/pulls"]);
});
test("branch is montymi/sesh/<ticket>/<slug> from the approved title, or refused",()=>{
 assert.equal(branchFor(30,"Expose authorized ticket editing!"),"montymi/sesh/30/expose-authorized-ticket-editing");
 assert.equal(branchFor(30,"  ../../Évil; rm -rf /  "),"montymi/sesh/30/evil-rm-rf");
 assert.equal(branchFor(30,"!!!"),"montymi/sesh/30/change");
 assert.match(branchFor(30,"x".repeat(200)),/^montymi\/sesh\/30\/x{40}$/);
 for(const [id,title] of [[0,"t"],[-1,"t"],[1.5,"t"],["30","t"],[30,""],[30,"   "],[30,undefined],[30,7]])assert.throws(()=>branchFor(id,title),/branch binding refused/);
});
test("writer refuses a missing title before any GitHub call",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",files:["a.py"],fetcher});
 await assert.rejects(write({...args,title:""}),/branch binding refused/);
 assert.equal(calls.length,0);
});
test("writer refuses out-of-scope changes, stale claims and no-op replacements",async()=>{
 const {calls,fetcher}=gitMock(),write=githubWriter({token:"write",readToken:"read",files:["a.py"],fetcher});
 await assert.rejects(write({...args,replacements:{"other.py":"x"}}));
 await assert.rejects(write({...args,claim:{...args.claim,expires_at:new Date(0).toISOString()}}));
 assert.equal(calls.length,0);
 await assert.rejects(write({...args,replacements:{"a.py":"x=1\n"}}));
 assert.equal(calls.filter(c=>c.method==="POST").length,0);
});

test("writer creates only explicitly approved absent files and refuses overwrite",async()=>{
 const {calls,fetcher}=gitMock(true),write=githubWriter({token:"write",readToken:"read",files:["a.py"],newFiles:["migration.py"],fetcher});
 await assert.rejects(write({...args,replacements:{"unknown.py":"x"}}));
 assert.equal(calls.length,0);
 assert.equal(await write({...args,replacements:{"migration.py":"x=2\n"}}),"https://github.com/montymi/sesh/pull/7");
 const other=gitMock(),bad=githubWriter({token:"write",readToken:"read",files:["other.py"],newFiles:["a.py"],fetcher:other.fetcher});
 await assert.rejects(bad(args),/already exists/);
 assert.equal(other.calls.filter(c=>c.method==="POST").length,0);
 assert.throws(()=>githubWriter({token:"write",readToken:"read",files:["a.py"],newFiles:["a.py"],fetcher}));
});
