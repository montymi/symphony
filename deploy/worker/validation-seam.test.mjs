import test from "node:test";
import assert from "node:assert/strict";
import {SeamError} from "./dispatch-seams.mjs";
import {createValidationSeam,parseValidation,hasValidationEnv,VALIDATION_ENV_KEYS} from "./validation-seam.mjs";

const commit="b".repeat(40);
const CHECKS=[
 {name:"backend-install",cwd:"backend",cmd:"python3",args:["-m","pip","install","-r","requirements.txt"],timeoutMs:600000},
 {name:"backend-tests",cwd:"backend",cmd:"python3",args:["manage.py","test","styx.tests.test_ticket_edit","styx.tests.test_ticket_events","styx.tests.test_ticket_states"],timeoutMs:600000},
 {name:"frontend-install",cwd:"frontend",cmd:"npm",args:["ci","--no-audit","--no-fund"],timeoutMs:600000},
 {name:"frontend-tests",cwd:"frontend",cmd:"npx",args:["react-scripts","test","--watchAll=false","src/components/Tickets.test.js"],timeoutMs:600000}];
const good={SYMPHONY_VALIDATION_VERCEL_TOKEN:"validation-vercel-token",SYMPHONY_VALIDATION_VERCEL_TEAM_ID:"team_1",SYMPHONY_VALIDATION_VERCEL_PROJECT_ID:"prj_2",
 SYMPHONY_VALIDATION_ALLOWED_HOSTS:"github.com,pypi.org,files.pythonhosted.org,registry.npmjs.org",SYMPHONY_VALIDATION_CHECKS:JSON.stringify(CHECKS)};
const args={repo:{name:"montymi/sesh",commit},claim:{id:30},replacements:{"backend/styx/x.py":"x=1\n"}};
const refusesCfg=env=>assert.throws(()=>parseValidation(env),e=>e instanceof SeamError&&e.code==="invalid_validation_config");
const code=c=>e=>e instanceof SeamError&&e.code===c;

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

