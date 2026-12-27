import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {SeamError} from "./dispatch-seams.mjs";
import {validatorPreflight,createValidationSeam,parseValidation,hasValidationEnv,VALIDATION_ENV_KEYS,scrubOutput} from "./validation-seam.mjs";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {fakePlan} from "./test-support/validation.mjs";
import {commitId} from "./git-objects.mjs";
import {validateReceipt} from "./validation-receipt.mjs";
import {testCycle} from "./contract.mjs";
import {TEST_POLICY_DOC,TEST_POLICY} from "./test-policy.mjs";

const commit="b".repeat(40);
const good={SYMPHONY_VALIDATION_VERCEL_TOKEN:"validation-vercel-token",SYMPHONY_VALIDATION_VERCEL_TEAM_ID:"team_1",SYMPHONY_VALIDATION_VERCEL_PROJECT_ID:"prj_2"};
const args={repo:{name:"montymi/sesh",commit},claim:{id:30,ready_revision:1,claim_id:5,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(Date.now()+120000).toISOString()},run:"sesh-"+"a".repeat(64),replacements:{"backend/styx/x.py":"x=1\n"}};
args.plan=fakePlan(args);
const refusesCfg=env=>assert.throws(()=>parseValidation(env),e=>e instanceof SeamError&&e.code==="invalid_validation_config");
const code=c=>e=>e instanceof SeamError&&e.code===c;
const withPolicy=async(mutate,fn)=>{const d=JSON.parse(JSON.stringify(TEST_POLICY_DOC));mutate(d);configurePolicy(parsePolicy(d));try{await fn();}finally{configurePolicy(TEST_POLICY);}};

function fakeSandbox(over={}){
 const log={commands:[],files:[],created:null,stopped:0,reads:0};
 let head=commit,tree=args.plan.baseTree;
 const result=(cmd,a,cwd)=>{
  const override=over.resultAt?over.resultAt(cmd,a,cwd):over.result?.(cmd,a);if(override)return override;
  let text="";
  if(cmd==="git"&&a[0]==="rev-parse")text=a[1]==="--show-toplevel"?cwd:a[1]==="HEAD"?head:tree;
  if(cmd==="git"&&a[0]==="write-tree")text=args.plan.tree;
  if(cmd==="env")text=args.plan.head;
  if(cmd==="git"&&a[0]==="checkout"){head=a.at(-1);tree=args.plan.tree;}
  return {exitCode:0,stdout:async()=>text,stderr:async()=>""};
 };
 const vm={
  writeFiles:async f=>{log.files.push(f)},
  runCommand:async c=>{log.commands.push(c);return result(c.cmd,c.args,c.cwd)},
  currentSession:()=>({sessionId:over.resume&&log.commands.length?"sbx_resumed":"sbx_validator"}),
  listSessions:async opts=>{log.reads++;return over.list?.(opts,log.reads)??{sessions:[]};},
  stop:async opts=>{
   log.stopped++;
   if(over.stopFails)throw Error("stop");
   return over.stop?over.stop(opts):{id:"sbx_validator",status:over.status??"stopped"};
  }};
 return {log,load:async()=>({create:async o=>{log.created=o;if(over.createFails)throw Object.assign(Error("create https://x:secret@host"),over.createError??{});return vm}})};
}
const seamFor=(sb,env=good)=>createValidationSeam({env,loadSandbox:sb.load});

test("config holds only credentials; checks and hosts are policy, and a leftover copy refuses startup",()=>{
 const c=parseValidation(good);
 assert.deepEqual(Object.keys(c).sort(),["gitToken","projectId","teamId","token"]);assert.equal(c.gitToken,undefined);
 for(const k of VALIDATION_ENV_KEYS.slice(0,3)){const e={...good};delete e[k];refusesCfg(e);}
 refusesCfg(undefined);
 const bad=(k,v)=>refusesCfg({...good,[k]:v});
 bad("SYMPHONY_VALIDATION_VERCEL_TOKEN","short");bad("SYMPHONY_VALIDATION_VERCEL_TEAM_ID","a b");bad("SYMPHONY_VALIDATION_VERCEL_PROJECT_ID","");
 bad("SYMPHONY_VALIDATION_GIT_READ_TOKEN","x");bad("SYMPHONY_VALIDATION_GIT_READ_TOKEN",good.SYMPHONY_VALIDATION_VERCEL_TOKEN);
 // the retired variables: any value, valid or not, so a stale copy can never silently disagree with the policy
 for(const k of ["SYMPHONY_VALIDATION_CHECKS","SYMPHONY_VALIDATION_ALLOWED_HOSTS"])for(const v of ["[]","garbage","github.com"]){bad(k,v);assert.equal(hasValidationEnv({[k]:v}),true);}
 assert.equal(parseValidation({...good,SYMPHONY_VALIDATION_GIT_READ_TOKEN:"read-only-token"}).gitToken,"read-only-token");
 assert.equal(hasValidationEnv({}),false);assert.equal(hasValidationEnv(undefined),false);
 assert.throws(()=>createValidationSeam({env:{}}),code("invalid_validation_config"));
});
test("a refinement onto a moved base is rebuilt in the sandbox with both parents, the draft's head first",async()=>{
 const prior={...args.plan.commit,parents:[commit],message:"draft\n"},draft=commitId(prior);
 const next={...args.plan.commit,parents:[draft,commit]},plan={...args.plan,target:{head:draft,commit:prior},commit:next,head:commitId(next)};
 const answer=(cmd,a)=>cmd==="git"&&a[0]==="hash-object"?{exitCode:0,stdout:async()=>draft,stderr:async()=>""}:cmd==="env"?{exitCode:0,stdout:async()=>plan.head,stderr:async()=>""}:undefined;
 const sb=fakeSandbox({result:answer});
 await createValidationSeam({env:good,loadSandbox:sb.load}).validate({...args,plan});
 const rebuild=sb.log.commands.find(c=>c.cmd==="env");
 assert.deepEqual(rebuild.args.slice(rebuild.args.indexOf("commit-tree")+2,rebuild.args.indexOf("-F")),["-p",draft,"-p",commit]);
 for(const parents of [[draft,"d".repeat(40)]]){
  const bad={...next,parents},p2={...plan,commit:bad,head:commitId(bad)};
  await assert.rejects(createValidationSeam({env:good,loadSandbox:fakeSandbox({result:answer}).load}).validate({...args,plan:p2}),code("validation_plan_mismatch"));
 }
 const single=fakeSandbox();await createValidationSeam({env:good,loadSandbox:single.load}).validate(args);
 const one=single.log.commands.find(c=>c.cmd==="env");
 assert.deepEqual(one.args.slice(one.args.indexOf("commit-tree")+2,one.args.indexOf("-F")),["-p",args.plan.commit.parents[0]]);
});

