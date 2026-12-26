import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {asksReport,parseReport,judge,reportText,citedFiles,WORDS,CONTROLLER_BASIS,REPORT_TEXT,MAX_ROW} from "./report-contract.mjs";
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
