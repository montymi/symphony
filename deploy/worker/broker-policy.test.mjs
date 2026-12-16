import test from "node:test";
import assert from "node:assert/strict";
import {authorizeOperation} from "./broker-policy.mjs";
const record={state:"running",runId:"r1",expiresAt:1000,repo:"montymi/sesh",commit:"c".repeat(40),models:["approved-model"],maxOutputTokens:1024};
const read={runId:"r1",kind:"repo.read",repo:record.repo,commit:record.commit,path:"backend/styx/actions.py"};
test("only pinned repository reads",()=>{
 assert.equal(authorizeOperation(record,read,0),true);
 for(const request of [{...read,repo:"montymi/charon"},{...read,commit:"main"},{...read,path:"../secret"},{...read,path:".git/config"},{...read,runId:"r2"},{...read,kind:"repo.push"},{...read,kind:"sesh.submit"}]) assert.equal(authorizeOperation(record,request,0),false);
 assert.equal(authorizeOperation(record,read,1000),false);
 assert.equal(authorizeOperation({...record,state:"stopping"},read,0),false);
});
test("model and output ceilings",()=>{
 const request={runId:"r1",kind:"model.infer",model:"approved-model",maxOutputTokens:1024};
 assert.equal(authorizeOperation(record,request,0),true);
 for(const r of [{...request,model:"other"},{...request,maxOutputTokens:1025},{...request,maxOutputTokens:-1}]) assert.equal(authorizeOperation(record,r,0),false);
});