test("all checks pass: pinned commit is verified, proposal applied, the profile's checks run in order, sandbox stopped, returns a bounded receipt for base and candidate",async()=>{
 const sb=fakeSandbox(),seam=seamFor(sb,{...good,SYMPHONY_VALIDATION_GIT_READ_TOKEN:"read-only-token"});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 const receipt=await seam.validate(args);assert.equal(validateReceipt(receipt,args.plan),receipt);
 const o=sb.log.created;
 assert.deepEqual(o.source,{type:"git",url:"https://github.com/montymi/sesh.git",revision:commit,depth:1,username:"x-access-token",password:"read-only-token"});
 assert.deepEqual(o.networkPolicy,{allow:["github.com","pypi.org","files.pythonhosted.org","registry.npmjs.org"]});
 assert.equal("image" in o,false); // the default profile names no image: the platform default applies
 assert.equal(o.persistent,false);assert.deepEqual(o.ports,[]);assert.equal(o.token,"validation-vercel-token");
 assert.deepEqual(sb.log.commands.filter(c=>c.cmd==="python3").map(c=>c.args[0]),["-m","manage.py","-m","manage.py"]);
 assert.deepEqual(sb.log.files[0].map(f=>[f.path,f.content.toString()]),[["/vercel/sesh/backend/styx/x.py","x=1\n"]]);
 assert.equal(sb.log.stopped,1);
 assert.equal(JSON.stringify(sb.log.commands.map(c=>({cmd:c.cmd,args:c.args,cwd:c.cwd}))).includes("read-only-token"),false);
 const anon=fakeSandbox();await seamFor(anon).validate(args);
 assert.deepEqual(Object.keys(anon.log.created.source),["type","url","revision","depth"]);
});
test("a round with skipBase proves only the candidate: base checks stay not_run and the receipt cannot certify delivery",async()=>{
 const sb=fakeSandbox(),receipt=await seamFor(sb).validate({...args,skipBase:true});
 assert.deepEqual(sb.log.commands.filter(c=>c.cmd==="python3").map(c=>c.args[0]),["-m","manage.py"]);
 assert.ok(receipt.checks.filter(c=>c.on==="base").every(c=>c.outcome==="not_run"&&c.commit===null));
 assert.ok(receipt.checks.filter(c=>c.on==="candidate").every(c=>c.outcome==="passed"));
 assert.equal(validateReceipt(receipt,args.plan,{candidateOnly:true}),receipt);
 assert.throws(()=>validateReceipt(receipt,args.plan),e=>e.code==="validation_check_failed");
 assert.equal(sb.log.stopped,1);
});

