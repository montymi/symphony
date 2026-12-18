import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Readable} from "node:stream";
import {openRunStore,SETTLE_FLOOR_PERCENT} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {brokerHandler} from "./broker-http.mjs";
import {readUsage,actualCost,compositionOf,subconsciousInference} from "./provider-adapters.mjs";

function setup(t,budget=1000000){
 const dir=mkdtempSync(join(tmpdir(),"settle-")),path=join(dir,"runs.sqlite");
 const store=openRunStore(path),now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+600000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
 const token=store.grantBroker(plan.name,{models:["test"],maxOutputTokens:10,totalUnits:100000000,reads:5,calls:1000},now);
 store.grantSpend(plan.name,budget,now);
 t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 let n=0;
 // one reserved model call, as the broker makes it: authorized, then its worst-case cost held against the budget
 const reserve=(cost,id=String(++n).padStart(32,"0"))=>{
  const op=store.authorizeBroker(token,{runId:plan.name,kind:"model.infer",model:"test",input:"hi",maxOutputTokens:10,requestId:id},now);
  store.reserveSpend(op,cost,now);return op;
 };
 const remaining=()=>store.usageForRun(plan.name).totals.remainingMicrodollars;
 return {store,token,plan,reserve,remaining};
}

test("a call is settled to what it cost and the unused reservation comes back",t=>{
 const k=setup(t,10000);
 const op=k.reserve(1000);assert.equal(k.remaining(),9000);
 const row=k.store.settleSpend(op,{actual:400,usage:{prompt:900,completion:100,total:1000,cached:200,reasoning:30},meta:{model:"m",maxTokens:10,conversationBytes:5000,finishReason:"tool_calls",latencyMs:1234,toolCalls:[{name:"read_source",path:"a.py",argsBytes:20}],composition:{user:4000,tool:900}}});
 assert.equal(row.settlement,"settled");assert.equal(row.reserved_microdollars,1000);assert.equal(row.charged_microdollars,400);assert.equal(row.refunded_microdollars,600);
 assert.equal(row.reason,"");assert.equal(row.call_no,1);
 assert.deepEqual([row.prompt_tokens,row.completion_tokens,row.total_tokens,row.cached_tokens,row.reasoning_tokens],[900,100,1000,200,30]);
 assert.equal(k.remaining(),9600);
 const u=k.store.usageForRun(k.plan.name);
 assert.deepEqual(u.calls[0].tool_calls,[{name:"read_source",path:"a.py",argsBytes:20}]);assert.deepEqual(u.calls[0].composition,{user:4000,tool:900});
 assert.equal(u.calls[0].latency_ms,1234);assert.equal(u.calls[0].finish_reason,"tool_calls");
});

test("settling twice changes nothing: one settlement per request",t=>{
 const k=setup(t,10000);const op=k.reserve(1000);
 const first=k.store.settleSpend(op,{actual:400});
 assert.deepEqual(k.store.settleSpend(op,{actual:1}),first);                 // the second answer is the first row
 assert.deepEqual(k.store.settleSpend(op,{actual:null,reason:"no_usage"}),first);
 assert.equal(k.remaining(),9600);assert.equal(k.store.usageForRun(k.plan.name).calls.length,1);
});

test("without a usable report the whole reservation stands",t=>{
 const k=setup(t,10000);const op=k.reserve(1000);
 const row=k.store.settleSpend(op,{actual:null,reason:"no_usage"});
 assert.deepEqual([row.settlement,row.reason,row.charged_microdollars,row.refunded_microdollars],["kept","no_usage",1000,0]);
 assert.equal(k.remaining(),9000);
 assert.equal(k.store.settleSpend(k.reserve(500),{}).reason,"");             // no reason given is still a kept call
});

test("a report below the floor is charged the floor: a guard against our own unit mistakes",t=>{
 const k=setup(t,10000000);const op=k.reserve(1000000);
 const row=k.store.settleSpend(op,{actual:5});
 assert.deepEqual([row.settlement,row.reason,row.charged_microdollars,row.refunded_microdollars],["settled","floor",1000000*SETTLE_FLOOR_PERCENT/100,999000]);
 assert.equal(SETTLE_FLOOR_PERCENT,0.1);
 // exactly at the floor is not floored
 assert.equal(k.store.settleSpend(k.reserve(1000000),{actual:1000}).reason,"");
 assert.equal(k.store.settleSpend(k.reserve(7),{actual:1}).charged_microdollars,1);   // ceil(0.007)=1: a call is never free
});
test("a call with a cached prompt is charged what it cost, not a share of the worst case",t=>{
 // The last call of revision 9 of #30: 76,431 prompt tokens (75,776 cached), 147 completion, reserved 256,843.
 const tariff={inputPerMillion:300000,outputPerMillion:1200000,cachedInputPerMillion:7000};
 const actual=actualCost({prompt:76431,completion:147,total:76578,cached:75776},tariff);
 assert.equal(actual,904);
 const k=setup(t,10000000);const op=k.reserve(256843);
 const row=k.store.settleSpend(op,{actual});
 assert.deepEqual([row.settlement,row.reason,row.charged_microdollars],["settled","",904]);
 assert.equal(row.refunded_microdollars,256843-904);
});

