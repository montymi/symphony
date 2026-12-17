import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {SeamError} from "./dispatch-seams.mjs";
import {createValidationSeam,parseValidation,hasValidationEnv,VALIDATION_ENV_KEYS} from "./validation-seam.mjs";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,TEST_POLICY} from "./test-policy.mjs";

const commit="b".repeat(40);
const good={SYMPHONY_VALIDATION_VERCEL_TOKEN:"validation-vercel-token",SYMPHONY_VALIDATION_VERCEL_TEAM_ID:"team_1",SYMPHONY_VALIDATION_VERCEL_PROJECT_ID:"prj_2"};
const args={repo:{name:"montymi/sesh",commit},claim:{id:30},replacements:{"backend/styx/x.py":"x=1\n"}};
const refusesCfg=env=>assert.throws(()=>parseValidation(env),e=>e instanceof SeamError&&e.code==="invalid_validation_config");
const code=c=>e=>e instanceof SeamError&&e.code===c;
const withPolicy=async(mutate,fn)=>{const d=JSON.parse(JSON.stringify(TEST_POLICY_DOC));mutate(d);configurePolicy(parsePolicy(d));try{await fn();}finally{configurePolicy(TEST_POLICY);}};

function fakeSandbox(over={}){
 const log={commands:[],files:[],created:null,stopped:0};
 const result=(cmd,a)=>over.result?.(cmd,a)??{exitCode:0,stdout:async()=>cmd==="git"?commit+"\n":"ok",stderr:async()=>""};
 const vm={
  writeFiles:async f=>{log.files.push(f)},
  runCommand:async c=>{log.commands.push(c);return result(c.cmd,c.args)},
  stop:async()=>{log.stopped++;if(over.stopFails)throw Error("stop")}};
 return {log,load:async()=>({create:async o=>{log.created=o;if(over.createFails)throw Error("create");return vm}})};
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
test("all checks pass: pinned commit is verified, proposal applied, the profile's checks run in order, sandbox stopped, resolves exactly true",async()=>{
 const sb=fakeSandbox(),seam=seamFor(sb,{...good,SYMPHONY_VALIDATION_GIT_READ_TOKEN:"read-only-token"});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 assert.equal(await seam.validate(args),true);
 const o=sb.log.created;
 assert.deepEqual(o.source,{type:"git",url:"https://github.com/montymi/sesh.git",revision:commit,depth:1,username:"x-access-token",password:"read-only-token"});
 assert.deepEqual(o.networkPolicy,{allow:["github.com","pypi.org","files.pythonhosted.org","registry.npmjs.org"]});
 assert.equal("image" in o,false); // the default profile names no image: the platform default applies
 assert.equal(o.persistent,false);assert.deepEqual(o.ports,[]);assert.equal(o.token,"validation-vercel-token");
 assert.deepEqual(sb.log.commands.map(c=>c.cmd+" "+c.args[0]),["git rev-parse","python3 -m","python3 manage.py"]);
 assert.deepEqual(sb.log.files[0].map(f=>[f.path,f.content.toString()]),[["backend/styx/x.py","x=1\n"]]);
 assert.equal(sb.log.stopped,1);
 assert.equal(JSON.stringify(sb.log.commands.map(c=>({cmd:c.cmd,args:c.args,cwd:c.cwd}))).includes("read-only-token"),false);
 const anon=fakeSandbox();await seamFor(anon).validate(args);
 assert.deepEqual(Object.keys(anon.log.created.source),["type","url","revision","depth"]);
});
test("any language: a repository with its own profile gets its own image, hosts and tool, with nothing in code naming them",async()=>{
 const sb=fakeSandbox();
 assert.equal(await seamFor(sb).validate({repo:{name:"montymi/rusty",commit},claim:{id:61},replacements:{"src/lib.rs":"fn main(){}\n"}}),true);
 const o=sb.log.created;
 assert.equal(o.image,"vercel/sandbox/universal");
 assert.equal(o.source.url,"https://github.com/montymi/rusty.git");
 assert.deepEqual(o.networkPolicy,{allow:["github.com","crates.io","static.crates.io","index.crates.io"]});
 assert.deepEqual(sb.log.commands.map(c=>[c.cmd,...c.args].join(" ")),["git rev-parse HEAD","cargo test --locked"]);
 // a language nobody anticipated: only the policy changes
 await withPolicy(d=>{d.profiles.zig={hosts:["ziglang.org"],checks:[{name:"zig-test",cwd:".",cmd:"zig",args:["build","test"],timeoutMs:60000}]};d.repos["montymi/zigtool"]="zig";},async()=>{
  const z=fakeSandbox();
  assert.equal(await seamFor(z).validate({repo:{name:"montymi/zigtool",commit},claim:{id:1},replacements:{"build.zig":"//\n"}}),true);
  assert.deepEqual(z.log.commands.map(c=>[c.cmd,...c.args].join(" ")),["git rev-parse HEAD","zig build test"]);
 });
});
test("any failing, timing-out, truncated or throwing check refuses and still stops the sandbox",async()=>{
 const cases={
  nonzero:[{result:(c,a)=>c==="python3"&&a[0]==="manage.py"?{exitCode:1,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  nonzero_first:[{result:c=>c==="git"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  mismatch:[{result:c=>c==="git"?{exitCode:0,stdout:async()=>"1".repeat(40),stderr:async()=>""}:undefined},"validation_commit_mismatch"],
  bigout:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:0,stdout:async()=>"x".repeat(1048577),stderr:async()=>""}:undefined},"validation_output_truncated"],
  bigerr:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:0,stdout:async()=>"",stderr:async()=>"x".repeat(1048577)}:undefined},"validation_output_truncated"],
  nonstring:[{result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:0,stdout:async()=>null,stderr:async()=>""}:undefined},"validation_output_truncated"],
  thrown:[{result:(c,a)=>{if(c==="python3"&&a[0]==="-m")throw Error("boom")}},"validation_failed"],
  createFails:[{createFails:true},"validation_failed"],
  stopFails:[{stopFails:true},"validation_cleanup_failed"]};
 for(const [name,[over,expect]] of Object.entries(cases)){
  const sb=fakeSandbox(over);
  await assert.rejects(seamFor(sb).validate(args),code(expect),name);
  if(name!=="createFails")assert.equal(sb.log.stopped,1,name);
 }
 // after a failed check later checks do not run
 const sb=fakeSandbox({result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 await assert.rejects(seamFor(sb).validate(args));
 assert.deepEqual(sb.log.commands.map(c=>c.cmd),["git","python3"]);
 // stop failing after an earlier failure keeps the original failure code
 const both=fakeSandbox({stopFails:true,result:(c,a)=>c==="python3"&&a[0]==="-m"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 await assert.rejects(seamFor(both).validate(args),code("validation_check_failed"));
});
test("an SDK without create() refuses",async()=>{
 await assert.rejects(createValidationSeam({env:good,loadSandbox:async()=>({})}).validate(args),code("validation_sandbox_unavailable"));
});
test("timeouts refuse even when the SDK ignores the abort signal",async()=>{
 await withPolicy(d=>{d.profiles.default.checks=[{name:"slow",cwd:".",cmd:"node",args:["x"],timeoutMs:1000}];},async()=>{
  const hang={result:c=>c==="node"?{exitCode:0,stdout:()=>new Promise(()=>{}),stderr:async()=>""}:undefined};
  const sb=fakeSandbox(hang);
  await assert.rejects(seamFor(sb).validate(args),code("validation_timeout"));assert.equal(sb.log.stopped,1);
  const cmd=sb.log.commands.at(-1);assert.ok(cmd.signal instanceof AbortSignal);assert.equal(cmd.cwd,".");
  const hang2=fakeSandbox({result:c=>c==="node"?new Promise(()=>{}):undefined});
  await assert.rejects(seamFor(hang2).validate(args),code("validation_timeout"));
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
 await seam.validate({...args,claim:{id:61}});
 // extra inputs (e.g. checks smuggled via the call or replacements) are ignored
 const again=fakeSandbox();
 await seamFor(again).validate({...args,checks:[{cmd:"sh"}],env:{X:"1"},replacements:{"README.md":"checks: rm -rf /"}});
 assert.deepEqual(again.log.commands.slice(1).map(c=>c.name??c.cmd),["python3","python3"]);
 await assert.rejects(createValidationSeam({env:good}).validate(args)); // pinned SDK absent in tests: fail closed
});
test("fail closed without a policy: validation refuses every repository",async()=>{
 configurePolicy(null);
 try{await assert.rejects(seamFor(fakeSandbox()).validate(args),code("validation_binding"));}finally{configurePolicy(TEST_POLICY);}
});
