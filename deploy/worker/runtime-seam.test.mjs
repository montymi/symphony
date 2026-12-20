import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {SeamError} from "./dispatch-seams.mjs";
import {createRuntimeSeam,parseRuntime,hasRuntimeEnv,RUNTIME_ENV_KEYS} from "./runtime-seam.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";

import {passingReceipt} from "./test-support/validation.mjs";
import {gitMock,memoryJournal,commit} from "./test-support/github.mjs";
const run="sesh-"+"a".repeat(64),broker="https://symphony.montymi.com";
const good={SYMPHONY_RUNTIME_VERCEL_TOKEN:"vercel-secret-token",SYMPHONY_RUNTIME_VERCEL_TEAM_ID:"team_1",SYMPHONY_RUNTIME_VERCEL_PROJECT_ID:"prj_1",SYMPHONY_RUNTIME_SNAPSHOT_ID:"snap_abc",
 SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN:"github-write-token",SYMPHONY_RUNTIME_GITHUB_READ_TOKEN:"github-read-token",
 SYMPHONY_RUNTIME_BROKER_MODELS:"subconscious/deepseek-v4.1-flash-marathon",SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS:"2048",SYMPHONY_RUNTIME_TOTAL_UNITS:"200000",SYMPHONY_RUNTIME_READS:"40",SYMPHONY_RUNTIME_CALLS:"20",SYMPHONY_RUNTIME_SPEND_MICRODOLLARS:"500000"};
const scope=Object.freeze({repo:{name:"montymi/sesh",commit},files:["a.py"],newFiles:["n.py"],fileScopeHash:"x"});
const refuses=env=>assert.throws(()=>parseRuntime(env),e=>e instanceof SeamError&&e.code==="invalid_runtime_config");

test("strict all-or-none parsing: every key required, no defaults",()=>{
 const c=parseRuntime(good);
 assert.equal(c.spend,500000);assert.deepEqual(c.limits.models,["subconscious/deepseek-v4.1-flash-marathon"]);assert.ok(Object.isFrozen(c.limits));
 for(const k of RUNTIME_ENV_KEYS){const e={...good};delete e[k];refuses(e);}
 refuses(undefined);refuses(null);
 const bad=(k,v)=>refuses({...good,[k]:v});
 // the broker origin is policy now; a leftover env copy refuses startup so it can never disagree with the policy
 bad("SYMPHONY_RUNTIME_BROKER_URL",broker);bad("SYMPHONY_RUNTIME_BROKER_URL","https://example.org");
 assert.equal(hasRuntimeEnv({SYMPHONY_RUNTIME_BROKER_URL:broker}),true);
 bad("SYMPHONY_RUNTIME_SNAPSHOT_ID","abc");bad("SYMPHONY_RUNTIME_VERCEL_TEAM_ID","a b");bad("SYMPHONY_RUNTIME_VERCEL_PROJECT_ID","");
 bad("SYMPHONY_RUNTIME_VERCEL_TOKEN","short");bad("SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN",good.SYMPHONY_RUNTIME_GITHUB_READ_TOKEN);
 bad("SYMPHONY_RUNTIME_GITHUB_READ_TOKEN",good.SYMPHONY_RUNTIME_VERCEL_TOKEN);bad("SYMPHONY_RUNTIME_GITHUB_WRITE_TOKEN",5);
 bad("SYMPHONY_RUNTIME_BROKER_MODELS","a,a");bad("SYMPHONY_RUNTIME_BROKER_MODELS","a b");bad("SYMPHONY_RUNTIME_BROKER_MODELS","a,b,c,d,e");bad("SYMPHONY_RUNTIME_BROKER_MODELS",1);
 for(const k of ["MAX_OUTPUT_TOKENS","TOTAL_UNITS","READS","CALLS","SPEND_MICRODOLLARS"])for(const v of ["0","-1","01","1.5","1e3","x","99999999999999",5])bad("SYMPHONY_RUNTIME_"+k,v);
 bad("SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS","131073");bad("SYMPHONY_RUNTIME_SPEND_MICRODOLLARS","100000001");
 bad("SYMPHONY_RUNTIME_TOTAL_UNITS","1000000001");   // the ceiling is a billion; the spend limit is what really bounds a run
 assert.equal(parseRuntime({...good,SYMPHONY_RUNTIME_TOTAL_UNITS:"1000000000"}).limits.totalUnits,1000000000);
 assert.equal(parseRuntime({...good,SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS:"32768",SYMPHONY_RUNTIME_SPEND_MICRODOLLARS:"10000000"}).spend,10000000);
 assert.equal(hasRuntimeEnv({}),false);assert.equal(hasRuntimeEnv(undefined),false);assert.equal(hasRuntimeEnv({SYMPHONY_RUNTIME_SPEND_MICRODOLLARS:"1"}),true);
});

