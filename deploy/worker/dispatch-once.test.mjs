import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {dispatchOnce} from "./dispatch-once.mjs";

const repo={name:"montymi/sesh",commit:"a".repeat(40)};
const title="Implement edit audit",description="Approved scope only";
const text_hash="sha256:"+createHash("sha256").update(JSON.stringify([title,description])).digest("hex");
const ticket={id:30,session:"Sesh",status:"ready",ready_revision:1,title,description,text_hash,comments:[{text:"unapproved"}]};
function setup(t,ariadne={}){
 const dir=mkdtempSync(join(tmpdir(),"dispatch-")),path=join(dir,"runs.sqlite"),store=openRunStore(path);
 let active=store;t.after(()=>{active.close();rmSync(dir,{recursive:true,force:true})});
 const claims=[],runs=[];
 const args={store,repo,files:["a.py"],newFiles:["migration.py"],readTicket:async()=>ticket,
  preflight:async()=>({passed:true,cleanup:"stopped",stage:"cleanup",category:null}),
  admit:async(b,r,s)=>({...b,repo:r.name,commit:r.commit,fileScopeHash:s.fileScopeHash,subject:"user-1",
    userAuthorized:true,serviceAuthorized:true,ariadne:{status:"available",serviceAuthorized:true,userRepoVisible:true,
     snapshot:"graph-1",asOf:repo.commit,queries:["repos","query","neighbors","connections","decisions"],
     context:"Graph evidence",...ariadne}}),
  claimTicket:async(b)=>{claims.push(b);return {id:30,service:"symphony",ready_revision:b.revision,text_hash:b.textHash,
    nonce:b.nonce,claim_id:8,expires_at:new Date(Date.now()+120000).toISOString()};},
  execute:async(input)=>{runs.push(input);return {pr:"https://github.com/montymi/sesh/pull/8"};}};
 return {args,claims,runs,reopen(){active.close();active=openRunStore(path);args.store=active;}};
}

test("ready revision uses verified graph and durable nonce across controller restart",async t=>{
 const {args,claims,runs,reopen}=setup(t);
 assert.equal((await dispatchOnce({requireContract:false,...args})).pr,"https://github.com/montymi/sesh/pull/8");
 assert.equal(runs[0].task,title+"\n\n"+description);
 assert.equal(runs[0].architecture.context,"Graph evidence");
 assert.deepEqual(runs[0].newFiles,["migration.py"]);
 reopen();await dispatchOnce({requireContract:false,...args});
 assert.equal(claims[0].nonce,claims[1].nonce);
 args.newFiles=["different.py"];
 await assert.rejects(dispatchOnce({requireContract:false,...args}),/preclaim scope conflict/);
 assert.equal(claims.length,2);
});
test("user entitled but service denied, unknown entitlement, stale graph, or incomplete evidence prevents claim",async t=>{
 for(const a of [{serviceAuthorized:false},{status:"unknown"},{asOf:"b".repeat(40)},{queries:["repos"]}]){
  const {args,claims,runs}=setup(t,a);
  await assert.rejects(dispatchOnce({requireContract:false,...args}));
  assert.equal(claims.length,0);assert.equal(runs.length,0);
 }
});
test("unavailable to initiating user permits verified source fallback",async t=>{
 const {args,runs}=setup(t,{status:"unavailable",reason:"user_not_entitled",sourceVerified:true});
 await dispatchOnce({requireContract:false,...args});
 assert.equal(runs[0].architecture.status,"unavailable");
 assert.equal(runs[0].architecture.context,undefined);
});
test("not ready, changed approval text, invalid paths and mismatched claims cannot launch",async t=>{
 const {args,claims,runs}=setup(t);
 args.readTicket=async()=>({...ticket,status:"open"});
 assert.deepEqual(await dispatchOnce({requireContract:false,...args}),{status:"not_ready"});
 args.readTicket=async()=>({...ticket,description:"changed"});
 await assert.rejects(dispatchOnce({requireContract:false,...args}),/approval binding/);
 args.readTicket=async()=>ticket;args.files=["../secret"];
 await assert.rejects(dispatchOnce({requireContract:false,...args}),/file scope/);
 assert.equal(claims.length,0);
 args.files=["a.py"];args.claimTicket=async()=>({id:31});
 await assert.rejects(dispatchOnce({requireContract:false,...args}),/claim response/);
 assert.equal(runs.length,0);
});

test("an admission that expires during preflight cannot claim",async t=>{
 const {args,claims}=setup(t),admit=args.admit;
 args.admit=async(...a)=>({...await admit(...a),expiresAt:Date.now()});
 await assert.rejects(dispatchOnce({requireContract:false,...args}),{code:"admission_expired"});
 assert.equal(claims.length,0);
});

test("production requires a technical contract before consuming admission or claiming",async t=>{
 const {args}=setup(t);
 await assert.rejects(dispatchOnce({requireContract:false,...args,requireContract:true,admit:async()=>assert.fail("spent admission")}),
  {code:"technical_contract_required"});
});
