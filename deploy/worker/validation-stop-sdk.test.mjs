import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {validatorPreflight} from "./validation-seam.mjs";
import {loadSandbox} from "./sandbox-loader.mjs";

test("pinned SDK confirms asynchronous cleanup by listing the same session without a resume or second stop",
 {skip:process.env.SYMPHONY_EXPECT_SDK!=="1"},async()=>{
 const Sandbox=await loadSandbox();
 const repo={name:"montymi/sesh",commit:"b".repeat(40)};
 const env={SYMPHONY_VALIDATION_VERCEL_TOKEN:"fixture-token",SYMPHONY_VALIDATION_VERCEL_TEAM_ID:"team_fixture",
  SYMPHONY_VALIDATION_VERCEL_PROJECT_ID:"prj_fixture"};
 const baseUrl="https://sandbox.invalid",id="sbx_fixture",name="validator-fixture";
 const session={id,memory:4096,vcpus:2,region:"iad1",timeout:120000,status:"running",
  requestedAt:1,createdAt:1,updatedAt:1,cwd:"/vercel/sesh"};
 const sandbox={name,persistent:false,createdAt:1,updatedAt:1,currentSessionId:id,status:"running"};
 const calls=[],git=[];
 // Keep the real SDK's response parsing, session identity and pagination.
 const fetch=async(input,opts)=>{
  const url=new URL(input);
  calls.push({url,opts});
  if(url.pathname==="/v3/sandboxes")return Response.json({sandbox,session,routes:[]});
  if(url.pathname==="/v2/sandboxes/sessions/"+id+"/stop")
   return Response.json({session:{...session,status:"stopping",requestedStopAt:2}});
  if(url.pathname==="/v2/sandboxes/sessions")
   return Response.json({sessions:[{...session,status:"stopped",stoppedAt:3}],pagination:{count:1,next:null}});
  return Response.json({error:{message:"unexpected SDK request"}},{status:400});
 };
 const load=async()=>({create:async options=>{
  const vm=await Sandbox.create({...options,baseUrl,fetch});
  vm.runCommand=async({cmd,args})=>{
   git.push([cmd,...args].join(" "));
   const output={"--show-toplevel":session.cwd,HEAD:repo.commit,"HEAD^{tree}":"c".repeat(40)};
   return {exitCode:0,stdout:async()=>output[args[1]]??"",stderr:async()=>""};
  };
  return vm;
 }});
 const receipt=await validatorPreflight({env,repo,loadSandbox:load});
 assert.deepEqual(git,["git rev-parse --show-toplevel","git rev-parse HEAD","git rev-parse HEAD^{tree}","git diff --exit-code HEAD --"]);
 assert.equal(receipt.passed,true,JSON.stringify(receipt));
 assert.equal(receipt.cleanup,"stopped");
 assert.deepEqual(calls.map(({url,opts})=>[opts.method,url.pathname]),[
  ["POST","/v3/sandboxes"],["POST","/v2/sandboxes/sessions/"+id+"/stop"],["GET","/v2/sandboxes/sessions"]]);
 for(const {url,opts} of calls){
  assert.equal(url.origin,baseUrl);
  assert.equal(url.searchParams.get("teamId"),env.SYMPHONY_VALIDATION_VERCEL_TEAM_ID);
  assert.equal(url.searchParams.has("resume"),false);
  assert.ok(opts.signal instanceof AbortSignal);
 }
 assert.equal(JSON.parse(calls[0].opts.body).projectId,env.SYMPHONY_VALIDATION_VERCEL_PROJECT_ID);
 const params=calls[2].url.searchParams;
 assert.equal(params.get("project"),env.SYMPHONY_VALIDATION_VERCEL_PROJECT_ID);
 assert.equal(params.get("name"),name);
 assert.equal(params.get("limit"),"1");
});
