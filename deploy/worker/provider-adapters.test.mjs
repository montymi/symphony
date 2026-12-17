import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {githubReader,modelInference} from "./provider-adapters.mjs";
const commit="a".repeat(40),tree="b".repeat(40),blob="c".repeat(40);
const read={kind:"repo.read",repo:"montymi/sesh",commit,path:"test.txt"};
const json=x=>new Response(JSON.stringify(x));
test("pinned Git tree read refuses symlinks, traversal and cross-repo",async()=>{
 let mode="100644",calls=0;
 const reader=githubReader({token:"test-token",repo:read.repo,commit,fetcher:async(url,opts)=>{
  calls++;assert.equal(opts.redirect,"error");assert.ok(url.startsWith("https://api.github.com/repos/montymi/sesh/"));
  if(url.endsWith("/commits/"+commit))return json({sha:commit,tree:{sha:tree}});
  if(url.endsWith("/trees/"+tree))return json({sha:tree,tree:[{path:"test.txt",type:"blob",mode,sha:blob,size:2}]});
  return json({sha:blob,encoding:"base64",content:"aGk=",size:2});
 }});
 assert.equal(await reader(read),"hi");
 assert.equal(calls,3);
 mode="120000";await assert.rejects(reader(read));
 await assert.rejects(reader({...read,path:"../test.txt"}));
 await assert.rejects(reader({...read,repo:"montymi/charon"}));
 assert.equal(calls,5);
});
test("inference reserves before upstream, refuses unknown model and failed reservation",async()=>{
 const op={kind:"model.infer",runId:"run",requestId:"request",model:"vendor/model",input:"hello",maxOutputTokens:10};
 const models={"vendor/model":{inputPerMillion:1000000,outputPerMillion:2000000,overheadTokens:64}};
 let allow=true,events=[];
 const infer=modelInference({token:"test",models,reserveSpend:async(o,cost)=>{events.push(cost);assert.equal(o,op);if(!allow)throw Error("budget");},fetcher:async(url,opts)=>{
  events.push("fetch");assert.equal(url,"https://openrouter.ai/api/v1/chat/completions");
  const body=JSON.parse(opts.body);assert.equal(body.max_tokens,10);assert.equal(body.provider.allow_fallbacks,false);assert.equal(body.provider.max_price.prompt,1);
  return json({model:op.model,choices:[{message:{content:"answer"}}]});
 }});
 assert.equal(await infer(op),"answer");
 assert.deepEqual(events,[89,"fetch"]);
 allow=false;await assert.rejects(infer(op));
 await assert.rejects(infer({...op,model:"unapproved"}));
 assert.deepEqual(events,[89,"fetch",89]);
});