test("config is strict, all-or-none, and the check list is fixed",()=>{
 const c=parseValidation(good);
 assert.equal(c.checks.length,4);assert.ok(Object.isFrozen(c.checks[0])&&Object.isFrozen(c.checks[0].args));assert.equal(c.gitToken,undefined);
 for(const k of VALIDATION_ENV_KEYS.slice(0,5)){const e={...good};delete e[k];refusesCfg(e);}
 refusesCfg(undefined);
 const bad=(k,v)=>refusesCfg({...good,[k]:v});
 bad("SYMPHONY_VALIDATION_VERCEL_TOKEN","short");bad("SYMPHONY_VALIDATION_VERCEL_TEAM_ID","a b");bad("SYMPHONY_VALIDATION_VERCEL_PROJECT_ID","");
 bad("SYMPHONY_VALIDATION_GIT_READ_TOKEN","x");bad("SYMPHONY_VALIDATION_GIT_READ_TOKEN",good.SYMPHONY_VALIDATION_VERCEL_TOKEN);
 for(const h of ["*.github.com","GitHub.com","github.com/x","localhost","1.2.3.4","a.com,a.com","",5])bad("SYMPHONY_VALIDATION_ALLOWED_HOSTS",h);
 bad("SYMPHONY_VALIDATION_ALLOWED_HOSTS","a.com,b.com,c.com,d.com,e.com,f.com,g.com,h.com,i.com");
 const check=o=>({...CHECKS[0],...o});
 for(const raw of ["{","[]","{}","null",JSON.stringify(Array(9).fill(0).map((_,i)=>check({name:"c"+i}))),
  JSON.stringify([check({cmd:"bash"})]),JSON.stringify([check({cmd:"sh",args:["-c","x"]})]),JSON.stringify([check({name:"A"})]),JSON.stringify([check(),check()]),
  JSON.stringify([check({cwd:"../x"})]),JSON.stringify([check({cwd:"/etc"})]),JSON.stringify([check({cwd:".git"})]),JSON.stringify([check({args:"x"})]),JSON.stringify([check({args:["a\nb"]})]),
  JSON.stringify([check({args:Array(17).fill("a")})]),JSON.stringify([check({timeoutMs:10})]),JSON.stringify([check({timeoutMs:900001})]),JSON.stringify([{...CHECKS[0],extra:1}]),JSON.stringify([[]]),
  JSON.stringify([check({cwd:5})]),JSON.stringify([{name:"a"}])])bad("SYMPHONY_VALIDATION_CHECKS",raw);
 assert.equal(parseValidation({...good,SYMPHONY_VALIDATION_GIT_READ_TOKEN:"read-only-token"}).gitToken,"read-only-token");
 assert.equal(parseValidation({...good,SYMPHONY_VALIDATION_CHECKS:JSON.stringify([{...CHECKS[0],cwd:"."}])}).checks[0].cwd,".");
 assert.equal(hasValidationEnv({}),false);assert.equal(hasValidationEnv(undefined),false);assert.equal(hasValidationEnv({SYMPHONY_VALIDATION_CHECKS:"[]"}),true);
 assert.throws(()=>createValidationSeam({env:{}}),code("invalid_validation_config"));
});
test("all checks pass: pinned commit is verified, proposal applied, checks run in order, sandbox stopped, resolves exactly true",async()=>{
 const sb=fakeSandbox(),seam=seamFor(sb,{...good,SYMPHONY_VALIDATION_GIT_READ_TOKEN:"read-only-token"});
 assert.equal(seam.configured,true);assert.ok(Object.isFrozen(seam));
 assert.equal(await seam.validate(args),true);
 const o=sb.log.created;
 assert.deepEqual(o.source,{type:"git",url:"https://github.com/montymi/sesh.git",revision:commit,depth:1,username:"x-access-token",password:"read-only-token"});
 assert.deepEqual(o.networkPolicy,{allow:["github.com","pypi.org","files.pythonhosted.org","registry.npmjs.org"]});
 assert.equal(o.persistent,false);assert.deepEqual(o.ports,[]);assert.equal(o.token,"validation-vercel-token");
 assert.deepEqual(sb.log.commands.map(c=>c.cmd+" "+c.args[0]),["git rev-parse","python3 -m","python3 manage.py","npm ci","npx react-scripts"]);
 assert.deepEqual(sb.log.files[0].map(f=>[f.path,f.content.toString()]),[["backend/styx/x.py","x=1\n"]]);
 assert.equal(sb.log.stopped,1);
 assert.equal(JSON.stringify(sb.log.commands.map(c=>({cmd:c.cmd,args:c.args,cwd:c.cwd}))).includes("read-only-token"),false);
 const anon=fakeSandbox();await seamFor(anon).validate(args);
 assert.deepEqual(Object.keys(anon.log.created.source),["type","url","revision","depth"]);
});
test("any failing, timing-out, truncated or throwing check refuses and still stops the sandbox",async()=>{
 const cases={
  nonzero:[{result:(c,a)=>c==="npx"?{exitCode:1,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  nonzero_first:[{result:c=>c==="git"?{exitCode:128,stdout:async()=>"",stderr:async()=>""}:undefined},"validation_check_failed"],
  mismatch:[{result:c=>c==="git"?{exitCode:0,stdout:async()=>"1".repeat(40),stderr:async()=>""}:undefined},"validation_commit_mismatch"],
  bigout:[{result:c=>c==="npm"?{exitCode:0,stdout:async()=>"x".repeat(1048577),stderr:async()=>""}:undefined},"validation_output_truncated"],
  bigerr:[{result:c=>c==="npm"?{exitCode:0,stdout:async()=>"",stderr:async()=>"x".repeat(1048577)}:undefined},"validation_output_truncated"],
  nonstring:[{result:c=>c==="npm"?{exitCode:0,stdout:async()=>null,stderr:async()=>""}:undefined},"validation_output_truncated"],
  thrown:[{result:c=>{if(c==="npm")throw Error("boom")}},"validation_failed"],
  createFails:[{createFails:true},"validation_failed"],
  stopFails:[{stopFails:true},"validation_cleanup_failed"]};
 for(const [name,[over,expect]] of Object.entries(cases)){
  const sb=fakeSandbox(over);
  await assert.rejects(seamFor(sb).validate(args),code(expect),name);
  if(name!=="createFails")assert.equal(sb.log.stopped,1,name);
 }
 // after a failed check later checks do not run
 const sb=fakeSandbox({result:c=>c==="python3"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 await assert.rejects(seamFor(sb).validate(args));
 assert.deepEqual(sb.log.commands.map(c=>c.cmd),["git","python3"]);
 // stop failing after an earlier failure keeps the original failure code
 const both=fakeSandbox({stopFails:true,result:c=>c==="python3"?{exitCode:2,stdout:async()=>"",stderr:async()=>""}:undefined});
 await assert.rejects(seamFor(both).validate(args),code("validation_check_failed"));
});
test("an SDK without create() refuses",async()=>{
 await assert.rejects(createValidationSeam({env:good,loadSandbox:async()=>({})}).validate(args),code("validation_sandbox_unavailable"));
});
test("timeouts refuse even when the SDK ignores the abort signal",async()=>{
 const env={...good,SYMPHONY_VALIDATION_CHECKS:JSON.stringify([{name:"slow",cwd:".",cmd:"node",args:["x"],timeoutMs:1000}])};
 const hang={result:c=>c==="node"?{exitCode:0,stdout:()=>new Promise(()=>{}),stderr:async()=>""}:undefined};
 const sb=fakeSandbox(hang);
 await assert.rejects(seamFor(sb,env).validate(args),code("validation_timeout"));assert.equal(sb.log.stopped,1);
 const cmd=sb.log.commands.at(-1);assert.ok(cmd.signal instanceof AbortSignal);assert.equal(cmd.cwd,".");
 const hang2=fakeSandbox({result:c=>c==="node"?new Promise(()=>{}):undefined});
 await assert.rejects(seamFor(hang2,env).validate(args),code("validation_timeout"));
});
test("bad bindings or proposals are refused before any sandbox exists; ticket/worker input cannot alter checks",async()=>{
 const sb=fakeSandbox(),seam=seamFor(sb);
 const bad=[{...args,repo:{name:"x/y",commit}},{...args,repo:{name:"montymi/sesh",commit:"zz"}},{...args,repo:undefined},{...args,claim:{id:31}},{...args,claim:undefined},
  {...args,replacements:{}},{...args,replacements:[]},{...args,replacements:null},{...args,replacements:{"../x":"a"}},{...args,replacements:{".github/w.yml":"a"}},{...args,replacements:{"a b":"a"}},
  {...args,replacements:{"a.py":5}},{...args,replacements:{"a.py":"x\u0000"}},{...args,replacements:{"a.py":"x".repeat(70000)}},
  {...args,replacements:Object.fromEntries(Array.from({length:17},(_,i)=>["f"+i+".py","x"]))},undefined];
 for(const b of bad)await assert.rejects(seam.validate(b),e=>e instanceof SeamError&&["validation_binding","validation_proposal"].includes(e.code));
 assert.equal(sb.log.created,null);
 // extra inputs (e.g. checks smuggled via the call or replacements) are ignored
 await seam.validate({...args,checks:[{cmd:"sh"}],env:{X:"1"},replacements:{"README.md":"checks: rm -rf /"}});
 assert.deepEqual(sb.log.commands.slice(1).map(c=>c.name??c.cmd),["python3","python3","npm","npx"]);
 await assert.rejects(createValidationSeam({env:good}).validate(args)); // pinned SDK absent in tests: fail closed
});