const fakeGit=()=>gitMock({read:"github-read-token",write:"github-write-token"});
const claim={service:"symphony",id:30,claim_id:5,text_hash:"sha256:"+"a".repeat(64),ready_revision:1,expires_at:new Date(Date.now()+120000).toISOString()};

test("build composes vercel launcher, scoped writer, broker, limits and spend; secrets stay out of the sandbox",async()=>{
 let created,files;
 const vm={writeFiles:async f=>{files=f},runCommand:async()=>({exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{"a.py":"x=2\n"}})})};
 const git=fakeGit();
 const ambient={STYX_JWT:"styx-jwt-secret",GITHUB_TOKEN:"ambient-gh",SYMPHONY_BRIDGE_SECRET:"bridge-secret"};
 const seam=createRuntimeSeam({env:{...good,...ambient},loadSandbox:async()=>({create:async o=>{created=o;return vm}}),fetcher:git.fetcher});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 const rt=await seam.build(scope);
 assert.equal(rt.broker,broker);assert.equal(rt.spend,500000);assert.deepEqual(rt.limits.models,["subconscious/deepseek-v4.1-flash-marathon"]);
 assert.deepEqual(Object.keys(rt).sort(),["broker","create","launch","limits","preparePR","readSource","spend","verifyPR","verifyParent","writePR"]);
 assert.equal(await rt.create({name:run,timeout:60000}),vm);
 assert.equal(created.source.snapshotId,"snap_abc");assert.deepEqual(created.networkPolicy,{allow:["symphony.montymi.com"]});assert.equal(created.token,"vercel-secret-token");
 const config={broker,run,repo:"montymi/sesh",commit,task:"t",files:["a.py"],newFiles:["n.py"]};
 assert.equal((await rt.launch(vm,{config,token:"f".repeat(64)})).run,run);
 const written=JSON.stringify(files.map(f=>f.content.toString()));
 for(const s of ["vercel-secret-token","github-write-token","github-read-token",...Object.values(ambient)])assert.ok(!written.includes(s),"secret leaked: "+s);
 const graph={...config,architecture:"snapshot",contextVerbs:["query","decisions"]};
 await rt.launch(vm,{config:graph,token:"f".repeat(64)});
 assert.deepEqual(JSON.parse(files[1].content).config.contextVerbs,graph.contextVerbs);
 for(const contextVerbs of [[],["query","query"],["tickets"],"query",null])
  await assert.rejects(rt.launch(vm,{config:{...graph,contextVerbs},token:"f".repeat(64)}),/outside admitted scope/);
 await assert.rejects(rt.launch(vm,{config:{...config,contextVerbs:["query"]},token:"f".repeat(64)}),/outside admitted scope/);
 // launch refuses extra keys, other repo/commit, out-of-scope files
  // the operator's output limit is the one extra key the controller may add
 await rt.launch(vm,{config:{...config,maxOutputTokens:32768},token:"f".repeat(64)});
 for(const bad of [{...config,readMode:"repository"},{...config,files:["n.py"]},{...config,newFiles:[]},{...config,newFiles:["other.py"]},{...config,newFiles:["a.py"]},{...config,extra:1},{...config,repo:"x/y"},{...config,commit:"1".repeat(40)},{...config,files:["other.py"]},{...config,files:"a.py"},null])
  await assert.rejects(rt.launch(vm,{config:bad,token:"f".repeat(64)}),/outside admitted scope/);
 await assert.rejects(rt.launch(vm),/outside admitted scope/);
 const args={repo:scope.repo,claim,run,journal:memoryJournal(),title:"Approved ticket edit",session:"Sesh",replacements:{"a.py":"x=2\n"}};
 args.prepared=await rt.preparePR(args);args.validation=passingReceipt(args.prepared);
 assert.equal(await rt.writePR(args),"https://github.com/montymi/sesh/pull/7");
 assert.ok(git.calls.filter(c=>c.method==="GET"&&!c.path.startsWith("/pulls")).every(c=>c.auth==="Bearer github-read-token"),"source reads use the read credential")
 assert.ok(git.calls.filter(c=>c.path.startsWith("/pulls")).every(c=>c.auth==="Bearer github-write-token"),"pull requests, read or written, use the write credential");
 assert.ok(git.calls.filter(c=>c.method==="POST").every(c=>c.auth==="Bearer github-write-token"));
});
test("readSource reads only an admitted existing file at the pinned commit, with the read token",async()=>{
 const git=fakeGit(),seam=createRuntimeSeam({env:good,loadSandbox:async()=>({create(){}}),fetcher:git.fetcher}),rt=await seam.build(scope);
 assert.equal(await rt.readSource("a.py"),"x=1\n");
 assert.ok(git.calls.length>0&&git.calls.every(c=>c.method==="GET"&&c.auth==="Bearer github-read-token"));
 const before=git.calls.length;
 for(const bad of ["other.py","../a.py","a.py/","",undefined,null,{}])await assert.rejects(rt.readSource(bad),/outside admitted scope/);
 assert.equal(git.calls.length,before);   // refused before any GitHub call
 // an admitted NEW file is not something to read: there is nothing at the pinned commit
 const withNew=await seam.build({...scope,newFiles:["n.py"]});
 await assert.rejects(withNew.readSource("n.py"),/outside admitted scope/);
});
test("delivery recovery verifies the saved PR without loading or creating a sandbox",async()=>{
 const git=fakeGit(),seam=createRuntimeSeam({env:good,loadSandbox:async()=>({create(){}}),fetcher:git.fetcher});
 const rt=await seam.build(scope),journal=memoryJournal();
 const args={repo:scope.repo,claim,run,title:"Approved ticket edit",session:"Sesh",replacements:{"a.py":"x=2\n"},journal};
 args.prepared=await rt.preparePR(args);args.validation=passingReceipt(args.prepared);
 const pr=await rt.writePR(args);
 const recovery=createRuntimeSeam({env:good,fetcher:git.fetcher,loadSandbox:async()=>assert.fail("recovery loaded sandbox SDK")});
 const before=git.calls.length;
 assert.equal(await recovery.recoverDelivery({...journal.plan,payload:null},journal,{allowCreate:false}),pr);
 assert.ok(git.calls.slice(before).every(c=>c.method==="GET"));
});
test("writePR rejects writes outside the admitted scope before any GitHub call",async()=>{
 const git=fakeGit(),seam=createRuntimeSeam({env:good,loadSandbox:async()=>({create(){}}),fetcher:git.fetcher}),rt=await seam.build(scope);
 const ok={repo:scope.repo,claim,run,replacements:{"a.py":"x=2\n"}};
 for(const bad of [{...ok,replacements:{"other.py":"x"}},{...ok,replacements:{"a.py":"x","other.py":"y"}},{...ok,repo:{name:"montymi/sesh",commit:"1".repeat(40)}},{...ok,repo:{name:"montymi/other",commit}},{...ok,replacements:[]},{...ok,replacements:null},undefined])
  await assert.rejects(rt.writePR(bad),/outside admitted scope/);
 assert.equal(git.calls.length,0);
 // a path outside the scope the writer was built with stays refused even if a later scope would allow it
 const other=await seam.build({...scope,files:["z.py"],newFiles:[]});
 await assert.rejects(other.writePR(ok),/outside admitted scope/);
});
test("build refuses bad scope and an unavailable SDK; env is snapshotted",async()=>{
 const env={...good},seam=createRuntimeSeam({env,loadSandbox:async()=>{throw Error("sdk missing")}});
 for(const s of [undefined,{},{...scope,repo:{name:"x/y",commit}},{...scope,repo:{name:"montymi/sesh",commit:"zz"}},{...scope,files:"a.py"},{...scope,newFiles:null}])
  await assert.rejects(seam.build(s),{code:"runtime_scope_invalid"});
 await assert.rejects(seam.build(scope),/sdk missing/);
 env.SYMPHONY_RUNTIME_SPEND_MICRODOLLARS="1";
 assert.equal(parseRuntime(good).spend,500000);
 assert.throws(()=>createRuntimeSeam({env:{}}),{code:"invalid_runtime_config"});
 if(process.env.SYMPHONY_EXPECT_SDK==="1"){
  // The image installs the pinned SDK. Never call it with the fake test credentials: only prove it loads.
  assert.equal(typeof (await loadSandbox())?.create,"function");
 }else{
  const real=createRuntimeSeam({env:good});
  await assert.rejects(real.build(scope)); // the pinned SDK is not installed here: fail closed
  await assert.rejects(loadSandbox());
 }
});

test("discovery launch requires the exact signed mode and both exact write lists",async()=>{
 const seam=createRuntimeSeam({env:good,loadSandbox:async()=>({create(){}})});
 const rt=await seam.build({...scope,readMode:"repository"});
 const vm={writeFiles:async()=>{},runCommand:async()=>({exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{"a.py":"x=2\n"}})})};
 const config={broker,run,repo:"montymi/sesh",commit,task:"t",files:["a.py"],newFiles:["n.py"],readMode:"repository"};
 assert.equal((await rt.launch(vm,{config,token:"f".repeat(64)})).run,run);
 for(const bad of [{...config,readMode:undefined},{...config,files:["n.py"],newFiles:["a.py"]},{...config,files:["a.py","discovered.py"]},{...config,newFiles:["n.py","discovered.py"]}])
  await assert.rejects(rt.launch(vm,{config:bad,token:"f".repeat(64)}),/outside admitted scope/);
});
