import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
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

test("RED associates a reporter's assertion with its own test, never a title, traceback, or neighboring failure",()=>{
 const cycle=testCycle(bind(text+"\nB8 | edit.py | test_edit.py | Given padding When saving Then preserve it"));
 const matches=output=>cycle.matches({name:"tests",on:"candidate",outcome:"failed",output});
 assert.deepEqual(matches("  ● Tickets › SPEC_B1 conflict\n\n    TypeError: broken\n    > 12 | expect(x)\n  ● Tickets › SPEC_B8 roundtrip\n\n    expect(received).toEqual(expected)"),["B8"]);
 assert.deepEqual(matches("  ● SPEC_B1\n    Unable to find role=alert\n  ● unrelated\n    expect(received).toBe(expected)"),[]);
 assert.deepEqual(matches("  ● SPEC_B1\n    Expected: false\n  ● SPEC_B8\n    expect(received).toBeTruthy()"),["B1","B8"]);
 assert.deepEqual(matches("FAIL: test_SPEC_B1\nNameError: typo\nFAIL: test_unrelated\nAssertionError"),[]);
 assert.deepEqual(matches("ERROR: test_SPEC_B1\nAssertionError\nFAIL: test_SPEC_B8\nAssertionError: 1 != 2"),["B8"]);
 assert.deepEqual(matches("FAILED tests.py::test_SPEC_B1 - assert 1 == 2\nFAILED tests.py::test_SPEC_B8 - ValueError: invalid"),["B1"]);
 assert.deepEqual(matches("● SPEC_B1title\n    expect(received).toEqual(expected)"),[]);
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
 assert.equal(resumed.permits("test_edit.py"),true);
 assert.equal(resumed.permits("edit.py"),true);
 assert.equal(resumed.unchanged(tests),true);
 assert.deepEqual(resumed.redView({...tests,"edit.py":"fixed"}),tests);
 // A changed test has no proof: it cannot finish until it has failed again with the sources as they were.
 const changed={...tests,"test_edit.py":tests["test_edit.py"]+" # corrected","edit.py":"fixed"};
 assert.throws(()=>resumed.finish(changed));
 assert.throws(()=>resumed.finish(tests));
 assert.throws(()=>resumed.finish({...tests,"edit.py":"fixed","test_edit.py":"skipped"}));
 assert.equal(resumed.finish({...tests,"edit.py":"fixed"}).redRun,"run");
});

test("a refusal names the rule that refused, so a run says why it stopped",()=>{
 const rule=fn=>{try{fn();}catch(e){assert.equal(e.code,"contract_refused");return e.detail;}return undefined;};
 const tests={"edit.py":"old","test_edit.py":"def test_SPEC_B1(): assert False"};
 const fresh=()=>testCycle(bind(),{"edit.py":"old"});
 assert.equal(rule(()=>parseContract(header+"\nPRD x\nDesign y\nB1 | a | b | c")),"spec_header");
 assert.equal(rule(()=>parseContract(text+"\nB1 | edit.py | test_edit.py | Given a When b Then c")),"spec_row");
 assert.equal(rule(()=>bindContract(parseContract(text),{...repo,commit:"c".repeat(40)},scope,graph)),"spec_base_stale");
 assert.equal(rule(()=>bind(text,{...graph,status:"stale"})),"graph_not_current");
 assert.equal(rule(()=>bindContract(parseContract(text),repo,{files:["edit.py"],newFiles:[]},graph)),"spec_files_unapproved");
 assert.equal(rule(()=>fresh().check({...tests,"edit.py":"early"})),"source_edit_before_red");
 assert.equal(rule(()=>fresh().check({...tests,"test_edit.py":"unrelated"})),"test_tag_missing");
 assert.equal(rule(()=>fresh().finish(tests)),"red_never_recorded");
 const cycle=fresh(),red=passingReceipt(fakePlan({repo,claim:{id:1},run:"run"}));red.checks.at(-1).outcome="failed";
 assert.equal(cycle.red(tests,red,{name:"backend-tests",on:"candidate",outcome:"failed",output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"}),true);
 assert.equal(rule(()=>cycle.finish(tests)),"no_source_change");
 assert.equal(rule(()=>cycle.finish({...tests,"edit.py":"fixed","test_edit.py":"def test_SPEC_B1(): pass"})),"tests_changed_after_red");
 assert.equal(rule(()=>cycle.check({...tests,"other.py":"x"})),"edit_outside_spec");
 // Every rule fits the outcome's detail field, which is all the trace keeps of it.
 for(const name of readFileSync(new URL("./contract.mjs",import.meta.url),"utf8").matchAll(/,"([a-z_]+)"\);/g))assert.match(name[1],/^[a-z_]{1,24}$/);
});
