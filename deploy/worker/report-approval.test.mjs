import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {reportApproval} from "./report-approval.mjs";
const owner="owner-1",title="Research the selected findings",commit="a".repeat(40);
const description=`Symphony-Report/1 ${commit}\nQuestion Is this reachable?\nF1 | a.py | 1 | test.rule | 12345678`;
const textHash=d=>"sha256:"+createHash("sha256").update(JSON.stringify([title,d])).digest("hex");
const ticket=over=>({id:30,session:"Home",title,description,status:"ready",ready_revision:2,text_hash:textHash(description),
 readied_by:owner,approval_scope:"sha256:"+"b".repeat(64),plan_repo:"montymi/sesh",plan_files:["a.py"],plan_new_files:[],...over});

test("a fresh owner-readied report gives only the rows' immutable read scope without Hades",()=>{
 const a=reportApproval(ticket(),owner);
 assert.deepEqual(a.scope,{repo:{name:"montymi/sesh",commit},files:["a.py"],newFiles:[],readMode:"repository",effect:"report"});
 assert.deepEqual(a.evidence,{subject:owner,status:"not_requested",authorization:"sesh_owner_ready"});
 assert.equal(a.binding.revision,2);
 assert.ok(Object.isFrozen(a.scope.files));
});

test("wrong owner, unapproved work, hash edits, unavailable repos and wider file scopes refuse",()=>{
 for(const over of [{readied_by:undefined},{readied_by:"different"},{status:"open"},{ready_revision:0},
  {text_hash:"sha256:"+"c".repeat(64)},{approval_scope:""},{plan_repo:"elsewhere/app"},
  {plan_files:["a.py","b.py"]},{plan_files:["a.py","a.py"]},{plan_new_files:["new.py"]}])
  assert.throws(()=>reportApproval(ticket(over),owner));
 assert.throws(()=>reportApproval(ticket(),undefined),{code:"report_owner_not_configured"});
 for(const d of ["Symphony-Spec/1 "+commit,"Symphony-Report/1 invalid",description+"\nUnexpected instructions"])
  assert.throws(()=>reportApproval(ticket({description:d,text_hash:textHash(d)}),owner));
});