test("past its reservation a call is an overrun: debited as far as the budget goes, and the run is revoked",t=>{
 const k=setup(t,1500);const op=k.reserve(1000);
 const row=k.store.settleSpend(op,{actual:1400});
 assert.deepEqual([row.settlement,row.reason,row.charged_microdollars,row.refunded_microdollars],["overrun","overrun",1400,0]);
 assert.equal(k.remaining(),100);                                              // 500 left, 400 more debited
 assert.throws(()=>k.reserve(10),/./);                                         // the grant is revoked: no further calls
 // an overrun larger than what is left leaves zero, never a negative budget
 const j=setup(t,1100);const o=j.reserve(1000);
 assert.equal(j.store.settleSpend(o,{actual:5000}).charged_microdollars,5000);
 assert.equal(j.remaining(),0);
});

test("only a reserved call can be settled, with a whole positive cost",t=>{
 const k=setup(t,10000);const other=setup(t,10000);
 const op=k.reserve(1000);
 const stray={...op,requestId:"f".repeat(32)};
 assert.throws(()=>k.store.settleSpend(stray,{actual:1}),/settlement denied/);
 assert.throws(()=>other.store.settleSpend(op,{actual:1}),/settlement denied/);   // another store has no such reservation
 for(const bad of [0,-1,1.5,"7",NaN,Infinity,2**60])assert.throws(()=>k.store.settleSpend(op,{actual:bad}),/settlement denied/);
 assert.throws(()=>k.store.settleSpend(op,{actual:5,reason:7}),/settlement denied/);
 assert.throws(()=>k.store.settleSpend(null,{}),/settlement denied/);
 assert.throws(()=>k.store.settleSpend({...op,kind:"repo.read"},{actual:5}),/settlement denied/);
 assert.equal(k.remaining(),9000);assert.equal(k.store.usageForRun(k.plan.name).calls.length,0);   // nothing was half done
});

test("the run's totals count settled, kept and still-held calls",t=>{
 const k=setup(t,100000);
 const a=k.reserve(1000),b=k.reserve(2000),c=k.reserve(3000);k.reserve(4000);          // the fourth is never settled
 k.store.settleSpend(a,{actual:300,usage:{prompt:80,completion:20,total:100,cached:10}});
 k.store.settleSpend(b,{actual:null,reason:"invalid_usage"});
 k.store.settleSpend(c,{actual:1200,usage:{prompt:900,completion:100,total:1000}});
 const {calls,totals}=k.store.usageForRun(k.plan.name);
 assert.deepEqual(calls.map(x=>[x.call_no,x.settlement]),[[1,"settled"],[2,"kept"],[3,"settled"]]);
 assert.deepEqual([totals.calls,totals.reserved,totals.charged,totals.refunded],[3,6000,3500,2500]);
 assert.deepEqual([totals.prompt,totals.completion,totals.total,totals.cached],[980,120,1100,10]);
 assert.deepEqual([totals.unsettledCalls,totals.heldMicrodollars],[1,4000]);
 assert.equal(totals.remainingMicrodollars,100000-1000-2000-3000-4000+700+0+1800);
 assert.deepEqual(k.store.usageForRun("sesh-"+"d".repeat(64)).calls,[]);assert.equal(k.store.usageForRun(5).totals,null);
 assert.equal(k.store.listRuns()[0].charged_microdollars,3500);assert.equal(k.store.listRuns()[0].remaining_microdollars,k.remaining());
});

// A small seeded generator, so a failing sequence can be replayed.
const rng=seed=>()=>{seed=(seed*1664525+1013904223)>>>0;return seed/2**32;};
test("conservation: granted = remaining + charged(settled) + reserved(unsettled), through any sequence of calls",t=>{
 for(const seed of [1,2,3,7,42]){
  const R=rng(seed),granted=50000,k=setup(t,granted),ops=[];
  const invariant=()=>{
   const u=k.store.usageForRun(k.plan.name),{remainingMicrodollars:rem}=u.totals;
   assert.ok(rem>=0,"remaining never negative");
   const settled=u.calls.reduce((n,c)=>n+c.charged_microdollars,0);
   assert.equal(granted,rem+settled+u.totals.heldMicrodollars,"seed "+seed);
   for(const c of u.calls){assert.ok(c.settlement==="overrun"||c.charged_microdollars<=c.reserved_microdollars);assert.ok(c.refunded_microdollars<=c.reserved_microdollars);}
  };
  for(let i=0;i<150;i++){
   const r=R();
   if(r<0.45||ops.length===0){
    try{ops.push(k.reserve(1+Math.floor(R()*900)));}catch{/* budget exhausted or revoked: refused, nothing held */}
   }else{
    const op=ops[Math.floor(R()*ops.length)],roll=R();
    const actual=roll<0.15?null:roll<0.25?1+Math.floor(R()*5):roll<0.35?undefined:1+Math.floor(R()*1000);
    try{k.store.settleSpend(op,actual===undefined?{actual:null,reason:"invalid_usage"}:{actual});}catch{/* never */assert.fail("settle of a reserved call threw");}
   }
   invariant();
  }
 }
});

