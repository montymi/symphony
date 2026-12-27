import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {parseContract,bindContract,testCycle,carriesSteps} from "./contract.mjs";
import {fakePlan,passingReceipt} from "./test-support/validation.mjs";
const repo={name:"montymi/sesh",commit:"b".repeat(40)};
const scope={files:["edit.py","test_edit.py"],newFiles:[]};
const header="Symphony-Spec/1 "+repo.commit;
const text=header+"\nPRD Keep an owner's drafts safe.\nDesign Show a conflict and reload choice.\nTechnical Reject stale edits.\nB1 | edit.py | test_edit.py | Given two drafts When one changes Then stop the other";
const graph={status:"available",asOf:repo.commit,snapshot:"s1",context:JSON.stringify({repo:"sesh",commit:repo.commit,snapshot:"s1",focus:"edit.py",results:{query:{rows:[{file:"edit.py"}]},neighbors:{rows:[]},connections:{rows:[]},decisions:{rows:[]},repos:{rows:[{repo:"sesh",as_of:repo.commit}]}}})};
// A test that carries its row, the way the agent has to write one.
const carry=(id,given,when,then,check="assert False")=>`def test_SPEC_${id}():\n    # Given ${given}\n    # When ${when}\n    act()\n    # Then ${then}\n    ${check}\n`;
const b1=check=>carry("B1","two drafts","one changes","stop the other",check);
const bind=(s=text,a=graph)=>bindContract(parseContract(s),repo,scope,a);
test("the contract links product, design, behavior, source and test to an exact Ariadne context",()=>{
 assert.equal(parseContract("ordinary request"),undefined);
 assert.equal(bind().cases[0].test,"test_edit.py");
 for(const s of [text.replace("PRD ",""),text.replace("Design ",""),text.replace("Technical ",""),text.replace(" When "," "),text.replace("test_edit.py","edit.py"),text.replace("edit.py","other.py"),text.replace("/1","/2"),text.replace(repo.commit,"c".repeat(40)),text+"\n"+text.split("\n").at(-1)])assert.throws(()=>bind(s));
 for(const a of [{...graph,status:"unavailable"},{...graph,asOf:"c".repeat(40)},{...graph,snapshot:"old"},{...graph,context:"{}"}])assert.throws(()=>bind(text,a));
});
test("test-first requires a named candidate failure, preserves the failing test and checks production scope",()=>{
 const cycle=testCycle(bind(),{"edit.py":"old"});
 const tests={"edit.py":"old","test_edit.py":b1()};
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
 const tests={"test_edit.py":b1("assert x")+carry("B7","a blank title","saving","reject","assert y")};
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
 const spec=bind(),initial={"edit.py":"old"},tests={...initial,"test_edit.py":b1()};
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
 const tests={"edit.py":"old","test_edit.py":b1()};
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
 assert.equal(rule(()=>cycle.finish({...tests,"edit.py":"fixed","test_edit.py":b1("pass")})),"tests_changed_after_red");
 assert.equal(rule(()=>cycle.check({...tests,"other.py":"x"})),"edit_outside_spec");
 // Every rule fits the outcome's detail field, which is all the trace keeps of it.
 for(const name of readFileSync(new URL("./contract.mjs",import.meta.url),"utf8").matchAll(/,"([a-z_]+)"\);/g))assert.match(name[1],/^[a-z_]{1,24}$/);
});

