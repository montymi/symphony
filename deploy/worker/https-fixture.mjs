// Integration fixture only. Never deployed, no upstream credentials or actual repo.
import "./use-test-policy.mjs";
import {readFileSync} from "node:fs";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {createBrokerServer} from "./broker-http.mjs";
import {subconsciousInference} from "./provider-adapters.mjs";
const dir=process.argv[2], model="subconscious/deepseek-v4.1-flash-marathon";
const now=Date.now(),claim={service:"symphony",id:1,claim_id:1,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),nonce:"b".repeat(32),expires_at:new Date(now+120000).toISOString()};
const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
const store=openRunStore(dir+"/runs.sqlite");
store.reserve(plan,claim,now);store.mark("starting",plan.name,"reserved",now);store.mark("running",plan.name,"starting",now);
const token=store.grantBroker(plan.name,{models:[model],maxOutputTokens:2048,totalUnits:500000,reads:1,calls:3,files:["a.py"]},now);
store.grantSpend(plan.name,1000000,now);
let n=0,reads=0;
const infer=subconsciousInference({token:"fixture",baseURL:"https://api.subconscious.dev/v1",model,
 tariff:{inputPerMillion:300000,outputPerMillion:1200000,overheadTokens:128},reserveSpend:(op,cost)=>store.reserveSpend(op,cost),
 settleSpend:(op,usage)=>store.settleSpend(op,usage),
 fetcher:async(_url,opts)=>{
 const body=JSON.parse(opts.body),i=n++;
 if(i===0)await new Promise(r=>setTimeout(r,50)); // The worker loses the acknowledgement while this is in flight.
 if(body.model!==model||!body.tools.some(t=>t.function.name==="read_source")||body.stream!==false)throw Error("wire mismatch");
 if(i===1&&!body.messages.some(m=>m.role==="tool"&&m.content.includes("answer = 1")))throw Error("missing read result");
 if(i===2&&!body.messages.some(m=>m.role==="tool"&&m.content.includes("Recorded for controller review")))throw Error("missing proposal result");
 const call=i===0?["read_source",{path:"a.py"}]:i===1?["propose_edit",{path:"a.py",old:"answer = 1",new:"answer = 2"}]:null;
 const message=call?{role:"assistant",content:null,tool_calls:[{id:"call_"+i,type:"function",function:{name:call[0],arguments:JSON.stringify(call[1])}}]}:{role:"assistant",content:"Done"};
 return new Response(JSON.stringify({id:"fixture-"+i,object:"chat.completion",created:1,model,choices:[{index:0,message,finish_reason:call?"tool_calls":"stop"}],usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120}}));
 }});
const server=createBrokerServer({key:readFileSync(dir+"/key.pem"),cert:readFileSync(dir+"/cert.pem")},{store,infer,readFile:async op=>{if(op.path!=="a.py")throw Error("wrong path");reads++;return "answer = 1\n";}});
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({broker:"https://127.0.0.1:"+server.address().port,run:plan.name,repo:plan.repo.name,commit:plan.repo.commit,token})));
process.on("SIGTERM",()=>{store.revokeBroker(plan.name);server.close(()=>{store.close();process.exit(n===3&&reads===1?0:1);});});
