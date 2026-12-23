import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {openRunStore,BLOB_MAX_BYTES,TRACE_MAX_EVENTS,TRACE_MAX_BYTES,TRACE_KEEP_MS} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {brokerHandler} from "./broker-http.mjs";
import {summarizeCall,summarizeMessages,summarizeCompletion,createTracer,fullReasoning,PREVIEW,REASONING_PREVIEW,REASONING_MAX} from "./trace.mjs";

const call=(name,args,id="call_1")=>({id,type:"function",function:{name,arguments:typeof args==="string"?args:JSON.stringify(args)}});

test("an edit is kept as old and new text, each clipped, with its path",()=>{
 const c=summarizeCall(call("propose_edit",{path:"backend/a.py",old:"x=1",new:"x=2"}));
 assert.deepEqual(c,{name:"propose_edit",id:"call_1",path:"backend/a.py",edit:{old:"x=1",oldLength:3,new:"x=2",newLength:3}});
 const big=summarizeCall(call("propose_edit",{path:"a.py",old:"o".repeat(PREVIEW+50),new:"n".repeat(10)}));
 assert.equal(big.edit.old.length,PREVIEW);assert.equal(big.edit.oldLength,PREVIEW+50);
 const f=summarizeCall(call("propose_new_file",{path:"n.py",content:"c".repeat(PREVIEW*2)}));
 assert.equal(f.file.content.length,PREVIEW);assert.equal(f.file.length,PREVIEW*2);
 assert.equal(summarizeCall(call("read_source",{path:"a.py"})).path,"a.py");
 // arguments that are not JSON, or not an object, are kept as clipped text and never throw
 assert.equal(summarizeCall(call("odd","{not json")).args,"{not json");
 assert.equal(summarizeCall(call("odd","[1,2]")).args,"[1,2]");
 assert.equal(summarizeCall(null).name,"");
});

test("a request records only the messages added since the last one, clipped",()=>{
 const m=[{role:"system",content:"s"},{role:"user",content:"u".repeat(PREVIEW+5)},{role:"assistant",content:null,tool_calls:[call("read_source",{path:"a.py"},"c1")]},{role:"tool",tool_call_id:"c1",content:"file text"}];
 const all=summarizeMessages(m);
 assert.equal(all.length,4);
 assert.equal(all[1].preview.length,PREVIEW);assert.equal(all[1].length,PREVIEW+5);
 assert.equal(all[2].toolCalls[0].path,"a.py");
 assert.equal(all[3].toolCallId,"c1");
 assert.deepEqual(summarizeMessages(m,3).map(x=>x.role),["tool"]);
 assert.equal(summarizeMessages(m,99).length,4);        // a position that does not fit starts over
 assert.deepEqual(summarizeMessages("x"),[]);
});

test("a completion keeps its reply, its tool calls and its usage",()=>{
 const s=summarizeCompletion({choices:[{message:{role:"assistant",content:"hi",tool_calls:[call("propose_edit",{path:"a.py",old:"1",new:"2"})]},finish_reason:"tool_calls"}],usage:{prompt_tokens:10,completion_tokens:5,total_tokens:15,extra:"no"}});
 assert.equal(s.finish,"tool_calls");assert.equal(s.content,"hi");assert.equal(s.toolCalls[0].edit.new,"2");
 assert.deepEqual(s.usage,{prompt:10,completion:5,total:15});
 assert.equal(summarizeCompletion({}).contentLength,0);
 assert.equal(summarizeCompletion({choices:[{message:{content:"x"}}],usage:{prompt_tokens:-1,total_tokens:"9"}}).usage.prompt,undefined);
});

function setup(t){
 const dir=mkdtempSync(join(tmpdir(),"trace-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path);const now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+600000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
 const token=store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits:100000,reads:5,calls:5},now);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 return {get store(){return store},token,plan,path,reopen(){store.close();store=openRunStore(path);return store;}};
}

