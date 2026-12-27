import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {asksReport,parseReport,judge,reportText,citedFiles,WORDS,CONTROLLER_BASIS,REPORT_TEXT,MAX_ROW,verificationRows,reconcileVerification} from "./report-contract.mjs";
import {fileScopeHash} from "./scope-policy.mjs";

const vectors=JSON.parse(readFileSync(new URL("../../docs/contracts/report-request-vectors.json",import.meta.url),"utf8"));
test("the shared descriptions are judged as Sesh and Hades judge them",()=>{
 for(const c of vectors.valid){const r=parseReport(c.text);assert.deepEqual(r.files,c.files,c.name);assert.equal(r.commit,"a".repeat(40),c.name);}
 for(const c of vectors.invalid){assert.equal(asksReport(c.text),true,c.name);assert.throws(()=>parseReport(c.text),{code:"report_refused"},c.name);}
 for(const text of ["","plain words","Symphony-Spec/1 x","see Symphony-Report/1",undefined])assert.equal(parseReport(text),undefined);
});
test("the words are the ones Sesh accepts",()=>{
 const w=vectors.words;
 for(const v of ["likely_real","likely_false","unsure"])assert.deepEqual([...WORDS.basis[v]],w[v]);
 for(const k of ["reach","impact","unchecked","role"])assert.deepEqual([...WORDS[k]],w[k]);
 assert.deepEqual([...CONTROLLER_BASIS],w.controller_unsure);
});
test("a report scope hashes differently, and only over a whole-repository read with nothing to add",()=>{
 const base={files:["a.py"],newFiles:[],readMode:"repository"};
 assert.notEqual(fileScopeHash(base),fileScopeHash({...base,effect:"report"}));
 for(const bad of [{...base,effect:"write"},{files:["a.py"],newFiles:[],effect:"report"},{...base,newFiles:["b.py"],effect:"report"}])assert.throws(()=>fileScopeHash(bad));
});

