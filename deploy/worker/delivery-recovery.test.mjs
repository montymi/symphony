import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {openRunStore} from "./run-store.mjs";
import {planRun} from "./lifecycle.mjs";
import {githubWriter} from "./github-writer.mjs";
import {reconcileDelivery} from "./reconcile.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {createDispatcher} from "./dispatch-bridge.mjs";
import {treeId} from "./git-objects.mjs";
import {memoryJournal,blob} from "./test-support/github.mjs";
import {passingReceipt,validatedWrite} from "./test-support/validation.mjs";
import {gitMock,commit} from "./test-support/github.mjs";

function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),"symphony-delivery-")),path=join(dir,"runs.sqlite");
 let store=openRunStore(path);t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
 const repo={name:"montymi/sesh",commit},scope={files:["a.py"],newFiles:[]},now=Date.now();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(now+600000).toISOString()};
 store.acquireDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)},now);
 claim.nonce=store.prepareClaim({ticketId:30,revision:1,textHash:claim.text_hash,repo:repo.name,commit,admissionDigest:"d".repeat(64),evidence:JSON.stringify({fileScopeHash:fileScopeHash(scope)})},now);
 const plan=planRun(claim,repo,now);store.reserve(plan,claim,now);
 for(const [next,old] of [["starting","reserved"],["running","starting"],["stopping","running"],["stopped","stopping"]])store.mark(next,plan.name,old,now);
 store.beginDelivery(plan.name,now);
 const git=gitMock(),adapter=githubWriter({token:"write",readToken:"read",repo:repo.name,...scope,fetcher:git.fetcher});
 const write=async args=>{const prepared=await adapter.prepare(args),validation=passingReceipt(prepared);
  store.saveValidationReceipt(plan.name,prepared,validation);return adapter({...args,prepared,validation});};
 write.recover=adapter.recover;
 const journal={save:p=>store.saveDeliveryIntent(plan.name,p),attempt:()=>store.beginPRAttempt(plan.name)};
 let status="doing",pr,submits=0,transitions=0,dropSubmit=false;
 const client={readTicket:async()=>({id:30,ready_revision:1,text_hash:claim.text_hash,status}),
  submit:async receipt=>{
   assert.deepEqual(receipt.claim,claim);submits++;
   if(status==="review"){assert.equal(receipt.pr,pr);return true;}
   assert.equal(status,"doing");pr=receipt.pr;status="review";transitions++;
   if(dropSubmit)throw Error("lost submit response");return true;
  },claimTicket:()=>assert.fail("recovery claimed"),releaseClaim:()=>assert.fail("recovery released claim")};
 const runtime={recoverDelivery:write.recover};
 return {get store(){return store;},git,write,journal,claim,plan,runtime,client,
  args:{repo,claim,run:plan.name,title:"Approved ticket edit",session:"Sesh",replacements:{"a.py":"x=2\n"},journal},
  reopen(){store.close();store=openRunStore(path);},
  get submits(){return submits;},get transitions(){return transitions;},set status(s){status=s;},set dropSubmit(v){dropSubmit=v;},
  recover:options=>reconcileDelivery({store,client,runtime,log:()=>{},...options})};
}
const posts=k=>k.git.calls.filter(c=>c.method==="POST");
const crashAfter=(k,path)=>{
 let crashed=false;
 k.git.hook=(call)=>{
  if(call.method==="POST"&&call.path===path)crashed=true;
  if(crashed)throw Error("controller gone: secret provider text");
 };
};

for(const boundary of ["/git/refs","/pulls"]){
 test("restart after committed "+boundary+" adopts exact identity without a duplicate",async t=>{
  const k=fixture(t);
  crashAfter(k,boundary);
  await assert.rejects(k.write(k.args));
  const intent=k.store.getDeliveryIntent(k.plan.name);assert.ok(intent.head);assert.equal(intent.base,commit);
  assert.equal(k.store.getDelivery(k.plan.name).state,"writing");
  k.reopen();k.git.hook=undefined;
  assert.deepEqual(await k.recover(),{released:true,code:"delivery_submitted"});
  const done=k.store.traceEvents(k.plan.name,0,100).filter(e=>e.kind==="delivery.recovered");
  assert.equal(done.length,1,"recovery says delivery completed");assert.match(done[0].data.pr,/^https:\/\/github\.com\/montymi\/sesh\/pull\/\d+$/);
  assert.equal(k.store.dispatchRecovery(),undefined);assert.equal(k.transitions,1);assert.equal(k.submits,1);
  for(const path of ["/git/commits","/git/refs","/pulls"])assert.equal(posts(k).filter(c=>c.path===path).length,1);
  assert.equal(k.store.getDeliveryIntent(k.plan.name).payload,null);
  assert.equal(k.store.getDeliveryIntent(k.plan.name).head,intent.head);
  assert.equal(k.git.prs.length,1);assert.equal(k.git.prs[0].draft,true);
 });
}