test("the store keeps a bounded, ordered, pageable trace and refuses nonsense",t=>{
 const {store,plan}=setup(t);
 assert.equal(store.recordTrace(plan.name,"model.request",{call:1}),true);
 assert.equal(store.recordTrace(plan.name,"model.response",{call:1}),true);
 assert.deepEqual(store.traceEvents(plan.name).map(e=>[e.seq,e.kind]),[[1,"model.request"],[2,"model.response"]]);
 assert.deepEqual(store.traceEvents(plan.name,1).map(e=>e.seq),[2]);
 assert.equal(store.traceEvents(plan.name,0,1).length,1);
 for(const bad of [["x","model.request"],[plan.name,"Bad Kind"],[plan.name,""],[plan.name,"a".repeat(33)],[plan.name,5],[5,"model.request"]])assert.equal(store.recordTrace(...bad,{}),false);
 for(const bad of [[plan.name,-1],[plan.name,1.5],[plan.name,0,0],[plan.name,0,501],[5]])assert.deepEqual(store.traceEvents(...bad),[]);
 assert.deepEqual(store.traceEvents("sesh-"+"d".repeat(64)),[]);
});

test("past its caps a trace keeps one truncation notice and drops the rest",t=>{
 const {store,plan}=setup(t);
 const chunk="x".repeat(1024*1024);
 let kept=0;for(let i=0;i<8;i++)if(store.recordTrace(plan.name,"model.request",{chunk}))kept++;
 assert.ok(kept>=1&&kept<8);assert.ok(kept*chunk.length<=TRACE_MAX_BYTES);
 const events=store.traceEvents(plan.name,0,500);
 assert.equal(events.filter(e=>e.kind==="trace.truncated").length,1);
 assert.equal(events.at(-1).kind,"trace.truncated");
 assert.equal(store.recordTrace(plan.name,"model.request",{a:1}),false);
 assert.equal(store.traceEvents(plan.name,0,500).filter(e=>e.kind==="trace.truncated").length,1);   // still just one
 // and by count, on a fresh run
 const b=setup(t);
 for(let i=0;i<TRACE_MAX_EVENTS;i++)b.store.recordTrace(b.plan.name,"repo.read",{i});
 assert.equal(b.store.recordTrace(b.plan.name,"repo.read",{i:-1}),false);
});

test("events older than the retention are pruned when the store opens",t=>{
 const k=setup(t);
 k.store.recordTrace(k.plan.name,"repo.read",{old:true},Date.now()-TRACE_KEEP_MS-60000);
 k.store.recordTrace(k.plan.name,"repo.read",{old:false});
 assert.equal(k.store.traceEvents(k.plan.name,0,10).length,2);
 const s=k.reopen();
 assert.deepEqual(s.traceEvents(k.plan.name,0,10).map(e=>e.data.old),[false]);
});

test("the run list carries what the broker counted",t=>{
 const k=setup(t);
 const rows=k.store.listRuns();
 assert.equal(rows.length,1);
 assert.deepEqual(Object.keys(rows[0]).sort(),["calls_left","charged_microdollars","checking","delivery","expires_at","model_calls","name","outcome","outcome_code","outcome_detail","outcome_status","pr","reads","remaining_microdollars","revision","state","ticket_id","units","updated_at"]);
 assert.equal(rows[0].calls_left,5);assert.equal(rows[0].model_calls,0);
 assert.equal(rows[0].outcome,null);assert.equal(rows[0].outcome_code,null);
 assert.deepEqual(k.store.listRuns(0),[]);assert.deepEqual(k.store.listRuns(101),[]);
 assert.equal(k.store.getRun(k.plan.name).state,"running");assert.equal(k.store.getRun("nope"),undefined);
});

async function post(handler,token,body,url){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);
 Object.assign(req,{method:"POST",url,headers:{authorization:"Bearer "+token,"content-type":"application/json"}});
 const res={headersSent:false,writeHead(s){this.status=s;this.headersSent=true;},end(b){this.body=JSON.parse(b);}};
 await handler(req,res);return res;
}