test("any policy language runs its exact configured checks on both commits",async()=>{
 const input={...args,repo:{name:"montymi/rusty",commit},claim:{...args.claim,id:61},replacements:{"src/lib.rs":"fn main(){}\n"}};
 input.plan=fakePlan(input);
 const sb=fakeSandbox({result:c=>c==="env"?{exitCode:0,stdout:async()=>input.plan.head,stderr:async()=>""}:undefined});
 const receipt=await seamFor(sb).validate(input);validateReceipt(receipt,input.plan);
 assert.equal(sb.log.created.image,"vercel/sandbox/universal");
 assert.deepEqual(sb.log.created.networkPolicy,{allow:["github.com","crates.io","static.crates.io","index.crates.io"]});
 assert.equal(sb.log.commands.filter(c=>c.cmd==="cargo").length,2);
});
test("the exit code decides a pass: a noisy passing check passes, a noisy failing one says what flooded it",async()=>{
 const warning="Warning: An update to Ticket inside a test was not wrapped in act(...).\n".repeat(20000);
 const noisy=exitCode=>fakeSandbox({result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode,stdout:async()=>"",stderr:async()=>warning+"Tests: 1 failed\nTOKEN=hunter2secret\n"}:undefined});
 const quiet=await seamFor(noisy(0)).validate(args);
 assert.equal(validateReceipt(quiet,args.plan),quiet);
 const failures=[],receipt=await seamFor(noisy(1)).validate({...args,onFailure:f=>failures.push(f)});
 assert.equal(receipt.checks[0].outcome,"output_limit");
 assert.throws(()=>validateReceipt(receipt,args.plan));
 const [{output,assertionIds}]=failures;
 assert.equal(assertionIds,undefined);
 assert.match(output,/^The check exited with code 1 and printed 1\d{6} bytes; only 1048576 are kept/);
 assert.match(output,/Most repeated lines:\n  \d+x Warning: An update to Ticket inside a test was not wrapped in act\(\.\.\.\)\./);
 assert.match(output,/Tests: 1 failed\nTOKEN=\*\*\*/);
 assert.ok(!output.includes("hunter2secret")&&Buffer.byteLength(output)<12000);
 assert.ok(!JSON.stringify(receipt).includes("act("));
});
test("any failing, timing-out, truncated or throwing check refuses and still stops the sandbox",async()=>{
 const cases={
  nonzero:[{result:(c,a)=>c==="python3"&&a[0]==="manage.py"?{exitCode:1,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  nonzero_first:[{result:c=>c==="git"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  mismatch:[{result:c=>c==="git"?{exitCode:0,stdout:async()=>"1".repeat(40),stderr:async()=>""}:undefined},"validation_commit_mismatch"],
  bigout:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:1,stdout:async()=>"x".repeat(1048577),stderr:async()=>""}:undefined},"validation_output_truncated"],
  bigerr:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:1,stdout:async()=>"",stderr:async()=>"x".repeat(1048577)}:undefined},"validation_output_truncated"],
  nonstring:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:0,stdout:async()=>null,stderr:async()=>""}:undefined},"validation_output_truncated"],
  thrown:[{result:(c,a)=>{if(c==="python3"&&a[0]==="-m")throw Error("boom")}},"validation_failed"],
  createFails:[{createFails:true},"validation_failed"],
  stopFails:[{stopFails:true},"validation_cleanup_failed"]};
 for(const [name,[over,expect]] of Object.entries(cases)){
  const sb=fakeSandbox(over);
  if(["nonzero","bigout","bigerr","nonstring","thrown"].includes(name)){
   const receipt=await seamFor(sb).validate(args);validateReceipt(receipt,args.plan,{requirePassed:false});
   assert.throws(()=>validateReceipt(receipt,args.plan));assert.ok(receipt.checks.some(c=>c.outcome!=="passed"));
   assert.ok(!JSON.stringify(receipt).includes("boom"));
  }else await assert.rejects(seamFor(sb).validate(args),code(expect),name);
  if(name!=="createFails")assert.equal(sb.log.stopped,1,name);
 }
 // after a failed check later checks do not run
 const sb=fakeSandbox({result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 const receipt=await seamFor(sb).validate(args);assert.equal(receipt.checks[0].outcome,"failed");
 assert.equal(sb.log.commands.filter(c=>c.cmd==="python3").length,1);
 // stop failing after an earlier failure keeps the original failure code
 const both=fakeSandbox({stopFails:true,result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 const failed=await seamFor(both).validate(args);assert.equal(failed.cleanup,"unconfirmed");assert.throws(()=>validateReceipt(failed,args.plan));
});
test("a setup failure names the stage it stopped at, and nothing else",async()=>{
 const create=await seamFor(fakeSandbox({createFails:true})).validate(args).catch(e=>e);
 assert.equal(create.code,"validation_failed");assert.equal(create.detail,"create");
 const stop=await seamFor(fakeSandbox({stopFails:true})).validate(args).catch(e=>e);
 assert.ok(!stop.detail||/^[a-z_]{1,24}$/.test(stop.detail));
 // a commit mismatch before any check carries the stage too, in the fixed alphabet the controller keeps
 const mismatch=await seamFor(fakeSandbox({result:c=>c==="git"?{exitCode:0,stdout:async()=>"1".repeat(40),stderr:async()=>""}:undefined})).validate(args).catch(e=>e);
 assert.equal(mismatch.code,"validation_commit_mismatch");assert.match(mismatch.detail,/^[a-z_]{1,24}$/);
});
test("an SDK without create() refuses",async()=>{
 await assert.rejects(createValidationSeam({env:good,loadSandbox:async()=>({})}).validate(args),code("validation_sandbox_unavailable"));
});
test("timeouts refuse even when the SDK ignores the abort signal",async()=>{
 await withPolicy(d=>{d.profiles.default.checks=[{name:"slow",cwd:".",cmd:"node",args:["x"],timeoutMs:1000}];},async()=>{
  const hang={result:c=>c==="node"?{exitCode:0,stdout:()=>new Promise(()=>{}),stderr:async()=>""}:undefined};
  const sb=fakeSandbox(hang);
  const receipt=await seamFor(sb).validate(args);assert.equal(receipt.checks[0].outcome,"timeout");assert.equal(sb.log.stopped,1);
  const cmd=sb.log.commands.at(-1);assert.ok(cmd.signal instanceof AbortSignal);assert.equal(cmd.cwd,"/vercel/sesh");
  const hang2=fakeSandbox({result:c=>c==="node"?new Promise(()=>{}):undefined});
  assert.equal((await seamFor(hang2).validate(args)).checks[0].outcome,"timeout");
 });
});
test("bad bindings or proposals are refused before any sandbox exists; ticket/worker input cannot alter checks",async()=>{
 const sb=fakeSandbox(),seam=seamFor(sb);
 // a repository the policy does not name has no profile, so no checks and no sandbox: refused, never passed
 const bad=[{...args,repo:{name:"x/y",commit}},{...args,repo:{name:"evil/sesh",commit}},{...args,repo:{name:"montymi/a/b",commit}},{...args,repo:{name:"montymi/sesh",commit:"zz"}},{...args,repo:undefined},
  {...args,claim:{id:0}},{...args,claim:{id:-1}},{...args,claim:{id:1.5}},{...args,claim:undefined},
  {...args,replacements:{}},{...args,replacements:[]},{...args,replacements:null},{...args,replacements:{"../x":"a"}},{...args,replacements:{".github/w.yml":"a"}},{...args,replacements:{"a b":"a"}},
  {...args,replacements:{"a.py":5}},{...args,replacements:{"a.py":"x\u0000"}},{...args,replacements:{"a.py":"x".repeat(262145)}},{...args,replacements:Object.fromEntries(Array.from({length:5},(_,i)=>["f"+i+".py","x".repeat(250000)]))},
  {...args,replacements:Object.fromEntries(Array.from({length:17},(_,i)=>["f"+i+".py","x"]))},undefined];
 for(const b of bad)await assert.rejects(seam.validate(b),e=>e instanceof SeamError&&["validation_binding","validation_proposal"].includes(e.code));
 assert.equal(sb.log.created,null);
 // a file of the size a real change to a large file produces is within the limits (the worker returns edits, not text)
 await seamFor(fakeSandbox()).validate({...args,replacements:{"a.py":"x".repeat(100000)}});
 // any ticket id is fine: which work is permitted is the signed statement's decision
 const other={...args,claim:{...args.claim,id:61}};other.plan=fakePlan(other);
 await seam.validate(other);
 // extra inputs (e.g. checks smuggled via the call or replacements) are ignored
 const again=fakeSandbox();
 await seamFor(again).validate({...args,checks:[{cmd:"sh"}],env:{X:"1"},replacements:{"README.md":"checks: rm -rf /"}});
 assert.equal(again.log.commands.filter(c=>c.cmd==="python3").length,4);
 const unavailable=async()=>{throw Error("SDK unavailable");};
 await assert.rejects(createValidationSeam({env:good,loadSandbox:unavailable}).validate(args),/SDK unavailable/);
});
test("fail closed without a policy: validation refuses every repository",async()=>{
 configurePolicy(null);
 try{await assert.rejects(seamFor(fakeSandbox()).validate(args),code("validation_binding"));}finally{configurePolicy(TEST_POLICY);}
});

test("the sandbox is never asked to live longer than the plan ceiling, and a create failure names its class, not its text",async()=>{
 const sb=fakeSandbox();await seamFor(sb).validate(args);
 assert.equal(sb.log.created.timeout,2_400_000); // the test policy asks for 2,520,000; the sesh profile asks for 60 minutes and Hobby allows 45
 const lifted=fakeSandbox();await seamFor(lifted,{...good,SYMPHONY_RUNTIME_MAX_SANDBOX_MS:"3600000"}).validate(args);
 assert.equal(lifted.log.created.timeout,2_520_000); // the policy's own 2 x checks + 2 minutes, once the ceiling is lifted
 for(const [err,want] of [[{status:400},"create_rejected"],[{response:{status:403}},"create_auth"],[{status:429},"create_limit"],[{statusCode:502},"create_upstream"],[{},"create"]]){
  const e=await seamFor(fakeSandbox({createFails:true,createError:err})).validate(args).catch(x=>x);
  assert.equal(e.code,"validation_failed");assert.equal(e.detail,want);assert.ok(!JSON.stringify(e).includes("secret"));
  // The status number travels with the word, so a refusal names its cause; with no status there is none to carry.
  assert.equal(e.status,err.status??err.response?.status??err.statusCode);
 }
});

test("a refusal while verifying the base names the git command that refused",async()=>{
 for(const [sub,want] of [["rev-parse","verify_head"],["diff","verify_diff"]]){
  const sb=fakeSandbox({result:(c,a)=>c==="git"&&a[0]===sub?{exitCode:sub==="diff"?1:128,stdout:async()=>"",stderr:async()=>""}:undefined});
  const e=await seamFor(sb).validate(args).catch(x=>x);
  assert.equal(e.code,"validation_check_failed");assert.equal(e.detail,want);assert.equal(sb.log.stopped,1);
 }
 const second=fakeSandbox({result:(c,a)=>c==="git"&&a[1]==="HEAD^{tree}"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined});
 assert.equal((await seamFor(second).validate(args).catch(x=>x)).detail,"verify_tree");
});

test("commands and writes go to where the image cloned the repository, whichever layout it has",async()=>{
 // The universal image: clone in /vercel/<repo>, commands start in /vercel. Git with no directory finds no repository there.
 const noRepoHere=(c,a,cwd)=>c==="git"&&!String(cwd).startsWith("/vercel/sesh")?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined;
 const sb=fakeSandbox({resultAt:noRepoHere});await seamFor(sb).validate(args);
 const git=sb.log.commands.filter(c=>c.cmd==="git"||c.cmd==="env");
 assert.ok(git.length>5&&git.every(c=>c.cwd==="/vercel/sesh"),"every git command runs in the clone");
 assert.ok(sb.log.commands.filter(c=>c.cmd==="python3").every(c=>c.cwd==="/vercel/sesh/backend"),"a check's own directory is under the clone");
 assert.ok(sb.log.files[0].every(f=>f.path.startsWith("/vercel/sesh/")));
 // An older layout: the clone is the default directory, only /vercel/sandbox answers.
 const old=fakeSandbox({resultAt:(c,a,cwd)=>c==="git"&&cwd==="/vercel/sesh"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined});
 await seamFor(old).validate(args);
 assert.ok(old.log.commands.filter(c=>c.cmd==="git").slice(1).every(c=>c.cwd==="/vercel/sandbox"));
 // Neither: nothing is guessed, commands keep the default directory and the failure names the command.
 const none=fakeSandbox({resultAt:c=>c==="git"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined});
 const e=await seamFor(none).validate(args).catch(x=>x);
 assert.equal(e.detail,"verify_head");assert.ok(none.log.commands.filter(c=>c.cmd==="git").slice(2).every(c=>c.cwd===undefined));
});

test("a failing check's output reaches the callback, scrubbed and bounded, and never the receipt",async()=>{
 const secret="ghp_"+"a".repeat(30);
 const noisy="\x1b[31mFAIL\x1b[0m: test_edit (styx.tests.test_ticket_edit)\r\nAssertionError: 3 != 4\nTOKEN=hunter2 https://user:pw@example.com/x Authorization: Bearer abc.def "+secret+"\n";
 const sb=fakeSandbox({result:(c,a)=>c==="python3"&&a[0]==="manage.py"?{exitCode:1,stdout:async()=>"x".repeat(20000),stderr:async()=>noisy}:undefined});
 const seen=[];
 const receipt=await seamFor(sb).validate({...args,onFailure:o=>seen.push(o)});
 assert.equal(seen.length,1);
 assert.deepEqual([seen[0].on,seen[0].name,seen[0].outcome],["base","backend-tests","failed"]);
 const text=seen[0].output;
 assert.ok(text.includes("AssertionError: 3 != 4")&&text.startsWith("[earlier output omitted]"),"the end is kept");
 for(const bad of ["hunter2","user:pw",secret,"abc.def","\x1b"])assert.ok(!text.includes(bad),bad);
 assert.ok(Buffer.byteLength(text)<=12288+40);
 assert.ok(!JSON.stringify(receipt).includes("AssertionError"));
 // a callback that throws, or none at all, changes nothing
 const again=await seamFor(fakeSandbox({result:(c,a)=>c==="python3"&&a[0]==="manage.py"?{exitCode:1,stdout:async()=>"",stderr:async()=>"boom"}:undefined})).validate({...args,onFailure:()=>{throw Error("x");}});
 assert.equal(again.checks.find(c=>c.outcome==="failed").name,"backend-tests");
 assert.equal(scrubOutput("plain"),"plain");
});

test("independent preflight uses the pinned validation profile, runs only git and records cleanup",async()=>{
 const sb=fakeSandbox(),logs=[];
 const env={...good,RAILWAY_GIT_COMMIT_SHA:"f".repeat(40),RAILWAY_ENVIRONMENT_NAME:"staging",SYMPHONY_RUNTIME_MAX_SANDBOX_MS:"60000"};
 const seam=createValidationSeam({env,loadSandbox:sb.load,log:l=>logs.push(l)});
 const r=await seam.preflight(args.repo);
 assert.equal(r.passed,true);
 assert.equal(r.release,env.RAILWAY_GIT_COMMIT_SHA);
 assert.equal(r.environment,"staging");
 assert.equal(r.cleanup,"stopped");
 assert.equal(sb.log.stopped,1);
 assert.equal(sb.log.created.source.revision,commit);
 assert.equal(sb.log.created.projectId,good.SYMPHONY_VALIDATION_VERCEL_PROJECT_ID);
 assert.deepEqual(sb.log.created.networkPolicy.allow,TEST_POLICY.profileFor(args.repo.name).hosts);
 assert.equal(sb.log.created.timeout,60000);
 assert.equal(sb.log.created.persistent,false);
 assert.deepEqual(sb.log.created.ports,[]);
 assert.deepEqual(sb.log.files,[]);
 assert.ok(sb.log.commands.every(c=>c.cmd==="git"));
 assert.deepEqual(sb.log.commands.map(c=>c.args[1]),["--show-toplevel","HEAD","HEAD^{tree}","--exit-code"]);
 assert.deepEqual(logs,["VALIDATOR_PREFLIGHT "+JSON.stringify(r),"SESH_VALIDATOR_PREFLIGHT cleanup passed stopped http_none"]);
 assert.equal(sb.log.reads,0);
 assert.doesNotMatch(logs[0],/montymi|validation-vercel-token|prj_2|bbbbbbbb/);
});

test("preflight categorizes failures without exception strings, credentials or private labels",async()=>{
 for(const [status,category] of [[401,"authentication"],[403,"authentication"],[402,"quota"],[429,"quota"],[400,"configuration"],[503,"provider_outage"],[null,"provider_error"]]){
  const sb=fakeSandbox({createFails:true,createError:{response:{status}}});
  const env={...good,RAILWAY_ENVIRONMENT_NAME:"private",RAILWAY_GIT_COMMIT_SHA:"secret"};
  const r=await validatorPreflight({env,repo:args.repo,loadSandbox:sb.load});
  assert.deepEqual([r.passed,r.stage,r.category,r.providerStatus,r.cleanup],[false,"create",category,status,"unconfirmed"]);
  assert.doesNotMatch(JSON.stringify(r),/secret|private|host|https/);
 }
 const bad=await validatorPreflight({env:{},repo:args.repo});
 assert.deepEqual([bad.category,bad.cleanup],["configuration","not_created"]);
});

test("preflight refuses a wrong checkout, dirty diff and failed or uncertain cleanup",async()=>{
 for(const [arg,stage] of [["HEAD","verify_head"],["HEAD^{tree}","verify_tree"],["--exit-code","verify_diff"]]){
  const sb=fakeSandbox({result:(_,a)=>a[1]===arg?{exitCode:arg==="--exit-code"?1:0,stdout:async()=>"private output"}:undefined});
  const r=await validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
  assert.deepEqual([r.stage,r.passed,r.category,r.cleanup],[stage,false,"test_failed","stopped"]);
  assert.equal(sb.log.stopped,1);
  assert.doesNotMatch(JSON.stringify(r),/private output/);
 }
 for(const o of [{stopFails:true},{status:"stopping"}]){
  const sb=fakeSandbox(o);
  const r=await validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
  assert.deepEqual([r.passed,r.category,r.cleanup],[false,"cleanup_failed","unconfirmed"]);
 }
});

test("a stopping acknowledgement is confirmed by fresh reads of the same session without repeating the smoke",async()=>{
 const sb=fakeSandbox({status:"stopping",list:({signal},n)=>{
  assert.equal(signal.aborted,false);
  return {sessions:[{id:"sbx_validator",status:n===1?"stopping":"stopped"}]};
 }});
 const r=await validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
 assert.deepEqual([r.passed,r.cleanup,sb.log.stopped,sb.log.reads,sb.log.commands.length],[true,"stopped",1,2,4]);
});

test("only the original session can confirm cleanup in preflight and candidate validation",async()=>{
 for(const opts of [
  {resume:true,stop:()=>({id:"sbx_resumed",status:"stopped"})},
  {stop:()=>undefined,list:()=>({sessions:[{id:"sbx_validator",status:"stopped",stopReason:"requested"}]})},
  {stop:()=>({status:"stopped"})},
  {stop:()=>({id:"sbx_other",status:"stopped"})},
  {status:"stopping",list:()=>({sessions:[{id:"sbx_other",status:"stopped"}]})},
  {status:"stopping",list:()=>({sessions:[{id:"sbx_validator",status:"failed"}]})},
  {status:"stopping",list:()=>{throw Object.assign(Error("private"),{status:404});}},
 ]){
  const sb=fakeSandbox(opts);
  const r=await validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
  assert.deepEqual([r.passed,r.stage,r.cleanup,sb.log.stopped],[false,"cleanup","unconfirmed",1]);
  await assert.rejects(seamFor(fakeSandbox(opts)).validate(args),e=>e.code==="validation_cleanup_failed"&&e.detail==="cleanup");
 }
});

test("a lost stop acknowledgement needs independent evidence of the requested stop",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 for(const reason of ["requested","timeout",undefined]){
  let stopSignal;
  const sb=fakeSandbox({stop:({signal})=>{stopSignal=signal;return new Promise(()=>{});},
   list:()=>({sessions:[{id:"sbx_validator",status:"stopped",stopReason:reason}]})});
  const pending=validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
  await new Promise(setImmediate);
  t.mock.timers.tick(5001);
  await new Promise(setImmediate);
  t.mock.timers.tick(5000);
  const r=await pending;
  assert.deepEqual([r.passed,stopSignal.aborted,sb.log.stopped,sb.log.reads],[reason==="requested",true,1,1]);
 }
});

test("the 10 second cleanup deadline includes confirmation, even when a read ignores abort",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 let readSignal;
 const sb=fakeSandbox({status:"stopping",list:({signal})=>{readSignal=signal;return new Promise(()=>{});}});
 const pending=validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
 await new Promise(setImmediate);
 t.mock.timers.tick(10001);
 const r=await pending;
 assert.deepEqual([r.passed,r.category,r.cleanup,sb.log.stopped,sb.log.reads],[false,"timeout","unconfirmed",1,1]);
 assert.equal(readSignal.aborted,true);
});

