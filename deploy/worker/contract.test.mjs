import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {parseContract,bindContract,testCycle} from "./contract.mjs";
import {fakePlan,passingReceipt} from "./test-support/validation.mjs";
const repo={name:"montymi/sesh",commit:"b".repeat(40)};
const scope={files:["edit.py","test_edit.py"],newFiles:[]};
const header="Symphony-Spec/1 "+repo.commit;
const text=header+"\nPRD Keep an owner's drafts safe.\nDesign Show a conflict and reload choice.\nTechnical Reject stale edits.\nB1 | edit.py | test_edit.py | Given two drafts When one changes Then stop the other";
const graph={status:"available",asOf:repo.commit,snapshot:"s1",context:JSON.stringify({repo:"sesh",commit:repo.commit,snapshot:"s1",focus:"edit.py",results:{query:{rows:[{file:"edit.py"}]},neighbors:{rows:[]},connections:{rows:[]},decisions:{rows:[]},repos:{rows:[{repo:"sesh",as_of:repo.commit}]}}})};
const bind=(s=text,a=graph)=>bindContract(parseContract(s),repo,scope,a);
test("the contract links product, design, behavior, source and test to an exact Ariadne context",()=>{
 assert.equal(parseContract("ordinary request"),undefined);
 assert.equal(bind().cases[0].test,"test_edit.py");
 for(const s of [text.replace("PRD ",""),text.replace("Design ",""),text.replace("Technical ",""),text.replace(" When "," "),text.replace("test_edit.py","edit.py"),text.replace("edit.py","other.py"),text.replace("/1","/2"),text.replace(repo.commit,"c".repeat(40)),text+"\n"+text.split("\n").at(-1)])assert.throws(()=>bind(s));
 for(const a of [{...graph,status:"unavailable"},{...graph,asOf:"c".repeat(40)},{...graph,snapshot:"old"},{...graph,context:"{}"}])assert.throws(()=>bind(text,a));
});
test("test-first requires a named candidate failure, preserves the failing test and checks production scope",()=>{
 const cycle=testCycle(bind(),{"edit.py":"old"});
 const tests={"edit.py":"old","test_edit.py":"def test_SPEC_B1(): assert False"};
 const plan=fakePlan({repo,claim:{id:1},run:"run"});
 const red=passingReceipt(plan);red.checks.at(-1).outcome="failed";
 const failure={name:"backend-tests",on:"candidate",outcome:"failed",output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"};
 assert.throws(()=>cycle.check({...tests,"edit.py":"early"}));
 assert.throws(()=>cycle.check({...tests,"test_edit.py":"unrelated"}));
 cycle.check(tests);
 for(const f of [{...failure,output:"SyntaxError"},{...failure,on:"base"},{...failure,name:"backend-install"}])assert.equal(cycle.red(tests,red,f),false);
 assert.throws(()=>cycle.finish(tests));
 assert.equal(cycle.red(tests,red,failure),true);
 assert.throws(()=>cycle.finish(tests));
 const green={...tests,"edit.py":"fixed"};
 assert.throws(()=>cycle.finish({...green,"test_edit.py":"skipped"}));
 assert.equal(cycle.finish(green).failed[0],"B1");
});
test("one failing behavior cannot stand in for the other behaviors",()=>{
 const cycle=testCycle(bind(text+"\nB7 | edit.py | test_edit.py | Given a blank title When saving Then reject"));
 const tests={"test_edit.py":"def test_SPEC_B1(): assert x\ndef test_SPEC_B7(): assert y"};
 const red=passingReceipt(fakePlan({repo,claim:{id:1},run:"run"}));red.checks.at(-1).outcome="failed";
 const f={name:"backend-tests",on:"candidate",outcome:"failed",output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"};
 assert.equal(cycle.red(tests,red,[f]),false);
 assert.equal(cycle.red(tests,red,[{...f,output:f.output+"\nFAIL: test_SPEC_B7 (suite)\nAssertionError"}]),true);
});

test("restoring trusted RED locks exactly the mapped test bytes and still requires implementation",()=>{
 const spec=bind(),initial={"edit.py":"old"},tests={...initial,"test_edit.py":"def test_SPEC_B1(): assert False"};
 const first=testCycle(spec,initial),red=passingReceipt(fakePlan({repo,claim:{id:1},run:"run"}));
 red.checks.at(-1).outcome="failed";
 assert.ok(first.red(tests,red,{...red.checks.at(-1),output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"}));
 const proof={...first.proof,redRun:"run",redRound:1};
 const resumed=testCycle(spec,initial);
 assert.throws(()=>resumed.restore({...tests,"test_edit.py":tests["test_edit.py"]+" # changed"},proof));
 assert.equal(resumed.ready,false);
 resumed.restore(tests,proof);
 assert.equal(resumed.permits("test_edit.py"),false);
 assert.equal(resumed.permits("edit.py"),true);
 assert.throws(()=>resumed.finish(tests));
 assert.throws(()=>resumed.finish({...tests,"edit.py":"fixed","test_edit.py":"skipped"}));
 assert.equal(resumed.finish({...tests,"edit.py":"fixed"}).redRun,"run");
});
