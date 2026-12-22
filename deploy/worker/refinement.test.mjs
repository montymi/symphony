import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {githubWriter} from "./github-writer.mjs";
import {gitMock,commit,memoryJournal,blob} from "./test-support/github.mjs";
import {blobId,treeId} from "./git-objects.mjs";
import {validatedWrite,passingReceipt} from "./test-support/validation.mjs";
async function setup({lag=0,waits=[]}={}){
 const git=gitMock(),repo={name:"montymi/sesh",commit};
 const args={repo,session:"Sesh",title:"Edit",run:"sesh-"+"a".repeat(64),claim:{id:30,service:"symphony",claim_id:3,ready_revision:19,
  text_hash:"sha256:"+"c".repeat(64),expires_at:new Date(Date.now()+600000).toISOString()},replacements:{"a.py":"x=2\n"},journal:memoryJournal()};
 let stale,behind=0;
 const adapter=githubWriter({repo:repo.name,files:["a.py"],token:"write",readToken:"read",wait:async ms=>{waits.push(ms);},fetcher:async(url,opts)=>{
  if(url.endsWith("/git-receive-pack")){
   const [old,head,ref]=opts.body.subarray(4).toString().split("\0")[0].split(" ");
   const branch=ref.slice(11);
   assert.equal(ref,"refs/heads/"+git.prs[0].head.ref);
   assert.equal(git.commits.get(head).parents[0].sha,old);
   assert.equal(git.refs.get(branch),old);
   git.refs.set(branch,head);git.prs[0].head.sha=head;stale=old;behind=lag;
   throw Error("ack lost");
  }
  if(opts.method==="PATCH"&&url.endsWith("/pulls/7")){
   Object.assign(git.prs[0],JSON.parse(opts.body));return Response.json(git.prs[0]);
  }
  if(behind&&(opts.method??"GET")==="GET"&&url.endsWith("/pulls/7")){
   behind--;return Response.json({...git.prs[0],head:{...git.prs[0].head,sha:stale}});
  }
  return git.fetcher(url,opts);
 }});
 const url=await validatedWrite(adapter,args);
 const p=args.journal.plan;
 const target={run:p.run,number:7,head:p.head,branch:p.branch,baseName:p.baseName,ticket:p.ticketId,revision:p.revision,
  title:p.title,session:p.session,tree:p.tree,commit:p.commit,priorBody:p.body,contract:"c".repeat(64)};
 const child={...args,claim:{...args.claim,id:31,claim_id:4,ready_revision:1},title:"Refine",run:"sesh-"+"d".repeat(64),
  target,replacements:{"a.py":"x=3\n"},journal:memoryJournal()};
 return {adapter,p,child,url,git};
}
test("a validated child advances only the submitted draft, even on lost acknowledgement and replay",async()=>{
 const {adapter,p,child,url,git}=await setup();
 const prepared=await adapter.prepare(child);
 assert.deepEqual(prepared.commit.parents,[p.head]);
 assert.equal(prepared.base,commit);
 assert.equal(prepared.branch,p.branch);
 await assert.rejects(adapter({...child,prepared,validation:passingReceipt(p)}));
 assert.equal(await validatedWrite(adapter,child),url);
 assert.equal(await adapter.recover(child.journal.plan,child.journal),url);
 assert.equal(git.prs.length,1);assert.equal(git.prs[0].head.sha,prepared.head);
 assert.ok(git.prs[0].body.includes(p.body)&&git.prs[0].body.includes(prepared.head));
 assert.equal(git.calls.filter(c=>c.method==="POST"&&c.path==="/git/refs").length,1);
});
test("stale, closed, non-draft, fork, edited body or missing ref cannot redirect delivery",async()=>{
 for(const change of [(g,p)=>p.head.sha=commit,(g,p)=>p.state="closed",(g,p)=>p.draft=false,
  (g,p)=>p.head.repo.full_name="other/sesh",(g,p)=>p.body+="owner edit",(g,p)=>g.refs.delete(p.head.ref),
  (g,p)=>g.refs.set("main","f".repeat(40))]){
  const {git,adapter,child}=await setup();
  const prepared=await adapter.prepare(child);
  change(git,git.prs[0]);
  const count=git.calls.length;
  await assert.rejects(adapter({...child,prepared,validation:passingReceipt(prepared)}));
  assert.ok(git.calls.slice(count).every(c=>c.method==="GET"));
 }
});