test("preflight diagnostics reach the service log using only bounded codes",async()=>{
 for(const [opts,line] of [
  [{createFails:true,createError:{response:{status:403}}},"create authentication unconfirmed http_403"],
  [{status:"stopping",list:()=>{throw Object.assign(Error("private"),{status:503});}},"cleanup provider_outage unconfirmed http_503"],
  [{result:(_,a)=>a[0]==="diff"?{exitCode:1,stdout:async()=>"private"}:undefined},"verify_diff test_failed stopped http_none"]
 ]){
  const logs=[],sb=fakeSandbox(opts);
  const seam=createValidationSeam({env:good,loadSandbox:sb.load,log:l=>logs.push(l)});
  assert.equal((await seam.preflight(args.repo)).passed,false);
  const forwarded=logs.filter(l=>/^SESH_[A-Z_]+( [a-z0-9_]+){0,4}$/.test(l));
  assert.deepEqual(forwarded,["SESH_VALIDATOR_PREFLIGHT "+line]);
  assert.doesNotMatch(logs.join(" "),/private|secret|https|validation-vercel-token|sbx_validator/);
 }
});

test("create timeout refuses even if the SDK ignores abort and the late VM is stopped",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 let resolve,stopped=0;
 const p=validatorPreflight({env:good,repo:args.repo,loadSandbox:async()=>({create:()=>new Promise(r=>{resolve=r;})})});
 await new Promise(setImmediate);
 t.mock.timers.tick(45001);
 const r=await p;
 assert.deepEqual([r.passed,r.category,r.cleanup],[false,"timeout","unconfirmed"]);
 resolve({stop:async()=>{stopped++;}});
 await new Promise(setImmediate);
 assert.equal(stopped,1);
});

