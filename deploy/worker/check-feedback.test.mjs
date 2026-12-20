import test from "node:test";
import assert from "node:assert/strict";
import {checkFeedback} from "./check-feedback.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";

test("Django and unittest counters arrive before the command finishes, even with split lines",t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const seen=[],f=checkFeedback(v=>seen.push(v));
 f.stdout.write("Found 1");
 f.stderr.write("Creating test database...\n");
 assert.deepEqual(seen,[]);
 f.stdout.write("2 test(s).\r\n");
 assert.deepEqual(seen,[{stats:{tests:12}}]);
 f.stderr.write("..F");
 f.stderr.write("sE.");
 assert.equal(seen.length,1);
 t.mock.timers.tick(5000);
 assert.deepEqual(seen.at(-1).stats,{tests:12,passed:3,failed:1,errors:1,skipped:1});
 f.stderr.write("......\nFAIL: test_SPE");
 f.stderr.write("C_B2_changes (private.test_file)\nERROR: test_SPEC_B3 (other)\nRan 12 tests in 0.15s\nFAILED (failures=1, errors=1, skipped=1)");
 const final=f.finish();
 assert.deepEqual(final,{stats:{tests:12,passed:9,failed:1,errors:1,skipped:1},specs:["B2","B3"]});
 assert.deepEqual(seen[0],{stats:{tests:12}});
 const n=seen.length;
 f.stdout.write("Found 80 test(s).\n");
 t.mock.timers.tick(10000);
 assert.equal(seen.length,n);
 assert.deepEqual(f.finish(),final);
});

test("Jest failure reporters expose bounded behavior IDs and totals only",()=>{
 const f=checkFeedback(()=>{});
 f.stderr.write("    \x1b[31m● Editor › SPEC_B1 should keep password=private\x1b[0m\n");
 f.stderr.write("  ✕ SPEC_B1 (56 ms)\n  ● SPEC_B8 keeps text\n");
 f.stderr.write("Tests:  2 failed, 3 skipped, ");
 f.stderr.write("81 passed, 86 total\n");
 assert.deepEqual(f.finish(),{stats:{tests:86,passed:81,failed:2,skipped:3},specs:["B1","B8"]});
});

test("splitting a reporter header after F or E does not turn it into a progress mark",()=>{
 const f=checkFeedback(()=>{});
 f.stdout.write("Found 2 test(s).\n");
 for(const chunk of ["FE\nF","AIL: test_SPEC_B1 (a)\nE","RROR: test_SPEC_B2 (b)\n"])f.stderr.write(chunk);
 assert.deepEqual(f.finish(),{stats:{tests:2,failed:1,errors:1},specs:["B1","B2"]});
});

test("pip and npm report counts without package names or installation output",()=>{
 const seen=[],pip=checkFeedback(v=>seen.push(v));
 pip.stdout.write("Collecting project-internal @ https://u:secret@server\n");
 assert.deepEqual(seen,[{stats:{packages:1}}]);
 pip.stdout.write("Collecting more\nSuccessfully installed first-1.0 second-2.0 third-1.1\n");
 assert.deepEqual(pip.finish(),{stats:{packages:3}});
 const npm=checkFeedback(()=>{});
 npm.stdout.write("added 1573 packages, and audited 1574 packages in 17s");
 assert.deepEqual(npm.finish(),{stats:{packages:1573}});
});

test("output cannot publish arbitrary strings, overlong lines, partial identifiers or unbounded events",t=>{
 t.mock.timers.enable({apis:["setTimeout"]});
 const seen=[],f=checkFeedback(v=>seen.push(v));
 f.stdout.write("SECRET=SPEC_B123\n# FAIL: test_SPEC_B2\n● SPEC_B12345\n● SPEC_B0\n● SPEC_B1token\nTests: 9999999999999999 total\n");
 f.stderr.write("x".repeat(5000)+"FAIL: test_SPEC_B4\n");
 assert.deepEqual(seen,[]);
 for(let i=1;i<=100;i++){
  f.stdout.write("FAIL: test_SPEC_B"+i+" (sensitive info)\n");
  t.mock.timers.tick(5000);
 }
 assert.ok(seen.length>0&&seen.length<=16);
 assert.deepEqual(f.finish(),{specs:Array.from({length:24},(_,i)=>"B"+(i+1))});
 assert.doesNotMatch(JSON.stringify(seen),/sensitive|SECRET|token/);
});

test("an unavailable viewer and stream errors cannot affect validation",async()=>{
 for(const cb of [()=>{throw Error("bad viewer");},async()=>{throw Error("bad viewer");}]){
  const f=checkFeedback(cb);
  f.stdout.emit("error",Error("connection interrupted"));
  assert.equal(f.stdout.write("Ran 8 tests in 0.25s\nOK\n"),true);
  assert.equal(f.stderr.write("x".repeat(2*1024*1024)),true);
  assert.deepEqual(f.finish(),{stats:{tests:8,passed:8}});
 }
});

test("the pinned SDK streams before exit while preserving stdout, stderr and exit status",
 {skip:process.env.SYMPHONY_EXPECT_SDK!=="1",timeout:5000},async()=>{
 const Sandbox=await loadSandbox(),id="sbx_fixture";
 const session={id,memory:4096,vcpus:2,region:"iad1",timeout:120000,status:"running",requestedAt:1,createdAt:1,updatedAt:1,cwd:"/vercel"};
 const sandbox={name:"fixture",persistent:false,createdAt:1,updatedAt:1,currentSessionId:id,status:"running"};
 const command={id:"cmd_fake",sessionId:id,name:"python3",args:[],cwd:session.cwd,startedAt:1,exitCode:null};
 const out="Found 2 test(s).\n",err="FAIL: test_SPEC_B4 (private text)\n";
 let finishCommand,requests=0;
 const fetch=async input=>{
  requests++;
  if(new URL(input).pathname==="/v3/sandboxes")return Response.json({sandbox,session,routes:[]});
  assert.equal(new URL(input).pathname,"/v2/sandboxes/sessions/"+id+"/cmd");
  const stream=new ReadableStream({start(controller){
   const send=value=>controller.enqueue(Buffer.from(JSON.stringify(value)+"\n"));
   send({command});
   send({stream:"stdout",data:out});
   finishCommand=()=>{
    send({stream:"stderr",data:err});
    send({command:{...command,exitCode:1}});
    controller.close();
   };
  }});
  return new Response(stream,{headers:{"content-type":"application/x-ndjson"}});
 };
 const vm=await Sandbox.create({baseUrl:"https://sandbox.invalid",token:"fixture-token",teamId:"team_fixture",projectId:"prj_fixture",fetch});
 const first=Promise.withResolvers(),feedback=checkFeedback(first.resolve);
 const pending=vm.runCommand({cmd:command.name,stdout:feedback.stdout,stderr:feedback.stderr});
 assert.deepEqual(await first.promise,{stats:{tests:2}});
 finishCommand();
 const result=await pending;
 assert.deepEqual(feedback.finish(),{stats:{tests:2},specs:["B4"]});
 assert.deepEqual([await result.stdout(),await result.stderr(),result.exitCode,requests],[out,err,1,2]);
});
