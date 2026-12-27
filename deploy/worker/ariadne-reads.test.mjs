import test from "node:test";
import assert from "node:assert/strict";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY_DOC,useTestPolicy} from "./test-policy.mjs";
import {extraReads,extraCapabilities,extraOperand} from "./ariadne-reads.mjs";
import {contextTools,contextRequest,readGraph} from "./ariadne.mjs";
import {createAdmissionAdapter} from "./admission-adapter.mjs";
import {pinKeys} from "./admission-statement.mjs";
import {envelope,payload,testKey,BASE,NOW} from "./admission-test-vectors.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {checkAdmission} from "./dispatch-once.mjs";

const readMode="repository",repo={name:"montymi/sesh",commit:BASE.commit};
const svc=TEST_POLICY_DOC.service;
const context_grants=[...svc.context_grants,...extraCapabilities];
const operator=worker_context_grants=>parsePolicy({...TEST_POLICY_DOC,service:{...svc,context_grants,worker_context_grants}});
const binding={ticketId:30,revision:BASE.revision,textHash:BASE.textHash};
const key=testKey("test-1");
const keys=pinKeys([{kid:key.kid,public_key:key.publicKey}]);

async function evidence(extras,overrides={},mode=readMode){
 const p=payload();
 if(mode)p.scope.readMode=mode;
 p.file_scope_hash=fileScopeHash(p.scope);
 p.ariadne={...p.ariadne,source_verified:true,...(extras===undefined?{}:{worker_queries:extras}),...overrides};
 const adapter=createAdmissionAdapter({keys,ownerSubject:BASE.owner,now:()=>NOW,
  store:{consumeAdmissionStatement:()=>true},fetchStatement:async()=>envelope(p,key)});
 const got=await adapter.admit(binding,repo,{...p.scope,fileScopeHash:p.file_scope_hash});
 return checkAdmission(got,binding,repo,p.file_scope_hash);
}

test("the new grant is a versioned allowlist inside the operator context grant",()=>{
 for(const bad of [[],null,["ariadne.query@1"],["ariadne.plan@1"],["ariadne.source@1"],["ariadne.brief@1"],
   ["ariadne.impact@2"],["ariadne.xray@1","ariadne.xray@1"]])assert.throws(()=>operator(bad));
 assert.throws(()=>parsePolicy({...TEST_POLICY_DOC,service:{...svc,worker_context_grants:["ariadne.scope@1"]}}));
 assert.deepEqual(operator(extraCapabilities).service.workerContextGrants,extraCapabilities);
});

test("the exact signed grant and live operator policy must both opt in; old statements stay narrow",async t=>{
 t.after(useTestPolicy);
 const tools=a=>contextTools(a,repo.name,readMode,repo.commit);
 const base=["query","neighbors","connections","decisions"];
 configurePolicy(operator(extraCapabilities));
 const full=await evidence(extraReads);
 assert.deepEqual(tools(full),[...base,...extraReads]);
 assert.deepEqual(tools(await evidence(undefined)),base);
 assert.deepEqual(contextTools(full,repo.name,undefined,repo.commit),base);
 assert.deepEqual(contextTools(full,repo.name,readMode,"b".repeat(40)),base);
 configurePolicy(operator(["ariadne.scope@1"]));
 assert.deepEqual(tools(full),[...base,"scope"]);
 assert.deepEqual(tools(await evidence(["impact"])),base);
 configurePolicy(operator(undefined));
 assert.deepEqual(tools(full),base);
});

test("signed but malformed, stale, unverified or file-only worker extensions are refused",async t=>{
 t.after(useTestPolicy);
 configurePolicy(operator(extraCapabilities));
 for(const q of [null,[],["scope","impact"],["scope","scope"],["scope","query"],["review"],["diff"],["history"],["source"],["repos"],["wire"],[3]]){
  await assert.rejects(evidence(q),{code:"admission_statement_invalid"});
 }
 for(const p of [evidence(["scope"],{},null),evidence(["impact"],{source_verified:false}),evidence(["radar"],{as_of:"b".repeat(40)})]){
  await assert.rejects(p,{code:"admission_statement_invalid"});
 }
});

test("only fixed, scoped operands reach the bridge, and revocation withdraws the tool",async t=>{
 t.after(useTestPolicy);
 configurePolicy(operator(extraCapabilities));
 const samples={coverage:"",crypto:"",impact:"Store.save",outline:"lib/api",overlap:"receipt~cancel",radar:"",scope:"add-test",xray:""};
 const record={repo:repo.name,commit:repo.commit,readMode};
 for(const [verb,name] of Object.entries(samples)){
  const request={verb,name,kind:"context.read",runId:"r",requestId:"1".repeat(32)};
  assert.equal(contextRequest(record,request),true,verb);
  assert.equal(contextRequest({...record,readMode:undefined},request),false);
  assert.equal(contextRequest(record,{...request,worker:true}),false);
  const op={...record,...request};
  const got=await readGraph(op,async body=>{
   assert.deepEqual(body,{repo:"sesh",commit:repo.commit,verb,name,worker:true});
   return {repo:"sesh",as_of:repo.commit,clipped:false,data:"[]"};
  });
  assert.equal(got.asOf,repo.commit);
  await assert.rejects(readGraph(op,async()=>({repo:"sesh",as_of:"b".repeat(40),data:"[]",clipped:false})));
  for(const bad of ["system","other:foo","a@main","x!","..","a/.git/b","aa/../bb","x.pem","x/key.key","x.pem/lib","-abc","a//b","x\n","a".repeat(401)]){
   assert.equal(contextRequest(record,{...request,name:bad}),false);
  }
 }
 for(const bad of ["a","a~a","a~b~c~d~e","x~~y","~b","a~system"])assert.equal(extraOperand("overlap",bad),false);
 assert.equal(extraOperand("outline",""),true);
 assert.equal(extraOperand("scope",""),false);
 assert.equal(extraOperand("radar","test"),false);
 configurePolicy(operator(undefined));
 await assert.rejects(readGraph({...record,verb:"scope",name:"test"},()=>assert.fail("grant removed")),/context refused/);
});