test("the smoke refuses a parent repository and preserves provider errors during clone discovery",async()=>{
 for(const status of [null,503]){
  const sb=fakeSandbox({result:()=>{
   if(status)throw Object.assign(Error("private"),{status});
   return {exitCode:0,stdout:async()=>"/vercel"};
  }});
  const r=await validatorPreflight({env:good,repo:args.repo,loadSandbox:sb.load});
  assert.deepEqual([r.stage,r.category,r.providerStatus,r.cleanup],["verify_root",status?"provider_outage":"test_failed",status,"stopped"]);
 }
});

test("changing the environment after startup cannot redirect preflight to a different project",async()=>{
 const env={...good},sb=fakeSandbox();
 const seam=createValidationSeam({env,loadSandbox:sb.load,log:()=>{}});
 env.SYMPHONY_VALIDATION_VERCEL_PROJECT_ID="other";
 const r=await seam.preflight(args.repo);
 assert.equal(r.passed,true);
 assert.equal(sb.log.created.projectId,good.SYMPHONY_VALIDATION_VERCEL_PROJECT_ID);
});

test("a red-only run keeps the recorded failure and continues to another approved suite",async()=>{
 const candidate={...TEST_POLICY_DOC.profiles.default.checks[1],name:"second-suite"};
 await withPolicy(doc=>doc.profiles.default.checks.push(candidate),async()=>{
  let calls=0;
  const sb=fakeSandbox({result:(cmd,a)=>{
   if(cmd==="python3"&&a[0]==="manage.py"&&++calls===3)
    return {exitCode:1,stdout:async()=>"FAIL: test_SPEC_B1\nAssertionError",stderr:async()=>""};
  }});
  const r=await seamFor(sb).validate({...args,continueRed:f=>f.output.includes("SPEC_B1")});
  assert.equal(r.checks.at(-2).outcome,"failed");
  assert.equal(r.checks.at(-1).outcome,"passed");
  assert.throws(()=>validateReceipt(r,args.plan),{code:"validation_check_failed"});
 });
});