import {advanceRef} from "./advance-ref.mjs";
import {commitId,commitBytes} from "./git-objects.mjs";
import {spawnSync} from "node:child_process";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
test("real Git accepts the exact child but atomically refuses an intervening rewind",async t=>{
 const cwd=mkdtempSync(join(tmpdir(),"symphony-ref-"));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const git=(args,input)=>{
  const p=spawnSync("git",args,{cwd,input,encoding:"utf8"});
  assert.equal(p.status,0,p.stderr);return p.stdout.trim();
 };
 git(["init","--bare","--quiet"]);
 const tree=git(["mktree"],"");
 const prev=git(["-c","user.name=bot","-c","user.email=bot@example.test","commit-tree",tree],"base\n");
 const person={name:"bot",email:"bot@example.test",date:"2026-12-20T12:00:00Z"};
 const make=(parent,message)=>({tree,parents:[parent],author:person,committer:person,message});
 const write=c=>git(["hash-object","-w","-t","commit","--stdin"],commitBytes(c));
 const old=write(make(prev,"parent\n")),child=make(old,"child\n");
 const branch="montymi/sesh/30/edit",ref="refs/heads/"+branch;
 const plan={repo:"montymi/sesh",branch,baseName:"main",target:{head:old},commit:child,head:write(child)};
 assert.equal(plan.head,commitId(child));
 const send=async(url,opts)=>{
  assert.equal(url,"https://github.com/montymi/sesh.git/git-receive-pack");
  const out=git(["receive-pack","--stateless-rpc","."],opts.body);
  return new Response(out);
 };
 git(["update-ref",ref,old]);
 await advanceRef(plan,"test",send);
 assert.equal(git(["rev-parse",ref]),plan.head);
 git(["update-ref",ref,prev]);
 await advanceRef(plan,"test",send);
 assert.equal(git(["rev-parse",ref]),prev);
});