test("the entire immutable identity is committed before any GitHub mutation",async t=>{
 const k=fixture(t);let checked=0;
 k.git.hook=call=>{
  if(call.method!=="POST")return;
  const p=k.store.getDeliveryIntent(k.plan.name);checked++;
  assert.equal(p.run,k.plan.name);assert.equal(p.ticketId,30);assert.equal(p.revision,1);assert.equal(p.base,commit);
  assert.ok(p.head&&p.tree&&p.branch&&p.commit&&p.scope&&p.payload);
  assert.ok(!JSON.stringify(p).includes(k.claim.nonce));
  if(call.path==="/pulls")assert.equal(p.prAttempted,true);
 };
 await k.write(k.args);assert.equal(checked,5);
 const p=k.store.getDeliveryIntent(k.plan.name);
 for(const changed of [{...p,head:"f".repeat(40)},{...p,title:"different"},{...p,scope:{files:["other.py"],newFiles:[]}}])
  assert.throws(()=>k.store.saveDeliveryIntent(k.plan.name,changed));
 assert.equal(k.store.beginPRAttempt(k.plan.name),false);
});

test("lost Sesh submit response is retried as the exact old receipt, once remotely",async t=>{
 const k=fixture(t),pr=await k.write(k.args);k.store.recordPR(k.plan.name,pr);k.dropSubmit=true;
 await assert.rejects(k.client.submit({claim:k.claim,pr}));
 k.reopen();const before=posts(k).length;
 assert.deepEqual(await k.recover(),{released:true,code:"delivery_submitted"});
 assert.equal(posts(k).length,before);assert.equal(k.submits,2);assert.equal(k.transitions,1);
});

test("an already recorded submit is remotely reverified before clearing a stale lock, even after expiry",async t=>{
 const k=fixture(t),pr=await k.write(k.args);k.store.recordPR(k.plan.name,pr);
 await k.client.submit({claim:k.claim,pr});k.store.markSubmitted(k.plan.name,pr);k.reopen();
 assert.deepEqual(await k.recover({now:()=>Date.parse(k.claim.expires_at)+1}),{released:true,code:"delivery_submitted"});
 assert.equal(k.transitions,1);assert.equal(k.submits,2);
});

test("an uncertain PR POST with no visible result is never automatically sent again",async t=>{
 const k=fixture(t);crashAfter(k,"/git/refs");await assert.rejects(k.write(k.args));
 assert.equal(k.store.beginPRAttempt(k.plan.name),true);k.reopen();k.git.hook=undefined;
 assert.deepEqual(await k.recover(),{released:false,code:"delivery_pr_unknown"});
 assert.equal(posts(k).filter(c=>c.path==="/pulls").length,0);assert.equal(k.submits,0);
 assert.equal(k.store.dispatchRecovery().delivery.state,"writing");
});

for(const variant of ["base","branch","body","foreign_repo","closed","duplicate","commit"]){
 test("recovery retains the lock on "+variant+" mismatch without a write or submit",async t=>{
  const k=fixture(t);crashAfter(k,"/pulls");await assert.rejects(k.write(k.args));k.reopen();k.git.hook=undefined;
  const p=k.store.getDeliveryIntent(k.plan.name),pr=k.git.prs[0];
  if(variant==="base")k.git.refs.set("main","e".repeat(40));
  if(variant==="branch")k.git.refs.set(p.branch,"e".repeat(40));
  if(variant==="body")pr.body="unrelated";
  if(variant==="foreign_repo")pr.head.repo.full_name="evil/sesh";
  if(variant==="closed")pr.state="closed";
  if(variant==="duplicate")k.git.prs.push({...pr,number:8});
  if(variant==="commit")k.git.commits.get(p.head).parents=[];
  const before=posts(k).length,out=await k.recover();assert.equal(out.released,false);
  assert.equal(posts(k).length,before);assert.equal(k.submits,0);assert.ok(k.store.dispatchRecovery());
 });
}

test("legacy delivery without an intent and stale Sesh evidence retain the lock",async t=>{
 const k=fixture(t);
 assert.deepEqual(await k.recover(),{released:false,code:"delivery_intent_missing"});assert.equal(k.git.calls.length,0);
 crashAfter(k,"/git/refs");await assert.rejects(k.write(k.args));k.git.hook=undefined;
 for(const status of ["open","ready"]){k.status=status;assert.deepEqual(await k.recover(),{released:false,code:"delivery_sesh_mismatch"});}
 k.status="doing";const before=k.git.calls.length;
 assert.deepEqual(await k.recover({now:()=>Date.parse(k.claim.expires_at)}),{released:false,code:"delivery_claim_expired"});assert.equal(k.git.calls.length,before);
 assert.equal(k.submits,0);
});