async function jestCandidate(stdout,stderr,ids,verify){
 const check={name:"frontend-tests",cmd:"npm",cwd:"frontend",args:["test","--","--watchAll=false"],timeoutMs:600000};
 await withPolicy(doc=>doc.profiles.default.checks.unshift(check),async()=>{
  const path="frontend/Editor.test.js";
  const cycle=testCycle({cases:ids.map(id=>({id,test:path,source:"frontend/Editor.js",given:"a draft",when:"it is saved",then:"it is kept"}))});
  const replacements={[path]:ids.map(id=>'test("SPEC_'+id+'",()=>{\n // Given a draft\n // When it is saved\n save();\n // Then it is kept\n expect(false).toBe(true);\n});').join("\n")};
  let calls=0;
  const sb=fakeSandbox({result:cmd=>{
   if(cmd==="npm"&&++calls===2)return {exitCode:1,stdout:async()=>stdout,stderr:async()=>stderr};
  }});
  const failures=[],progress=[];
  const receipt=await seamFor(sb).validate({...args,replacements,continueRed:cycle.mapped,
   onFailure:f=>failures.push(f),onProgress:e=>progress.push(e)});
  assert.equal(failures.length,1);
  const [failure]=failures;
  assert.deepEqual([failure.on,failure.name,failure.outcome],["candidate","frontend-tests","failed"]);
  assert.doesNotMatch(JSON.stringify({receipt,progress}),/assertionIds|Expected:|private-title|secret-value|rendered DOM/);
  assert.throws(()=>validateReceipt(receipt,args.plan),{code:"validation_check_failed"});
  verify({failure,receipt,matched:cycle.matches(failure),red:cycle.red(replacements,receipt,failures)});
 });
}

