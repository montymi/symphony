import test from "node:test";
import assert from "node:assert/strict";
import {normalizeChat,chatBytes} from "./chat-contract.mjs";
import {subconsciousInference} from "./provider-adapters.mjs";
const model="subconscious/deepseek-v4.1-flash-marathon";
const call={id:"call_1",type:"function",function:{name:"read_file",arguments:'{"path":"a.txt"}'}};
const chat={messages:[{role:"user",content:"Read a.txt"},{role:"assistant",content:null,tool_calls:[call]},{role:"tool",tool_call_id:"call_1",content:"hello"}],tools:[{type:"function",function:{name:"read_file",parameters:{type:"object"}}}],tool_choice:"auto"};
test("structured conversation and tool results survive normalization",()=>{
 assert.deepEqual(normalizeChat(chat),chat);
 assert.equal(chatBytes(chat),Buffer.byteLength(JSON.stringify(chat)));
 for(const bad of [{...chat,stream:true},{...chat,messages:chat.messages.slice(0,2)},{...chat,messages:[{role:"tool",tool_call_id:"foreign",content:"x"}]},{...chat,messages:[{role:"user",content:"x".repeat(65536)}]},{...chat,messages:[chat.messages[0],{role:"assistant",content:null,tool_calls:[{...call,function:{...call.function,arguments:"null"}}]},chat.messages[2]]}])assert.throws(()=>normalizeChat(bad));
});
test("Subconscious preserves tool calls and reserves spend before upstream",async()=>{
 const events=[];
 const op={kind:"model.infer",model,chat,maxOutputTokens:128,runId:"r",requestId:"q"};
 const completion={id:"abc",model,choices:[{message:{role:"assistant",content:null,tool_calls:[call]},finish_reason:"tool_calls"}]};
 const infer=subconsciousInference({token:"fake",baseURL:"https://api.subconscious.dev/v1",model,tariff:{inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:128},reserveSpend:async(o,cost)=>{assert.equal(o,op);assert.ok(cost>0);events.push("reserve");},fetcher:async(url,opts)=>{
  events.push("fetch");assert.equal(url,"https://api.subconscious.dev/v1/chat/completions");assert.equal(opts.redirect,"error");
  assert.deepEqual(JSON.parse(opts.body),{...chat,model,max_tokens:128,stream:false});
  return new Response(JSON.stringify(completion));
 }});
 assert.deepEqual(JSON.parse(await infer(op)),completion);
 assert.deepEqual(events,["reserve","fetch"]);
 await assert.rejects(infer({...op,model:"other"}));
 assert.deepEqual(events,["reserve","fetch"]);
});
test("failed spend reservation prevents network access",async()=>{
 const infer=subconsciousInference({token:"fake",baseURL:"https://api.subconscious.dev/v1",model,tariff:{inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:128},reserveSpend:async()=>{throw Error("budget");},fetcher:async()=>assert.fail("network must not run")});
 await assert.rejects(infer({kind:"model.infer",model,chat,maxOutputTokens:128}));
});