test("the broker records each model call and file read, and never a credential",async t=>{
 const k=setup(t);const url="/runs/"+k.plan.name+"/v1/chat/completions";
 const reply=(content,tool_calls)=>JSON.stringify({model:"test",choices:[{message:{role:"assistant",content,...(tool_calls?{tool_calls}:{})},finish_reason:tool_calls?"tool_calls":"stop"}],usage:{prompt_tokens:3,completion_tokens:2,total_tokens:5}});
 const replies=[reply(null,[call("propose_edit",{path:"a.py",old:"1",new:"2"})]),reply("done")];
 const handler=brokerHandler({store:k.store,readFile:async()=>"file contents",infer:async()=>replies.shift()});
 const m1=[{role:"user",content:"do it"}];
 assert.equal((await post(handler,k.token,{model:"test",messages:m1,max_tokens:10},url)).status,200);
 const m2=[...m1,{role:"assistant",content:null,tool_calls:[call("propose_edit",{path:"a.py",old:"1",new:"2"})]},{role:"tool",tool_call_id:"call_1",content:"Recorded for controller review."}];
 assert.equal((await post(handler,k.token,{model:"test",messages:m2,max_tokens:10},url)).status,200);
 assert.equal((await post(handler,k.token,{kind:"repo.read",runId:k.plan.name,repo:k.plan.repo.name,commit:k.plan.repo.commit,path:"a.py",requestId:"7".repeat(32)},"/v1/operation")).status,200);
 const ev=k.store.traceEvents(k.plan.name,0,50);
 assert.deepEqual(ev.map(e=>e.kind),["model.request","model.response","model.request","model.response","repo.read"]);
 assert.equal(ev[0].data.call,1);assert.equal(ev[0].data.new.length,1);
 assert.equal(ev[1].data.toolCalls[0].edit.new,"2");assert.equal(ev[1].data.usage.total,5);assert.ok(ev[1].data.latencyMs>=0);
 assert.equal(ev[2].data.call,2);assert.deepEqual(ev[2].data.new.map(x=>x.role),["assistant","tool"]);   // only what is new
 assert.equal(ev[4].data.path,"a.py");assert.equal(ev[4].data.bytes,13);
 assert.ok(!JSON.stringify(ev).includes(k.token));                                                        // no credential in a trace
});

test("a provider failure is recorded, and a broken trace never breaks a call",async t=>{
 const k=setup(t);const url="/runs/"+k.plan.name+"/v1/chat/completions";
 const failing=brokerHandler({store:k.store,readFile:async()=>{throw Error("x")},infer:async()=>{throw Error("secret provider error")}});
 assert.equal((await post(failing,k.token,{model:"test",messages:[{role:"user",content:"hi"}],max_tokens:10},url)).status,502);
 assert.equal((await post(failing,k.token,{kind:"repo.read",runId:k.plan.name,repo:k.plan.repo.name,commit:k.plan.repo.commit,path:"a.py",requestId:"8".repeat(32)},"/v1/operation")).status,502);
 assert.deepEqual(k.store.traceEvents(k.plan.name,0,50).map(e=>e.kind),["model.request","model.error","repo.error"]);
 assert.equal(k.store.traceEvents(k.plan.name,0,50)[1].data.stage,"provider");
 // a store whose trace write throws: the call still succeeds
 const good=JSON.stringify({model:"test",choices:[{message:{role:"assistant",content:"ok"}}]});
 const store=Object.create(k.store,{recordTrace:{value(){throw Error("disk full");}}});
 const handler=brokerHandler({store,readFile:async()=>"c",infer:async()=>good});
 assert.equal((await post(handler,k.token,{model:"test",messages:[{role:"user",content:"hi again"}],max_tokens:10},url)).status,200);
});