test("real Git accepts a child with two parents, the draft's head first, and keeps the history sound",async t=>{
 const cwd=mkdtempSync(join(tmpdir(),"symphony-ref-"));
 t.after(()=>rmSync(cwd,{recursive:true,force:true}));
 const git=(args,input)=>{
  const p=spawnSync("git",args,{cwd,input,encoding:"utf8"});
  assert.equal(p.status,0,p.stderr);return p.stdout.trim();
 };
 git(["init","--bare","--quiet"]);
 const tree=git(["mktree"],"");
 const who=["-c","user.name=bot","-c","user.email=bot@example.test"];
 const base=git([...who,"commit-tree",tree],"base\n");
 const person={name:"bot",email:"bot@example.test",date:"2026-12-20T12:00:00Z"};
 const make=(parents,message)=>({tree,parents,author:person,committer:person,message});
 const write=c=>git(["hash-object","-w","-t","commit","--stdin"],commitBytes(c));
 const old=write(make([base],"draft\n"));                 // the PR's current head, built on `base`
 const upstream=git([...who,"commit-tree",tree,"-p",base],"main moved on\n");
 const child=make([old,upstream],"refinement\n");
 const branch="montymi/sesh/30/edit",ref="refs/heads/"+branch;
 const plan={repo:"montymi/sesh",branch,baseName:"main",target:{head:old},commit:child,head:write(child)};
 assert.equal(plan.head,commitId(child));
 const send=async(url,opts)=>new Response(git(["receive-pack","--stateless-rpc","."],opts.body));
 git(["update-ref",ref,old]);
 await advanceRef(plan,"test",send);
 assert.equal(git(["rev-parse",ref]),plan.head);
 assert.equal(git(["rev-parse",plan.head+"^1"]),old,"the draft's head is the first parent");
 assert.equal(git(["rev-parse",plan.head+"^2"]),upstream);
 git(["fsck","--strict","--no-dangling"]);
 // and it is still an atomic compare-and-set on the old head
 git(["update-ref",ref,base]);
 await advanceRef(plan,"test",send);
 assert.equal(git(["rev-parse",ref]),base);
});
const MOVED="e".repeat(40);
const ahead=(files,extra={})=>(from,to)=>from===commit&&to===MOVED?{status:"ahead",behind_by:0,total_commits:1,files,...extra}:undefined;
const named=names=>names.map(filename=>({filename}));
test("a refinement of an unmerged draft still delivers when main moved on elsewhere",async()=>{
 const {adapter,p,child,url,git}=await setup();
 git.refs.set("main",MOVED);
 git.compare=ahead(named(["backend/authkit/kits.py","requirements.txt"]));
 const prepared=await adapter.prepare(child);
 assert.equal(prepared.base,commit,"the signed base is still the base the draft was built on");
 assert.deepEqual(prepared.commit.parents,[p.head]);
 await assert.rejects(adapter({...child,prepared,validation:passingReceipt(p)}));
 assert.equal(await validatedWrite(adapter,child),url);
 assert.equal(git.prs.length,1);assert.equal(git.prs[0].head.sha,prepared.head);
 const compares=git.calls.filter(c=>c.path.startsWith("/compare/"));
 assert.ok(compares.length>0&&compares.every(c=>c.method==="GET"&&c.path.startsWith("/compare/"+commit+"..."+MOVED)));
});
test("it is refused when main moved under a file the run may write, or the comparison cannot be trusted",async()=>{
 const cases={
  "a written file changed":ahead(named(["other.py","a.py"])),
  "a written file was renamed away":ahead([{filename:"b.py",previous_filename:"a.py"}]),
  "the base is no longer in main's history":(from,to)=>({status:"diverged",behind_by:2,total_commits:3,files:[]}),
  "main was rewound":(from,to)=>({status:"behind",behind_by:1,total_commits:0,files:[]}),
  "the file list may be truncated":ahead(named(Array.from({length:100},(_,i)=>"f"+i+".py"))),
  "too many commits to judge":ahead(named(["x.py"]),{total_commits:251}),
  "the comparison is unavailable":()=>undefined
 };
 for(const [why,compare] of Object.entries(cases)){
  const {adapter,child,git}=await setup();
  const before=git.calls.length;
  git.refs.set("main",MOVED);git.compare=compare;
  await assert.rejects(adapter.prepare(child),e=>["delivery_base_changed","delivery_github_refused"].includes(e.code),why);
  assert.ok(git.calls.slice(before).every(c=>c.method==="GET"),why+": nothing was written");
 }
});
test("a new PR, unlike a refinement, still requires main exactly where its tree was built",async()=>{
 const {adapter,child,git}=await setup();
 const before=git.calls.length;
 git.refs.set("main",MOVED);git.compare=ahead(named(["unrelated.py"]));
 const {target,...fresh}=child;
 await assert.rejects(adapter.prepare(fresh),e=>e.code==="delivery_base_changed");
 assert.ok(git.calls.slice(before).every(c=>!c.path.startsWith("/compare/")),"no comparison is even asked for");
});