test("usage is read strictly: anything odd keeps the whole reservation",()=>{
 assert.deepEqual(readUsage({prompt_tokens:100,completion_tokens:20,total_tokens:120}),{usage:{prompt:100,completion:20,total:120}});
 assert.deepEqual(readUsage({prompt_tokens:100,completion_tokens:20}).usage,{prompt:100,completion:20,total:120});
 const full=readUsage({prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:60},completion_tokens_details:{reasoning_tokens:5}});
 assert.deepEqual(full.usage,{prompt:100,completion:20,total:120,cached:60,reasoning:5});
 assert.equal(readUsage({prompt_tokens:100,completion_tokens:20,cached_tokens:7}).usage.cached,7);
 assert.equal(readUsage({prompt_tokens:100,completion_tokens:20,completion_tokens_details:{reasoning_tokens:999}}).usage.reasoning,undefined);   // informational: dropped, not fatal
 for(const missing of [undefined,null])assert.deepEqual(readUsage(missing),{reason:"no_usage"});
 for(const bad of ["x",[],5,{},{prompt_tokens:1},{completion_tokens:1},{prompt_tokens:-1,completion_tokens:1},{prompt_tokens:1.5,completion_tokens:1},
   {prompt_tokens:"1",completion_tokens:1},{prompt_tokens:2**31,completion_tokens:1},{prompt_tokens:1,completion_tokens:NaN},
   {prompt_tokens:10,completion_tokens:5,total_tokens:99},{prompt_tokens:10,completion_tokens:5,cached_tokens:11},{prompt_tokens:10,completion_tokens:5,cached_tokens:-1}])
  assert.deepEqual(readUsage(bad),{reason:"invalid_usage"},JSON.stringify(bad));
});

test("the cost is each side rounded up at the operator's tariff, and never zero",()=>{
 const tariff={inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:4096};
 assert.equal(actualCost({prompt:100000,completion:2000},tariff),30000+2400);
 assert.equal(actualCost({prompt:1,completion:1},tariff),1+2);                 // ceil(0.3)+ceil(1.2)
 assert.equal(actualCost({prompt:0,completion:0},tariff),1);                   // a call is never free
 assert.equal(actualCost({prompt:3,completion:0},tariff),1);
 // cached tokens cost the full input rate unless a cached rate is given, and never more than the input rate
 assert.equal(actualCost({prompt:100000,completion:0,cached:100000},tariff),30000);
 assert.equal(actualCost({prompt:100000,completion:0,cached:100000},{...tariff,cachedInputPerMillion:30000}),3000);
 assert.equal(actualCost({prompt:100000,completion:0,cached:40000},{...tariff,cachedInputPerMillion:30000}),18000+1200);
 assert.equal(actualCost({prompt:100000,completion:0,cached:100000},{...tariff,cachedInputPerMillion:900000}),30000);
});

test("a conversation's bytes are divided by who said what, and the tool definitions",()=>{
 const c=compositionOf({messages:[{role:"system",content:"s"},{role:"user",content:"hello"},{role:"tool",content:"x".repeat(100)},{role:"tool",content:"y"}],tools:[{type:"function"}]});
 assert.deepEqual(Object.keys(c).sort(),["system","tool","tools","user"]);
 assert.ok(c.tool>100&&c.user>5&&c.tools>0);
 assert.deepEqual(compositionOf({messages:[{role:"user",content:"a"}]}),{user:Buffer.byteLength(JSON.stringify({role:"user",content:"a"}))});
});