test("the tracer remembers a run's position and forgets old runs",()=>{
 const seen=[];const t=createTracer({recordTrace:(run,kind,data)=>seen.push([run,kind,data])});
 const chat=n=>({messages:Array.from({length:n},(_,i)=>({role:"user",content:"m"+i}))});
 assert.equal(t.request("sesh-a",{model:"m",maxTokens:5,chat:chat(2)}),1);
 assert.equal(t.request("sesh-a",{model:"m",maxTokens:5,chat:chat(5)}),2);
 assert.equal(seen[1][2].new.length,3);
 assert.equal(t.request("sesh-b",{model:"m",maxTokens:5,chat:chat(1)}),1);
 for(let i=0;i<80;i++)t.request("sesh-"+i,{model:"m",maxTokens:5,chat:chat(1)});
 assert.equal(t.request("sesh-a",{model:"m",maxTokens:5,chat:chat(1)}),1);     // forgotten: starts over, never throws
});

test("a run's outcome is recorded against its run, and nothing is recorded for a revision with no run",t=>{
 const k=setup(t);
 assert.equal(k.store.recordRunTrace(30,1,"run.outcome",{outcome:"failed",code:"worker_failed",retained:true}),true);
 assert.deepEqual(k.store.traceEvents(k.plan.name,0,5).map(e=>[e.kind,e.data.code]),[["run.outcome","worker_failed"]]);
 assert.equal(k.store.recordRunTrace(30,2,"run.outcome",{}),false);
 assert.equal(k.store.recordRunTrace(61,1,"run.outcome",{}),false);
});

test("a completion keeps the model's reasoning, clipped to its own window, and the reasoning tokens",()=>{
 const long="think ".repeat(5000);
 const s=summarizeCompletion({choices:[{message:{role:"assistant",content:"",reasoning_content:long},finish_reason:"stop"}],
  usage:{prompt_tokens:1,completion_tokens:9000,total_tokens:9001,completion_tokens_details:{reasoning_tokens:8800}}});
 assert.equal(s.reasoning.length,REASONING_PREVIEW);assert.equal(s.reasoningLength,long.length);
 assert.equal(s.usage.reasoning,8800);
 // the other field name, and a provider that sends none
 assert.equal(summarizeCompletion({choices:[{message:{content:"x",reasoning:"why"}}]}).reasoning,"why");
 assert.equal(summarizeCompletion({choices:[{message:{content:"x"}}]}).reasoning,undefined);
 assert.equal(summarizeCompletion({choices:[{message:{content:"x",reasoning_content:5}}]}).reasoning,undefined);
 assert.equal(summarizeCompletion({choices:[{message:{content:"x"}}],usage:{completion_tokens_details:{reasoning_tokens:-1}}}).usage.reasoning,undefined);
});

test("reasoning given as think tags at the start of the content is split from the answer",()=>{
 const s=summarizeCompletion({choices:[{message:{role:"assistant",content:"<think>plan the edit\nthen do it</think>\n\nDone."},finish_reason:"stop"}]});
 assert.equal(s.reasoning,"plan the edit\nthen do it");assert.equal(s.content,"Done.");assert.equal(s.contentLength,5);
 // a real reasoning field wins, and content with no tags is left alone
 assert.equal(summarizeCompletion({choices:[{message:{content:"<think>x</think>y",reasoning_content:"real"}}]}).reasoning,"real");
 const plain=summarizeCompletion({choices:[{message:{content:"no tags"}}]});assert.equal(plain.reasoning,undefined);assert.equal(plain.content,"no tags");
});