// Sesh main moved on to a new commit that adds a file nobody here may write.
const NEXT="9".repeat(40);
function moveBase(git,files=[{filename:"authkit.py"}],status="ahead"){
 const kit=blobId("k=1\n");
 const entries=[{path:"a.py",mode:"100644",type:"blob",sha:blob},{path:"authkit.py",mode:"100644",type:"blob",sha:kit}];
 git.blobs.set(kit,"k=1\n");git.trees.set(treeId(entries),structuredClone(entries));
 git.commits.set(NEXT,{sha:NEXT,tree:{sha:treeId(entries)}});
 git.refs.set("main",NEXT);
 git.compare=(from,to)=>from===commit&&to===NEXT?{status,behind_by:status==="ahead"?0:1,total_commits:1,files}:undefined;
 return {name:"montymi/sesh",commit:NEXT};
}
test("a refinement signed on a newer main is one commit with two parents: the draft's head and the new base",async()=>{
 const {adapter,p,child,url,git}=await setup();
 const repo=moveBase(git),target={...child.target,base:commit};
 const next={...child,repo,target};
 // the parent's proposal replays here to the draft's own file; the files that differ by design are not compared
 await adapter.verifyParent(target,repo,{"a.py":"x=2\n"});
 const prepared=await adapter.prepare(next);
 assert.equal(prepared.base,NEXT);
 assert.deepEqual(prepared.commit.parents,[p.head,NEXT]);
 assert.notEqual(prepared.baseTree,p.baseTree);
 assert.equal(await validatedWrite(adapter,next),url);
 assert.equal(git.prs.length,1);assert.equal(git.prs[0].head.sha,prepared.head);
 assert.deepEqual(git.commits.get(prepared.head).parents.map(x=>x.sha),[p.head,NEXT]);
 assert.ok(git.prs[0].body.includes(p.body));
 assert.equal(await adapter.recover(next.journal.plan,next.journal),url);
 assert.equal(git.calls.filter(c=>c.method==="POST"&&c.path==="/git/refs").length,1,"the branch was advanced by the exact push, not recreated");
});
test("a draft built on an older base is refused unless its files replay exactly and the signed files are untouched",async()=>{
 const cases={
  "the replayed proposal differs from the draft's file":[()=>moveBase(gitOf.git),{"a.py":"x=9\n"},"delivery_parent_mismatch"],
  "a signed file changed on main":[()=>moveBase(gitOf.git,[{filename:"a.py"}]),{"a.py":"x=2\n"},"delivery_base_changed"],
  "the draft's base is not in main's history":[()=>moveBase(gitOf.git,[{filename:"x.py"}],"diverged"),{"a.py":"x=2\n"},"delivery_base_changed"]
 };
 let gitOf;
 for(const [why,[move,replacements,code]] of Object.entries(cases)){
  const {adapter,child,git}=await setup();gitOf={git};
  const repo=move(),target={...child.target,base:commit};
  await assert.rejects(adapter.verifyParent(target,repo,replacements),e=>e.code===code,why);
 }
});
test("a two-parent plan must have exactly the draft's head and the signed base as its parents",async()=>{
 const {adapter,p,child,git}=await setup();
 const repo=moveBase(git),target={...child.target,base:commit};
 const prepared=await adapter.prepare({...child,repo,target});
 const {commitId}=await import("./git-objects.mjs");
 for(const parents of [[p.head],[NEXT,p.head],[p.head,commit]]){
  const tampered={...prepared,commit:{...prepared.commit,parents}};
  tampered.head=commitId(tampered.commit);
  await assert.rejects(adapter({...child,repo,target,prepared:tampered,validation:passingReceipt(tampered)}),e=>e.code==="delivery_plan_invalid");
 }
 assert.throws(()=>commitId({...prepared.commit,parents:[p.head,NEXT,commit]}),/invalid Git commit/,"three parents cannot even be written");
});

test("a pull request that shows the pushed head a moment late is waited for",async()=>{
 const waits=[],{adapter,child,git}=await setup({lag:2,waits});
 assert.match(await validatedWrite(adapter,child),/pull\/7$/);
 assert.deepEqual(waits,[500,1000]);
 assert.ok(git.prs[0].body.includes("Refinement from"));
});

test("a pull request that never shows the pushed head is still refused",async()=>{
 const waits=[],{adapter,child,git}=await setup({lag:100,waits});
 await assert.rejects(validatedWrite(adapter,child),{code:"delivery_pr_mismatch"});
 assert.equal(waits.length,5);
 assert.ok(!git.prs[0].body.includes("Refinement from"));
});