async function post(handler,token,body,url){
 const req=Readable.from([Buffer.from(JSON.stringify(body))]);
 Object.assign(req,{method:"POST",url,headers:{authorization:"Bearer "+token,"content-type":"application/json"}});
 const res={headersSent:false,writeHead(s){this.status=s;this.headersSent=true;},end(b){this.body=JSON.parse(b);}};
 await handler(req,res);return res;
}
const TARIFF={inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:4096};
function modelOver(k,{settle=true,usage={prompt_tokens:20,completion_tokens:5},noUsage=false,order=[]}={}){
 const fetcher=async()=>{order.push("fetch");return new Response(JSON.stringify({model:"test",choices:[{message:{role:"assistant",content:"ok",tool_calls:[{id:"c1",type:"function",function:{name:"read_source",arguments:JSON.stringify({path:"a.py"})}}]},finish_reason:"tool_calls"}],...(noUsage?{}:{usage})}));};
 const infer=subconsciousInference({token:"t",baseURL:"https://api.example.com/v1",model:"test",tariff:TARIFF,settle,fetcher,
  reserveSpend:(op,c)=>k.store.reserveSpend(op,c),settleSpend:(op,o)=>{order.push("settle");return k.store.settleSpend(op,o);}});
 return brokerHandler({store:k.store,readFile:async()=>"x",infer});
}
const chatBody=content=>({model:"test",messages:[{role:"user",content}],max_tokens:10});

test("settling to real usage is what lets a run go on: the same budget buys more calls",async t=>{
 // each call reserves (bytes + 4096 overhead) * 0.3 + 10 * 1.2 microdollars, about 1230; the budget holds only two
 const url=n=>"/runs/"+n.plan.name+"/v1/chat/completions";
 const tight=setup(t,2600);
 const refusing=modelOver(tight,{settle:false});
 assert.equal((await post(refusing,tight.token,chatBody("one"),url(tight))).status,200);
 assert.equal((await post(refusing,tight.token,chatBody("two"),url(tight))).status,200);
 assert.equal((await post(refusing,tight.token,chatBody("three"),url(tight))).status,502);       // out of reserved budget
 const settled=setup(t,2600),handler=modelOver(settled);
 for(const word of ["a","b","c","d","e","f"])assert.equal((await post(handler,settled.token,chatBody(word),url(settled))).status,200,word);
 const u=settled.store.usageForRun(settled.plan.name);
 assert.equal(u.calls.length,6);assert.ok(u.totals.charged<u.totals.reserved);
 assert.deepEqual([u.calls[0].prompt_tokens,u.calls[0].completion_tokens],[20,5]);
 assert.equal(u.calls[0].tool_calls[0].path,"a.py");assert.equal(u.calls[0].finish_reason,"tool_calls");assert.ok(u.calls[0].composition.user>0);
 assert.equal(u.totals.remainingMicrodollars,2600-u.totals.charged);                              // nothing is held: every call settled
});

test("the credit is in the ledger before the worker gets its answer",async t=>{
 const k=setup(t,100000),order=[];
 const handler=modelOver(k,{order});
 const res=await post(handler,k.token,chatBody("x"),"/runs/"+k.plan.name+"/v1/chat/completions");
 assert.equal(res.status,200);assert.deepEqual(order,["fetch","settle"]);
 assert.equal(k.store.usageForRun(k.plan.name).calls.length,1);                                   // already there when the response is built
});

test("no report, an odd report or settling switched off keeps the reservation, and the call still succeeds",async t=>{
 for(const [label,opts,reason] of [["no usage",{noUsage:true},"no_usage"],["odd usage",{usage:{prompt_tokens:-5,completion_tokens:1}},"invalid_usage"],["off",{settle:false},"disabled"]]){
  const k=setup(t,100000),handler=modelOver(k,opts);
  const res=await post(handler,k.token,chatBody("x"),"/runs/"+k.plan.name+"/v1/chat/completions");
  assert.equal(res.status,200,label);
  const row=k.store.usageForRun(k.plan.name).calls[0];
  assert.deepEqual([row.settlement,row.reason,row.refunded_microdollars],["kept",reason,0],label);
  assert.equal(row.charged_microdollars,row.reserved_microdollars,label);
 }
});

test("a settlement that fails never fails the call, and the reservation stands",async t=>{
 const k=setup(t,100000);
 const infer=subconsciousInference({token:"t",baseURL:"https://api.example.com/v1",model:"test",tariff:TARIFF,
  fetcher:async()=>new Response(JSON.stringify({model:"test",choices:[{message:{role:"assistant",content:"ok"},finish_reason:"stop"}],usage:{prompt_tokens:20,completion_tokens:5}})),
  reserveSpend:(op,c)=>k.store.reserveSpend(op,c),settleSpend:()=>{throw Error("disk full");}});
 const res=await post(brokerHandler({store:k.store,readFile:async()=>"x",infer}),k.token,chatBody("x"),"/runs/"+k.plan.name+"/v1/chat/completions");
 assert.equal(res.status,200);
 const u=k.store.usageForRun(k.plan.name);
 assert.equal(u.calls.length,0);assert.equal(u.totals.unsettledCalls,1);assert.ok(u.totals.heldMicrodollars>0);   // visible as held, never lost
});