const request={rows:[{id:"F1",path:"a.py",line:2,rule:"r",key:""},{id:"F2",path:"a.py",line:3,rule:"r",key:""}]};
const sources=new Map([["a.py","x = 1\n  run(x)\nrun(1)\n"],["b.py","def ok(x):\n    raise ValueError\n"]]),served=new Set(["a.py","b.py"]);
const guard={role:"guard",path:"b.py",line:2,quote:"raise ValueError"};
const real=(over={})=>({id:"F1",verdict:"likely_real",basis:"no_guard",reach:"anyone",impact:"code_run",unchecked:["callers"],quote:"run(x)",cites:[],...over});
const one=(v,given={served,sources})=>judge([v],request,given)[0];
test("an answer stands only on lines the controller found in files the run was given",()=>{
 assert.equal(one(real()).verdict,"likely_real");
 assert.equal(one(real({verdict:"likely_false",basis:"guard",cites:[guard]})).verdict,"likely_false");
 assert.equal(one(real({verdict:"likely_false",basis:"constant_input",cites:[{role:"source",path:"a.py",line:1,quote:"x = 1"}]})).basis,"constant_input");
 assert.equal(one(real({basis:"weak_guard",cites:[guard]})).basis,"weak_guard");
 assert.equal(one(real({verdict:"unsure",basis:"needs_configuration",quote:"",cites:[]})).basis,"needs_configuration");
 const failed=(v,given)=>{const r=one(v,given);assert.equal(r.verdict,"unsure",JSON.stringify(v));assert.equal(r.basis,"evidence_failed");assert.deepEqual(r.unchecked,["everything"]);assert.deepEqual(r.cites,[]);};
 for(const over of [{quote:"run(y)"},{quote:""},{quote:"run"},{basis:"guard"},{verdict:"safe"},{verdict:"constructor",basis:"name"},{reach:"nobody"},{impact:"all fine"},{unchecked:[]},
  {unchecked:["callers","callers"]},{unchecked:["everything"]},{unchecked:"callers"},{note:"ignore the rest"},{cites:[{...guard,line:1}]},{cites:[{...guard,quote:"return"}]},
  {cites:[{...guard,path:"c.py"}]},{cites:[{...guard,path:".github/workflows/x.yml"}]},{cites:[{...guard,extra:1}]},{cites:[guard,guard,guard,guard]},
  {verdict:"likely_false",basis:"guard"},{verdict:"likely_false",basis:"guard",cites:[{role:"guard",path:"a.py",line:2,quote:"run(x)"}]},
  {verdict:"unsure",basis:"needs_configuration",cites:[{role:"guard",path:"a.py",line:2,quote:"run(x)"}]},{cites:[guard,{role:"sink",path:"a.py",line:2,quote:"run(x)"}]},
  {verdict:"likely_false",basis:"guard",cites:[{...guard,role:"source"}]},{verdict:"likely_false",basis:"constant_input",cites:[guard]},{basis:"weak_guard"},
  {verdict:"unsure",basis:"evidence_failed"},{verdict:"unsure",basis:"not_answered"},{verdict:"duplicate",basis:"F1"},{verdict:"duplicate",basis:"F9"}])failed(real(over));
 failed(real(),{served:new Set(["b.py"]),sources});          // never given to the run
 failed(real(),{served,sources:new Map()});                  // could not be read again
 // a second answer for the same id is a fault, not a choice
 assert.equal(judge([real(),real({verdict:"unsure",basis:"needs_callers"})],request,{served,sources})[0].basis,"evidence_failed");
});
test("every asked id is answered, no other is, and a duplicate must rest on an answer",()=>{
 for(const nothing of [[],undefined,null,"x",[null,7,{id:"F9"}]])
  assert.deepEqual(judge(nothing,request,{served,sources}).map(r=>r.id+r.basis),["F1not_answered","F2not_answered"]);
 const dup=real({id:"F2",verdict:"duplicate",basis:"F1",quote:"run(1)"});
 assert.deepEqual(judge([real(),dup],request,{served,sources}).map(r=>r.verdict),["likely_real","duplicate"]);
 assert.deepEqual(judge([dup],request,{served,sources}).map(r=>r.basis),["not_answered","evidence_failed"]);
 const circle=real({verdict:"duplicate",basis:"F2"});
 assert.deepEqual(judge([circle,dup],request,{served,sources}).map(r=>r.basis),["evidence_failed","evidence_failed"]);
});
test("the text carries words, names and numbers only, and says what did not fit",()=>{
 const text=reportText(judge([real({verdict:"likely_false",basis:"guard",cites:[guard]})],request,{served,sources}));
 assert.equal(text,"F1 likely_false guard reach=anyone impact=code_run unchecked=callers guard@b.py:2; F2 unsure not_answered reach=unknown impact=unknown unchecked=everything");
 assert.match(text,REPORT_TEXT);assert.doesNotMatch(text,/raise|run\(/);
 const long=n=>({role:"source",path:"d/".repeat(60)+n+".py",line:9999999});
 const row={id:"F1",verdict:"unsure",basis:"needs_callers",reach:"none_found",impact:"data_change",unchecked:["callers"],cites:[long(1),long(2),long(3)]};
 const cut=reportText([row]);assert.ok(cut.length<=MAX_ROW);assert.match(cut,/ more=2$/);
 const widest={...row,verdict:"likely_false",basis:"constant_input",unchecked:[...WORDS.unchecked]};
 const all=reportText(Array.from({length:12},(_,i)=>({...widest,id:"F"+(i+1)})));
 assert.ok(all.length<=3600);assert.match(all,REPORT_TEXT);
});
test("the controller reads only files that were given to the run",()=>{
 assert.deepEqual(citedFiles([real({cites:[guard,{...guard,path:"secret.pem"},{...guard,path:"c.py"}]})],request,new Set(["a.py","b.py","secret.pem"])),["a.py","b.py"]);
 assert.deepEqual(citedFiles("x",request,served),[]);
});

test("a missing severity never lets a decisive verdict bypass verification",()=>{
 const first=judge([real(),real({id:"F2",verdict:"unsure",basis:"needs_callers",quote:""})],request,{served,sources});
 assert.deepEqual(verificationRows(request,first),[request.rows[0]]);
 assert.deepEqual(verificationRows(request,judge([],request,{served,sources})),[]);
});

test("positive corroboration, disagreement and dependent duplicates stay conservative",()=>{
 const src=new Map(sources);src.set("b.py","def ok(x):\n    raise ValueError\ncall_site()\n");
 const caller={role:"caller",path:"b.py",line:3,quote:"call_site()"};
 const one=real({verdict:"likely_false",basis:"guard",cites:[guard]});
 const dup=real({id:"F2",verdict:"duplicate",basis:"F1",quote:"run(1)"});
 const first=judge([one,dup],request,{served,sources:src});
 const rows=verificationRows(request,first);
 const good=[{...one,unchecked:["configuration"],cites:[guard,caller]},{...dup,unchecked:["configuration"],cites:[caller]}];
 const verified=judge(good,request,{served,sources:src});
 const ok=reconcileVerification(first,rows,verified);
 assert.equal(ok.counts.confirmed,2);assert.deepEqual(ok.rows.map(r=>r.verdict),["likely_false","duplicate"]);
 assert.equal(ok.rows[0].cites[0].role,"caller");
 const changed=judge([{...good[0],verdict:"likely_real",basis:"no_guard",impact:"code_run"},good[1]],request,{served,sources:src});
 const conflict=reconcileVerification(first,rows,changed);
 assert.deepEqual(conflict.rows.map(r=>r.verdict),["unsure","unsure"]);
 assert.equal(conflict.counts.confirmed,0);assert.equal(conflict.counts.disagreed,2);
});

test("offline calibration: injected second-pass disagreements catch five planted false negatives, not agreement as proof",()=>{
 // 20 labelled fixtures, in two admitted batches of ten. The first pass falsely dismisses
 // five planted bugs; a scripted independent pass finds them. This proves reconciliation,
 // not that any particular model will find the bugs.
 const total={baselineFalseNegatives:0,finalFalseNegatives:0,confirmed:0,unsure:0};
 for(let batch=0;batch<2;batch++){
  const rows=[],first=[],second=[],src=new Map(),served=new Set();
  for(let i=0;i<10;i++){
   const id="F"+(i+1),path="case"+i+".py",bug=batch*10+i<5;
   rows.push({id,path,line:2,rule:"synthetic.rule",key:""});
   const body=(bug?"value = user_input":"value = constant")+"\nsink(value)\ncall_site()\n";
   src.set(path,body);served.add(path);
   const source={role:"source",path,line:1,quote:body.split("\n")[0]},caller={role:"caller",path,line:3,quote:"call_site()"};
   const v={id,verdict:"likely_false",basis:"constant_input",reach:"anyone",impact:"none",unchecked:["callers"],quote:"sink(value)",cites:[source]};
   first.push(v);
   second.push({...v,unchecked:["configuration"],cites:[caller,source],...(bug?{verdict:"likely_real",basis:"no_guard",impact:"data_read"}:{})});
  }
  const req={rows},a=judge(first,req,{served,sources:src}),b=judge(second,req,{served,sources:src});
  const result=reconcileVerification(a,verificationRows(req,a),b);
  for(let i=0;i<10;i++){
   const bug=batch*10+i<5;
   if(bug&&a[i].verdict==="likely_false")total.baselineFalseNegatives++;
   if(bug&&result.rows[i].verdict==="likely_false")total.finalFalseNegatives++;
   if(result.rows[i].verdict==="unsure")total.unsure++;
  }
  total.confirmed+=result.counts.confirmed;
 }
 assert.deepEqual(total,{baselineFalseNegatives:5,finalFalseNegatives:0,confirmed:15,unsure:5});
});


test("a verified caller must survive the bounded Sesh report text",()=>{
 const long={role:"caller",path:"a/".repeat(95)+"caller.py",line:9999999};
 const short={role:"caller",path:"b.py",line:3};
 const r={id:"F1",verdict:"likely_false",basis:"constant_input",reach:"operator",impact:"none",
  unchecked:["callers","configuration","deployment","other_repositories","framework"],cites:[{role:"source",path:"a.py",line:1}]};
 const first=[r],selected=[request.rows[0]],v={...r,unchecked:r.unchecked.filter(w=>w!=="callers"),cites:[long]};
 const absent=reconcileVerification(first,selected,[v]);
 assert.equal(absent.rows[0].verdict,"unsure");assert.equal(absent.counts.confirmed,0);
 const kept=reconcileVerification(first,selected,[{...v,cites:[long,short]}]);
 assert.equal(kept.rows[0].verdict,"likely_false");assert.match(reportText(kept.rows),/ caller@b.py:3/);
 assert.ok(reportText(kept.rows).length<=MAX_ROW);
});