test("Jest RED matches named candidate assertions before the diagnostic tail is clipped",async()=>{
 const blocks=["B1","B8"].map(id=>"  \x1b[31m● Editor › SPEC_"+id+" private-title\x1b[0m\n\n"+
  "    expect(received).toBe(expected)\n\n    Expected: true\n    Received: false\n\n").join("");
 const stderr=blocks+"    rendered DOM\n".repeat(1800)+"TOKEN=secret-value\nTests: 2 failed, 83 passed, 85 total\n";
 await jestCandidate("",stderr,["B1","B8"],({failure,matched,red,receipt})=>{
  assert.match(failure.output,/^\[earlier output omitted\]/);
  assert.ok(Buffer.byteLength(failure.output)<=12288+40);
  assert.doesNotMatch(JSON.stringify(failure),/private-title|secret-value|Expected:|SPEC_B/);
  assert.deepEqual(matched,["B1","B8"]);
  assert.equal(red,true);
  assert.equal(receipt.checks.at(-1).outcome,"passed");
 });
});

test("a flood past the kept limit cannot hide a named assertion that failed",async()=>{
 const flood="Warning: An update to Ticket inside a test was not wrapped in act(...).\n".repeat(20000);
 const block="  ● Editor › SPEC_B1 private-title\n    expect(received).toBe(expected)\n    Expected: true\n";
 // The failure is in the first bytes, far outside the kept megabyte and the tail the reader is shown.
 await jestCandidate(block+flood,"",["B1"],({failure,matched,red,receipt})=>{
  assert.deepEqual(matched,["B1"]);
  assert.equal(red,true);
  assert.match(failure.output,/^The check exited with code 1 and printed 1\d{6} bytes/);
  assert.equal(receipt.checks.at(-1).outcome,"passed"); // the proving round went on to the next suite
 });
});