test("the complete reasoning is kept apart from the event, which carries a preview and a flag",t=>{
 const {store,plan}=setup(t);
 const long="# Plan\n"+"think ".repeat(20000);                       // about 120,000 characters
 const completion={choices:[{message:{role:"assistant",content:"done",reasoning_content:long},finish_reason:"stop"}]};
 assert.equal(fullReasoning(completion),long);
 assert.equal(fullReasoning({choices:[{message:{content:"<think>inner plan</think>\nanswer"}}]}),"inner plan");
 assert.equal(fullReasoning({choices:[{message:{content:"plain"}}]}),undefined);
 assert.equal(fullReasoning({}),undefined);
 assert.equal(fullReasoning({choices:[{message:{reasoning_content:"x".repeat(REASONING_MAX+5)}}]}).length,REASONING_MAX);
 createTracer(store).response(plan.name,1,completion,1234);
 const [e]=store.traceEvents(plan.name);
 assert.equal(e.data.reasoning.length,REASONING_PREVIEW);assert.equal(e.data.reasoningLength,long.length);assert.equal(e.data.reasoningFull,true);
 assert.equal(store.traceReasoning(plan.name,e.seq),long);               // every character
 // an event with no reasoning has no flag and nothing stored
 createTracer(store).response(plan.name,2,{choices:[{message:{content:"x"}}]},1);
 const second=store.traceEvents(plan.name,e.seq)[0];
 assert.equal(second.data.reasoningFull,undefined);assert.equal(store.traceReasoning(plan.name,second.seq),undefined);
 for(const bad of [[plan.name,0],[plan.name,-1],[plan.name,1.5],["x",1],[5,1],[plan.name,999]])assert.equal(store.traceReasoning(...bad),undefined);
 assert.equal(store.traceReasoning("sesh-"+"d".repeat(64),e.seq),undefined);   // another run's reasoning is not reachable by number
});

test("a run's reasoning has its own cap, and past it the event keeps only the preview",t=>{
 const dir=mkdtempSync(join(tmpdir(),"blobcap-")),store=openRunStore(join(dir,"runs.sqlite"),{blobMaxBytes:1000});
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const now=Date.now(),claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+600000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
 const big="y".repeat(600);
 assert.equal(store.recordTrace(plan.name,"model.response",{call:1},undefined,{reasoning:big}),true);
 assert.equal(store.recordTrace(plan.name,"model.response",{call:2},undefined,{reasoning:big}),true);   // the event is still kept
 const [a,b]=store.traceEvents(plan.name);
 assert.equal(a.data.reasoningFull,true);assert.equal(store.traceReasoning(plan.name,a.seq),big);
 assert.equal(b.data.reasoningFull,undefined);assert.equal(store.traceReasoning(plan.name,b.seq),undefined);   // 1,200 is over the 1,000 cap
 assert.ok(BLOB_MAX_BYTES>=REASONING_MAX*8);                       // the real cap holds many whole calls' reasoning
});

test("reasoning is pruned by age with the events",t=>{
 const k=setup(t);
 k.store.recordTrace(k.plan.name,"model.response",{call:1},Date.now()-TRACE_KEEP_MS-60000,{reasoning:"old thought"});
 k.store.recordTrace(k.plan.name,"model.response",{call:2},undefined,{reasoning:"new thought"});
 const s=k.reopen();
 assert.deepEqual(s.traceEvents(k.plan.name,0,10).map(e=>e.data.call),[2]);
 assert.equal(s.traceReasoning(k.plan.name,1),undefined);assert.equal(s.traceReasoning(k.plan.name,2),"new thought");
});

test("a detailed plan keeps its files and steps, bounded, and nothing else",()=>{
 const c=summarizeCall({id:"c2",function:{name:"submit_plan",arguments:JSON.stringify({files:["a.py",7,...Array(30).fill("b.py")],
  steps:["change the answer","x".repeat(900),{no:1}],extra:"SECRET"})}});
 assert.equal(c.plan.files.length,24);assert.deepEqual(c.plan.files.slice(0,2),["a.py","b.py"]);
 assert.deepEqual(c.plan.steps.map(t=>t.length),[17,400]);
 assert.equal(c.args,undefined);assert.equal(JSON.stringify(c).includes("SECRET"),false);
 assert.deepEqual(summarizeCall({function:{name:"submit_plan",arguments:"{}"}}).plan,{files:[],steps:[]});
});
test("a scope request keeps the files and the reason it asked for",()=>{
 const c=summarizeCall({id:"c1",function:{name:"request_scope",arguments:JSON.stringify({paths:["a_test.py",7],reason:"the test must change"})}});
 assert.deepEqual(c.paths,["a_test.py"]);assert.equal(c.reason,"the test must change");
 assert.equal(summarizeCall({function:{name:"read_source",arguments:'{"path":"a.py","reason":"x"}'}}).reason,undefined);
});