test("a done ticket frees the slot without touching GitHub, once its claim has expired",async t=>{
 const k=fixture(t);
 crashAfter(k,"/git/refs");await assert.rejects(k.write(k.args));k.git.hook=undefined;
 k.status="done";const before=k.git.calls.length;
 assert.deepEqual(await k.recover(),{released:false,code:"delivery_claim_live"});
 assert.deepEqual(await k.recover({now:()=>Date.parse(k.claim.expires_at)}),{released:true,code:"delivery_ticket_closed"});
 assert.equal(k.git.calls.length,before);assert.equal(k.submits,0);
 assert.equal(k.store.dispatchRecovery(),undefined);
 assert.equal(k.store.getDelivery(k.plan.name).state,"writing");
 assert.equal(k.store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,true);
});

test("a live owner, unresolved sandbox or absent runtime prevents recovery",async t=>{
 const k=fixture(t);
 assert.deepEqual(await k.recover({owner:"a".repeat(32)}),{released:false,code:"in_flight"});
 assert.deepEqual(await k.recover({runtime:{}}),{released:false,code:"delivery_recovery_unconfigured"});
 const claim={...k.claim,id:31,claim_id:6},repo={name:"montymi/sesh",commit};
 k.store.reserve(planRun(claim,repo),claim);
 assert.deepEqual(await k.recover(),{released:false,code:"sandbox_stop_unconfirmed"});
 assert.equal(k.git.calls.length,0);
});

test("polling and wake-ups share one in-flight delivery reconciliation",async t=>{
 const k=fixture(t);crashAfter(k,"/pulls");await assert.rejects(k.write(k.args));k.git.hook=undefined;
 let release,reads=0;const gate=new Promise(r=>release=r),read=k.client.readTicket;
 k.client.readTicket=async id=>{reads++;await gate;return read(id);};
 const dispatcher=createDispatcher({store:k.store,client:k.client,seams:{runtime:{configured:true,build(){assert.fail("recovery built a worker");},...k.runtime}}});
 const first=dispatcher.reconcile(),second=dispatcher.reconcile();assert.equal(first,second);release();
 assert.deepEqual(await first,{released:true,code:"delivery_submitted"});assert.equal(reads,1);assert.equal(k.submits,1);
});

test("nested replacements and additions preserve unrelated tree entries and modes",async()=>{
 const child=[{path:"b.py",mode:"100755",type:"blob",sha:blob}],childSha=treeId(child);
 const src=[{path:"nested",mode:"040000",type:"tree",sha:childSha},{path:"a.py",mode:"100644",type:"blob",sha:blob}];
 const srcSha=treeId(src),outside=[{path:"link",mode:"120000",type:"blob",sha:blob},{path:"vendor",mode:"160000",type:"commit",sha:commit}];
 const initial=[...outside,{path:"src",mode:"040000",type:"tree",sha:srcSha}],git=gitMock({initial});
 git.trees.set(childSha,child);git.trees.set(srcSha,src);
 const scope={files:["src/a.py","src/nested/b.py"],newFiles:["src/n.py"]};
 const write=githubWriter({token:"write",readToken:"read",repo:"montymi/sesh",...scope,fetcher:git.fetcher}),journal=memoryJournal();
 const claim={service:"symphony",id:30,claim_id:5,ready_revision:1,text_hash:"sha256:"+"a".repeat(64),expires_at:new Date(Date.now()+600000).toISOString()};
 await validatedWrite(write,{repo:{name:"montymi/sesh",commit},claim,run:"sesh-"+"a".repeat(64),title:"Nested edit",session:"Sesh",journal,
  replacements:{"src/a.py":"x=2\n","src/nested/b.py":"x=3\n","src/n.py":"x=4\n"}});
 const root=git.trees.get(journal.plan.tree);assert.deepEqual(root.filter(e=>e.path!=="src"),outside);
 const actual=git.trees.get(root.find(e=>e.path==="src").sha),nested=git.trees.get(actual.find(e=>e.path==="nested").sha);
 assert.equal(actual.find(e=>e.path==="n.py").mode,"100644");assert.equal(nested[0].mode,"100755");
 assert.equal(git.blobs.get(nested[0].sha),"x=3\n");
});

test("late submission confirmation cannot clear a replacement lock",async t=>{
 const k=fixture(t),pr=await k.write(k.args);k.store.recordPR(k.plan.name,pr);
 const submit=k.client.submit;
 k.client.submit=async r=>{
  await submit(r);assert.equal(k.store.releaseDispatchLock({ticketId:30,revision:1,owner:"a".repeat(32)}),true);
  assert.equal(k.store.acquireDispatchLock({ticketId:31,revision:1,owner:"b".repeat(32)}).acquired,true);return true;
 };
 assert.deepEqual(await k.recover(),{released:false,code:"local_evidence_changed"});
 assert.equal(k.store.dispatchRecovery().lock.ticket_id,31);
});