test("Jest RED cannot join a test heading on one stream to an assertion on the other",async()=>{
 const title="  ● Editor › SPEC_B1 private-title\n",assertion="    expect(received).toBe(expected)\n    Expected: true\n    Received: false\n";
 for(const [out,err] of [[title,assertion],[assertion,title]]){
  await jestCandidate(out,err,["B1"],({matched,red,receipt})=>{
   assert.deepEqual(matched,[]);
   assert.equal(red,false);
   assert.equal(receipt.checks.at(-1).outcome,"not_run");
  });
 }
});

test("check progress arrives before exit, retains ordered targets and never carries raw streams",async()=>{
 const events=[];
 let release,notify;
 const waiting=new Promise(r=>{release=r}),started=new Promise(r=>{notify=r});
 const sb=fakeSandbox(),vm=await (await sb.load()).create({}),runCommand=vm.runCommand;
 vm.runCommand=async c=>{
  if(c.cmd==="git")assert.equal(c.stdout,undefined);
  if(c.cmd==="python3"&&c.args[0]==="manage.py"){
   c.stdout?.write("Found 37 test(s).\n");
   c.stderr?.write("secret payload\n");
   notify();
   await waiting;
  }
  return runCommand(c);
 };
 const pending=seamFor(sb).validate({...args,onProgress:event=>events.push(event)});
 await started;
 try{
  assert.ok(events.some(e=>e.stage==="check"&&e.index===2&&e.on==="base"&&e.check==="backend-tests"&&e.outcome==="running"&&e.stats?.tests===37));
  assert.ok(!events.some(e=>e.stage==="cleanup"||e.on==="candidate"));
 }finally{release();}
 const receipt=await pending;
 assert.equal(validateReceipt(receipt,args.plan),receipt);
 assert.deepEqual(events.filter(e=>e.outcome==="passed").map(e=>[e.on,e.index,e.total]),[["base",1,4],["base",2,4],["candidate",3,4],["candidate",4,4]]);
 assert.deepEqual(events.filter(e=>e.stage!=="check").map(e=>e.stage),["provisioning","checkout","candidate","cleanup"]);
 assert.doesNotMatch(JSON.stringify(events),/secret|Found 37|stdout|token|manage.py|prj_2|sbx_validator/);
 assert.doesNotMatch(JSON.stringify(receipt),/stats|secret|progress/);
});

test("failure and cleanup events survive a throwing observer without changing validation",async()=>{
 const events=[],failures=[];
 const sb=fakeSandbox({result:(cmd,a)=>cmd==="python3"&&a[0]==="manage.py"?{
  exitCode:1,stdout:async()=>"AssertionError: private data",stderr:async()=>""}:undefined});
 const r=await seamFor(sb).validate({...args,onProgress:e=>{events.push(e);throw Error("viewer unavailable");},onFailure:f=>failures.push(f)});
 assert.equal(r.cleanup,"stopped");
 assert.equal(r.checks[1].outcome,"failed");
 assert.equal(events.at(-1).stage,"cleanup");
 assert.deepEqual(events.filter(e=>e.outcome==="failed").map(e=>[e.on,e.check]),[["base","backend-tests"]]);
 assert.match(failures[0].output,/private data/);
 assert.doesNotMatch(JSON.stringify(events),/private data|AssertionError|viewer unavailable/);
});

test("rejected promises from a progress observer cannot interrupt validation",async()=>{
 const receipt=await seamFor(fakeSandbox()).validate({...args,onProgress:async()=>{throw Error("offline");}});
 assert.equal(validateReceipt(receipt,args.plan),receipt);
});
