import test from "node:test";
import assert from "node:assert/strict";
import {normalizeChat,chatBytes,MAX_CHAT_BYTES,MAX_CHAT_MESSAGES} from "./chat-contract.mjs";
import {subconsciousInference} from "./provider-adapters.mjs";
const model="subconscious/deepseek-v4.1-flash-marathon";
const call={id:"call_1",type:"function",function:{name:"read_file",arguments:'{"path":"a.txt"}'}};
const chat={messages:[{role:"user",content:"Read a.txt"},{role:"assistant",content:null,tool_calls:[call]},{role:"tool",tool_call_id:"call_1",content:"hello"}],tools:[{type:"function",function:{name:"read_file",parameters:{type:"object"}}}],tool_choice:"auto"};
test("structured conversation and tool results survive normalization",()=>{
 assert.deepEqual(normalizeChat(chat),chat);
 assert.equal(chatBytes(chat),Buffer.byteLength(JSON.stringify(chat)));
 for(const bad of [{...chat,stream:true},{...chat,messages:chat.messages.slice(0,2)},{...chat,messages:[{role:"tool",tool_call_id:"foreign",content:"x"}]},{...chat,messages:[{role:"user",content:"x".repeat(MAX_CHAT_BYTES)}]},{...chat,messages:Array.from({length:MAX_CHAT_MESSAGES+1},()=>({role:"user",content:"x"}))},{...chat,messages:[chat.messages[0],{role:"assistant",content:null,tool_calls:[{...call,function:{...call.function,arguments:"null"}}]},chat.messages[2]]}])assert.throws(()=>normalizeChat(bad));
});
test("a conversation with whole source files in it, as a real run has, is within the contract",()=>{
 // a run reads large files into the conversation and every model call resends all of it
 const big={...chat,messages:[...chat.messages,{role:"user",content:"line of source code\n".repeat(15000)}]};   // about 300 KB
 assert.ok(chatBytes(big)>262144&&chatBytes(big)<MAX_CHAT_BYTES);
 assert.deepEqual(normalizeChat(big),big);
 const many={...chat,messages:Array.from({length:MAX_CHAT_MESSAGES},()=>({role:"user",content:"x"}))};
 assert.equal(normalizeChat(many).messages.length,MAX_CHAT_MESSAGES);
 assert.ok(MAX_CHAT_BYTES>=8388608&&MAX_CHAT_MESSAGES>=512);
});
test("a long model reply is read in full, with time to write it; a runaway one is refused",async()=>{
 const reply=bytes=>({id:"abc",model,choices:[{message:{role:"assistant",content:"y".repeat(bytes)},finish_reason:"stop"}]});
 const infer=fetcher=>subconsciousInference({token:"fake",baseURL:"https://api.subconscious.dev/v1",model,tariff:{inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:128},reserveSpend:async()=>{},fetcher});
 const op={kind:"model.infer",model,chat,maxOutputTokens:32768,runId:"r",requestId:"q"};
 let timeout;
 const ok=await infer(async(url,opts)=>{timeout=opts.signal;return new Response(JSON.stringify(reply(300000)));})(op);   // far past the old 128 KiB
 assert.equal(JSON.parse(ok).choices[0].message.content.length,300000);
 assert.ok(timeout instanceof AbortSignal);
 await assert.rejects(infer(async()=>new Response(JSON.stringify(reply(1200000))))(op),/upstream response too large/);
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
test("the operator's thinking switch is sent to Subconscious, and unset sends nothing extra",async()=>{
 const op={kind:"model.infer",model,chat,maxOutputTokens:128,runId:"r",requestId:"q"};
 const completion={id:"abc",model,choices:[{message:{role:"assistant",content:"ok"},finish_reason:"stop"}]};
 const sent=async thinking=>{
  let body;
  const infer=subconsciousInference({token:"fake",baseURL:"https://api.subconscious.dev/v1",model,tariff:{inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:128},reserveSpend:async()=>{},
   ...(thinking===undefined?{}:{thinking}),fetcher:async(url,opts)=>{body=JSON.parse(opts.body);return new Response(JSON.stringify(completion));}});
  await infer(op);return body;
 };
 assert.deepEqual(await sent(undefined),{...chat,model,max_tokens:128,stream:false});
 assert.deepEqual((await sent("on")).chat_template_kwargs,{enable_thinking:true});
 assert.deepEqual((await sent("off")).chat_template_kwargs,{enable_thinking:false});
 assert.throws(()=>subconsciousInference({token:"fake",baseURL:"https://api.subconscious.dev/v1",model,tariff:{inputPerMillion:1,outputPerMillion:1,overheadTokens:128},reserveSpend:async()=>{},thinking:"high"}),/invalid Subconscious configuration/);
});
