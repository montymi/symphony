import test from "node:test";
import assert from "node:assert/strict";
import {assertionIds,runnerCrash} from "./red-assertions.mjs";

test("a runner that died is named, and an ordinary failing test is not a crash",()=>{
 assert.equal(runnerCrash("INTERNALERROR> Traceback (most recent call last):"),"pytest_internal");
 assert.equal(runnerCrash("x\nIn order to see the traceback, you should install tblib."),"django_unpicklable_failure");
 assert.equal(runnerCrash("FAIL tests/a.test.js\n  ● Test suite failed to run\n    Cannot find module"),"jest_suite_failed_to_run");
 assert.equal(runnerCrash("ImportError: Failed to import test module: tests.test_a"),"test_module_import");
 assert.equal(runnerCrash("ERROR collecting tests/test_a.py"),"test_module_import");
 assert.equal(runnerCrash("FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"),"out_of_memory");
 const failing="FAIL: test_SPEC_B1 (suite)\nAssertionError: 1 != 2";
 assert.equal(runnerCrash(failing),undefined);
 assert.deepEqual(assertionIds(failing),["B1"]);
 assert.equal(runnerCrash("the docs mention INTERNALERROR> mid-line"),undefined);
 assert.equal(runnerCrash(undefined),undefined);
});
