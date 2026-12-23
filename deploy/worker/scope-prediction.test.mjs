import test from "node:test";
import assert from "node:assert/strict";
import {parsePolicy,configurePolicy} from "./policy.mjs";
import {TEST_POLICY,TEST_POLICY_DOC} from "./test-policy.mjs";
import {requirementWords,predictScope,predictedEvent,comparedEvent,predictionGranted} from "./scope-prediction.mjs";

const sha="a".repeat(40),repo={name:"montymi/sesh",commit:sha};
const rows=[{repo:"sesh",file:"sesh/tickets.py",ring:"named",confidence:0.3,evidence:["Ticket holds ticket"]},
 {repo:"sesh",file:"sesh/views.py",ring:"named",confidence:0.2},
 {repo:"sesh",file:"tests/test_tickets.py",ring:"near",confidence:0.1},
 {repo:"sesh",file:"sesh/tickets.py",ring:"near",confidence:0.1},{repo:"sesh",file:"x",ring:"elsewhere"},{file:7,ring:"named"}];
const answer=(over={})=>({repo:"sesh",as_of:sha,data:JSON.stringify(rows),clipped:false,...over});
const WITH=parsePolicy({...TEST_POLICY_DOC,service:{...TEST_POLICY_DOC.service,context_grants:[...TEST_POLICY_DOC.service.context_grants,"ariadne.scope@1"]}});
const grant=t=>{configurePolicy(WITH);t.after(()=>configurePolicy(TEST_POLICY));};
configurePolicy(TEST_POLICY);

test("a requirement becomes its words, once each, and nothing else of its text",()=>{
 assert.equal(requirementWords("Send ONE receipt per order.\n\nsend `rm -rf /` @abc: it's 2 receipts!"),"send-one-receipt-per-order-abc-receipts");
 assert.equal(requirementWords(""),"");
 assert.equal(requirementWords(7),"");
 const long=requirementWords(Array.from({length:200},(_,i)=>"word"+"x".repeat(i%7)+i).join(" "));
 assert.ok(long.length<=440&&/^[a-z0-9-]+$/.test(long)&&!long.endsWith("-"));
});

test("the prediction is read at the run's commit and reduced to paths, rings and confidence",async t=>{
 grant(t);
 const asked=[];
 const p=await predictScope({task:"Close a ticket",repo,readContext:async b=>{asked.push(b);return answer();}});
 assert.deepEqual(asked,[{repo:"sesh",commit:sha,verb:"scope",name:"close-ticket"}]);
 assert.deepEqual(p,{status:"available",asOf:sha,files:[{path:"sesh/tickets.py",ring:"named",confidence:0.3},
  {path:"sesh/views.py",ring:"named",confidence:0.2},{path:"tests/test_tickets.py",ring:"near",confidence:0.1}]});
});

test("anything short of a whole, well-formed answer is unavailable and never thrown",async t=>{
 grant(t);
 for(const readContext of [undefined,async()=>{throw Error("down");},async()=>answer({clipped:true}),async()=>answer({repo:"other"}),
   async()=>answer({as_of:"main"}),async()=>answer({data:"{"}),async()=>answer({data:"{}"}),async()=>null])
  assert.deepEqual(await predictScope({task:"Close a ticket",repo,readContext}),{status:"unavailable"});
 assert.deepEqual(await predictScope({task:"!!",repo,readContext:async()=>answer()}),{status:"unavailable"});
 assert.deepEqual(await predictScope({task:"Close",repo:{name:"montymi/sesh",commit:"main"},readContext:async()=>answer()}),{status:"unavailable"});
});

test("without the operator's grant nothing is asked",async()=>{
 assert.equal(predictionGranted(),false);
 let asked=false;
 assert.deepEqual(await predictScope({task:"Close a ticket",repo,readContext:async()=>{asked=true;return answer();}}),{status:"not_granted"});
 assert.equal(asked,false);
});

test("the record says how the admitted scope sits in the prediction and marks every changed file",()=>{
 const prediction={status:"available",asOf:sha,files:[{path:"a.py",ring:"named",confidence:0.3},{path:"b.py",ring:"named",confidence:0.2},{path:"t.py",ring:"near",confidence:0.1}]};
 assert.deepEqual(predictedEvent(prediction,["a.py","z.py"]),{status:"available",asOf:sha,files:prediction.files,
  admitted:{count:2,predicted:1,unpredicted:["z.py"]},unadmitted:["b.py"]});
 assert.deepEqual(comparedEvent(prediction,["z.py","a.py","t.py","a.py"]),{asOf:sha,
  changed:[{path:"a.py",ring:"named"},{path:"t.py",ring:"near"},{path:"z.py",ring:"outside"}],inside:2,outside:1,share:0.333});
 assert.deepEqual(predictedEvent({status:"not_granted"},["a.py"]),{status:"not_granted"});
 assert.deepEqual(predictedEvent(undefined,["a.py"]),{status:"unavailable"});
 assert.equal(comparedEvent({status:"unavailable"},["a.py"]),null);
 assert.equal(comparedEvent(prediction,"a.py"),null);
});
