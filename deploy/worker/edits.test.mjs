import test from "node:test";
import assert from "node:assert/strict";
import {applyEdits,withinReplacementLimits,MAX_EDITS,MAX_FILE_BYTES,MAX_REPLACEMENT_BYTES,MAX_EDIT_SIDE_BYTES,MAX_NEW_FILE_BYTES} from "./edits.mjs";

const originals={"a.py":"one\ntwo\nthree\n","b.py":"alpha\nbeta\n"};
const base={files:["a.py","b.py"],addable:["n.py"],originals};
const apply=(edits,extra={})=>applyEdits({...base,edits,...extra});
const refused=(edits,extra)=>assert.throws(()=>apply(edits,extra),/invalid worker edits/);

test("edits are applied to the original text, in order, and only changed files are returned",()=>{
 assert.deepEqual(apply([{path:"a.py",old:"two",new:"2"}]),{"a.py":"one\n2\nthree\n"});
 // a later edit sees the result of an earlier one
 assert.deepEqual(apply([{path:"a.py",old:"two",new:"2"},{path:"a.py",old:"2\nthree",new:"3"}]),{"a.py":"one\n3\n"});
 assert.deepEqual(apply([{path:"a.py",old:"one",new:"1"},{path:"b.py",old:"beta",new:"b"}]),{"a.py":"1\ntwo\nthree\n","b.py":"alpha\nb\n"});
 // an edit that undoes another changes nothing, so the file is not returned
 assert.deepEqual(apply([{path:"a.py",old:"two",new:"2"},{path:"a.py",old:"2",new:"two"},{path:"b.py",old:"beta",new:"b"}]),{"b.py":"alpha\nb\n"});
});

test("an approved new file is added as complete text",()=>{
 assert.deepEqual(apply([{path:"a.py",old:"two",new:"2"}],{newFiles:{"n.py":"print(1)\n"}}),{"a.py":"one\n2\nthree\n","n.py":"print(1)\n"});
 assert.deepEqual(apply([],{newFiles:{"n.py":"x\n"}}),{"n.py":"x\n"});
});

test("text that is missing or ambiguous is refused, never guessed",()=>{
 refused([{path:"a.py",old:"absent",new:"x"}]);
 refused([{path:"a.py",old:"t",new:"x"}]);              // "two" and "three" both match
 refused([{path:"a.py",old:"two",new:"2"},{path:"a.py",old:"two",new:"x"}]);   // already gone
 refused([{path:"a.py",old:"",new:"x"}]);
 refused([{path:"a.py",old:"two",new:"two"}]);
});

test("an edit may touch only an admitted existing file the controller read",()=>{
 refused([{path:"c.py",old:"x",new:"y"}]);               // not admitted
 refused([{path:"n.py",old:"x",new:"y"}]);               // admitted only as a new file
 refused([{path:"../a.py",old:"one",new:"x"}]);
 assert.throws(()=>applyEdits({...base,originals:{"b.py":"alpha\n"},edits:[{path:"a.py",old:"one",new:"x"}]}),/invalid worker edits/);
 assert.throws(()=>applyEdits({...base,originals:{"a.py":null},edits:[{path:"a.py",old:"one",new:"x"}]}),/invalid worker edits/);
});

test("the shape of an edit is exact",()=>{
 const e={path:"a.py",old:"two",new:"2"};
 for(const bad of [null,[],"x",{...e,extra:1},{path:"a.py",old:"two"},{path:"a.py",new:"2"},{...e,old:5},{...e,new:null},{...e,path:5},{...e,new:"x\u0000"},{...e,old:"two\u0000"}])refused([bad]);
 for(const bad of [undefined,null,"x",{}])refused(bad);
 assert.throws(()=>applyEdits({...base,edits:[],newFiles:[]}),/invalid worker edits/);
 assert.throws(()=>applyEdits({...base,edits:[],newFiles:null}),/invalid worker edits/);
 assert.throws(()=>applyEdits({edits:[]}),/invalid worker edits/);
});

test("sizes are bounded on every side",()=>{
 const big="y".repeat(MAX_EDIT_SIDE_BYTES+1);
 refused([{path:"a.py",old:"two",new:big}]);
 refused([{path:"a.py",old:big,new:"x"}]);
 refused(Array.from({length:MAX_EDITS+1},(_,i)=>({path:"a.py",old:"two",new:"t"+i})));
 // a file cannot grow past the per-file limit by many small edits: each edit here is valid and unique
 const o={"a.py":"M0\n"},steps=[];
 for(let i=0;i<20;i++)steps.push({path:"a.py",old:"M"+i+"\n",new:"z".repeat(MAX_EDIT_SIDE_BYTES-10)+"\nM"+(i+1)+"\n"});
 assert.ok(applyEdits({files:["a.py"],originals:o,edits:steps.slice(0,10)})["a.py"].length>100000);   // 10 fit
 assert.throws(()=>applyEdits({files:["a.py"],originals:o,edits:steps}),/invalid worker edits/);        // 20 do not
 refused([],{newFiles:{"n.py":"x".repeat(MAX_NEW_FILE_BYTES+1)}});
 assert.ok(MAX_FILE_BYTES<=MAX_REPLACEMENT_BYTES);
});

test("new files: only admitted new paths, never an existing one, never also edited, never empty",()=>{
 for(const nf of [{"a.py":"x"},{"c.py":"x"},{"n.py":""},{"n.py":5},{"n.py":"x\u0000"},{"../n.py":"x"}])refused([{path:"b.py",old:"beta",new:"b"}],{newFiles:nf});
 assert.throws(()=>applyEdits({...base,addable:["n.py","m.py"],edits:[],newFiles:{"n.py":"1","a.py":"2"}}),/invalid worker edits/);
});

test("a proposal that changes nothing is refused",()=>{
 refused([]);
 refused([{path:"a.py",old:"two",new:"2"},{path:"a.py",old:"2",new:"two"}]);
});

test("withinReplacementLimits bounds the final text the validation and the writer take",()=>{
 assert.equal(withinReplacementLimits({"a.py":"x".repeat(MAX_FILE_BYTES)}),true);
 assert.equal(withinReplacementLimits({"a.py":"x".repeat(MAX_FILE_BYTES+1)}),false);
 assert.equal(withinReplacementLimits(Object.fromEntries(Array.from({length:5},(_,i)=>["f"+i,"x".repeat(MAX_FILE_BYTES)]))),false);
 for(const bad of [null,[],"x",{a:5},{a:null}])assert.equal(withinReplacementLimits(bad),false);
 assert.equal(withinReplacementLimits({}),true);
});