test("a test carries its row's words as comments, in order, with code under When and under Then",()=>{
 const c={id:"B1",given:"two drafts",when:"one changes",then:"stop the other"};
 assert.equal(carriesSteps(b1(),c),true);
 const wrapped="test('SPEC_B1 drafts', () => {\n  // Given two\n  //   drafts\n  // When one changes\n  change();\n  /* Then stop the other */\n  expect(x).toBe(1);\n});";
 assert.equal(carriesSteps(wrapped,c),true,"a step may wrap, in any comment style");
 for(const [why,text] of Object.entries({
  "another outcome":b1().replace("stop the other","stop nothing"),
  "no Given":b1().replace("# Given two drafts","# Given"),
  "out of order":b1().replace("When one changes","Then stop the other").replace(/# Then stop the other\n {4}assert/,"# When one changes\n    assert"),
  "nothing acts":b1().replace("    act()\n",""),
  "nothing asserts":b1().replace("    assert False\n",""),
  "the words are only in a list at the top":"def test_SPEC_B1():\n    # Given two drafts\n    # When one changes\n    # Then stop the other\n    act()\n",
  "the words sit in another row's test":"def test_SPEC_B1():\n    assert False\n"+b1().replace("SPEC_B1","SPEC_B2"),
  "the words are in a string":'def test_SPEC_B1():\n    x = "Given two drafts When one changes"\n    y = "Then stop the other"\n    assert x\n'
 }))assert.equal(carriesSteps(text,c),false,why);
 const cycle=testCycle(bind(),{"edit.py":"old"});
 assert.throws(()=>cycle.check({"edit.py":"old","test_edit.py":"def test_SPEC_B1(): assert False"}),e=>e.detail==="test_steps_missing"&&e.cases.join()==="B1");
});

const today=text.replace("stop the other","stop the other Was both are kept");
test("a row with a Was is an edit: its test passes on today's code before the same test, edited, may fail",()=>{
 assert.deepEqual([bind(today).cases[0].then,bind(today).cases[0].was],["stop the other","both are kept"]);
 assert.equal(bind().cases[0].was,undefined);
 assert.throws(()=>bind(text+" Was stop the other"),e=>e.detail==="spec_row","today and the new outcome must differ");
 const initial={"edit.py":"old"},cycle=testCycle(bind(today),initial);
 const plan=fakePlan({repo,claim:{id:1},run:"run"}),pass=passingReceipt(plan),red=passingReceipt(plan);red.checks.at(-1).outcome="failed";
 const failure={name:"backend-tests",on:"candidate",outcome:"failed",output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"};
 const old={...initial,"test_edit.py":carry("B1","two drafts","one changes","both are kept","assert True")},next={...initial,"test_edit.py":b1()};
 assert.equal(cycle.phase,"before");
 assert.throws(()=>cycle.check(next),e=>e.detail==="test_steps_missing","the new outcome comes later");
 assert.throws(()=>cycle.finish(next),e=>e.detail==="before_never_recorded");
 assert.equal(cycle.permits("edit.py"),false);
 assert.equal(cycle.before(old,red),false,"it must pass");
 assert.equal(cycle.before(old,{...pass,cleanup:"unconfirmed"}),false);
 assert.equal(cycle.phase,"before");
 assert.equal(cycle.before(old,pass),true);
 assert.equal(cycle.phase,"red");
 assert.equal(cycle.permits("edit.py"),false);
 assert.equal(cycle.red(next,red,failure),true);
 assert.equal(cycle.phase,"green");
 assert.equal(cycle.finish({...next,"edit.py":"fixed"}).corrections,undefined);
});
test("BEFORE asks only for the edited rows, and RED for every row",()=>{
 const cycle=testCycle(bind(today+"\nB2 | edit.py | test_edit.py | Given padding When saving Then preserve it"));
 const old={"test_edit.py":carry("B1","two drafts","one changes","both are kept")};
 assert.equal(cycle.before(old,passingReceipt(fakePlan({repo,claim:{id:1},run:"run"}))),true);
 assert.throws(()=>cycle.check({"test_edit.py":b1()}),e=>e.detail==="test_tag_missing");
 cycle.check({"test_edit.py":b1()+carry("B2","padding","saving","preserve it")});
});
test("approved prose may change once the tests are proven, without a row, and never counts as the fix",()=>{
 const wide={files:["edit.py","test_edit.py","docs/edit.md","requirements.txt","other.py"],newFiles:[]};
 const spec=bindContract(parseContract(text),repo,wide,graph),initial={"edit.py":"old"};
 assert.deepEqual(spec.docs,["docs/edit.md"]);
 const cycle=testCycle(spec,initial),tests={...initial,"test_edit.py":b1()};
 assert.equal(cycle.permits("docs/edit.md"),false);
 assert.throws(()=>cycle.check({...tests,"docs/edit.md":"early"}),e=>e.detail==="source_edit_before_red");
 const red=passingReceipt(fakePlan({repo,claim:{id:1},run:"run"}));red.checks.at(-1).outcome="failed";
 assert.equal(cycle.red(tests,red,{name:"backend-tests",on:"candidate",outcome:"failed",output:"FAIL: test_SPEC_B1 (suite)\nAssertionError"}),true);
 assert.equal(cycle.permits("docs/edit.md"),true);
 for(const p of ["requirements.txt","other.py"])assert.equal(cycle.permits(p),false,p);
 assert.throws(()=>cycle.finish({...tests,"docs/edit.md":"new"}),e=>e.detail==="no_source_change");
 assert.ok(cycle.finish({...tests,"edit.py":"fixed","docs/edit.md":"new"}));
 assert.deepEqual(cycle.redView({...tests,"edit.py":"fixed","docs/edit.md":"new"}),tests);
});
