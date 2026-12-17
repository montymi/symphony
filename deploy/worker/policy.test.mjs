import test from "node:test";
import assert from "node:assert/strict";
import {writeFileSync,mkdtempSync,rmSync} from "node:fs";
import {createHash} from "node:crypto";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {parsePolicy,loadPolicy,configurePolicy,hasPolicy,policy} from "./policy.mjs";
import {TEST_POLICY_DOC as DOC} from "./test-policy.mjs";
import {isRepo,isPrUrl,repoUrl,apiRoot} from "./repo-policy.mjs";
const clone=o=>JSON.parse(JSON.stringify(o));
const bad=(mutate)=>{const d=clone(DOC);mutate(d);assert.throws(()=>parsePolicy(d),/invalid_policy/);};

test("a valid document parses; exact repo beats the owner wildcard; no match is no authority",()=>{
 const p=parsePolicy(DOC);
 assert.equal(p.version,1);assert.match(p.digest,/^[0-9a-f]{64}$/);
 assert.equal(p.profileFor("montymi/anything").name,"default");
 assert.equal(p.profileFor("montymi/rusty").name,"rust");
 assert.equal(p.profileFor("montymi/rusty").image,"vercel/sandbox/universal");
 assert.equal(p.profileFor("montymi/rusty").checks[0].cmd,"cargo"); // any language's tool, nothing in code names it
 for(const r of ["other/anything","montymi","montymi/","/x","montymi/a/b","montymi/..","montymi/x.git",undefined,null,5,"MONTYMI/sesh"])assert.equal(p.profileFor(r),null,String(r));
 assert.equal(p.service.id,"symphony");assert.equal(p.brokerOrigin,"https://symphony.montymi.com");assert.equal(p.branchPrefix,"montymi");
});
test("the document is strict: unknown keys, bad shapes and out-of-range values are refused",()=>{
 bad(d=>{d.version=2});bad(d=>{d.extra=1});bad(d=>{delete d.service});bad(d=>{delete d.branches});
 bad(d=>{d.service.id="Bad Id"});bad(d=>{d.service.styx_subject="abc"});bad(d=>{d.service.grants=[]});bad(d=>{d.service.grants=["x"]});bad(d=>{d.service.grants=["a@1","a@1"]});
 bad(d=>{d.broker.origin="http://insecure.example"});bad(d=>{d.broker.origin="https://x.example/path"});
 bad(d=>{d.branches.prefix="Upper"});bad(d=>{d.branches.prefix=""});
 bad(d=>{d.inference.base_url="http://x"});bad(d=>{d.inference.base_url="https://u:p@x.example/v1"});bad(d=>{d.inference.model=""});
 bad(d=>{d.repos={}});bad(d=>{d.repos["no-owner"]="default"});bad(d=>{d.repos["montymi/*"]="missing"});bad(d=>{d.repos["montymi/a/b"]="default"});bad(d=>{d.repos["montymi/.."]="default"});
 bad(d=>{d.profiles={}});bad(d=>{d.profiles.default.hosts=[]});bad(d=>{d.profiles.default.hosts=["*.example.com"]});bad(d=>{d.profiles.default.hosts=["a.com","a.com"]});
 bad(d=>{d.profiles.default.image="has space"});bad(d=>{d.profiles.default.checks=[]});bad(d=>{d.profiles.default.extra=1});
 // a check is an opaque argv with no shell: a command with a path, a space or a metacharacter is not a command
 for(const cmd of ["/bin/sh","sh -c","a;b","","$(x)","../x"])bad(d=>{d.profiles.default.checks[0].cmd=cmd});
 bad(d=>{d.profiles.default.checks[0].cwd="../up"});bad(d=>{d.profiles.default.checks[0].timeoutMs=1});bad(d=>{d.profiles.default.checks[0].timeoutMs=900001});
 bad(d=>{d.profiles.default.checks[0].args=["a\u0000b"]});bad(d=>{d.profiles.default.checks.push({...d.profiles.default.checks[0]})}); // duplicate name
});
test("connect and the grant sets: one app's verbs, a read-only subset of it, another app's read-only context",()=>{
 const p=parsePolicy(DOC);
 assert.equal(p.connect.origin,"https://connect.montymi.com");assert.equal(p.connect.issuer,"https://styx.montymi.com");
 assert.equal(p.service.app,"sesh");assert.deepEqual([...p.service.readOnlyGrants],["sesh.tickets@1"]);assert.equal(p.service.contextGrants.length,5);
 bad(d=>{delete d.connect});bad(d=>{d.connect.origin="http://connect.example"});bad(d=>{d.connect.issuer="https://x.example/path"});bad(d=>{d.connect.extra=1});
 bad(d=>{d.service.grants=["sesh.claim@1","other.submit@1"]});                 // grants are ONE app's verbs
 bad(d=>{d.service.read_only_grants=["sesh.admin@1"]});                         // read-only must be a subset of grants
 bad(d=>{d.service.context_grants=["sesh.query@1"]});                           // context is another app
 bad(d=>{d.service.context_grants=["a.x@1","b.y@1"]});                          // and only one other app
 bad(d=>{d.service.grants=["nodot@1"]});
 // both optional lists may be absent
 const d=clone(DOC);delete d.service.read_only_grants;delete d.service.context_grants;
 const q=parsePolicy(d);assert.deepEqual([...q.service.readOnlyGrants],[]);assert.deepEqual([...q.service.contextGrants],[]);
});
test("the digest is the sha256 of the raw document text, so Node and Elixir report the same one",()=>{
 const text=JSON.stringify(DOC,null,2)+"\n";
 assert.equal(loadPolicy({SYMPHONY_POLICY:text}).digest,createHash("sha256").update(text).digest("hex"));
 // reformatting the same document is a different digest: it is the text that was loaded
 assert.notEqual(loadPolicy({SYMPHONY_POLICY:JSON.stringify(DOC)}).digest,loadPolicy({SYMPHONY_POLICY:text}).digest);
});
test("any language: the checks are data, so a Go, Elixir or shell toolchain needs no code change",()=>{
 const d=clone(DOC);
 d.profiles.go={image:"example.registry/go:1.24",hosts:["proxy.golang.org","github.com"],checks:[{name:"go-test",cwd:".",cmd:"go",args:["test","./..."],timeoutMs:600000}]};
 d.profiles.elixir={hosts:["hex.pm","repo.hex.pm","github.com"],checks:[{name:"deps",cwd:".",cmd:"mix",args:["deps.get"],timeoutMs:300000},{name:"test",cwd:".",cmd:"mix",args:["test"],timeoutMs:600000}]};
 d.repos["montymi/gotool"]="go";d.repos["other-org/*"]="elixir";
 const p=parsePolicy(d);
 assert.equal(p.profileFor("montymi/gotool").checks[0].cmd,"go");
 assert.equal(p.profileFor("other-org/anything").checks[1].cmd,"mix"); // the owner is policy too, not a constant
});
test("loadPolicy: file or inline, never both, absent is null, junk is refused",()=>{
 assert.equal(loadPolicy({}),null);
 assert.equal(loadPolicy({SYMPHONY_POLICY:JSON.stringify(DOC)}).version,1);
 const dir=mkdtempSync(join(tmpdir(),"pol-")),file=join(dir,"p.json");
 try{
  writeFileSync(file,JSON.stringify(DOC));
  assert.equal(loadPolicy({SYMPHONY_POLICY_FILE:file}).digest,parsePolicy(DOC).digest);
  assert.throws(()=>loadPolicy({SYMPHONY_POLICY_FILE:file,SYMPHONY_POLICY:"{}"}),/invalid_policy/);
  assert.throws(()=>loadPolicy({SYMPHONY_POLICY_FILE:"relative/p.json"}),/invalid_policy/);
  assert.throws(()=>loadPolicy({SYMPHONY_POLICY:"not json"}),/invalid_policy/);
  assert.throws(()=>loadPolicy({SYMPHONY_POLICY:"[]"}),/invalid_policy/);
 }finally{rmSync(dir,{recursive:true,force:true});}
});
test("fail closed: with no policy configured nothing is a repository and nothing is addressable",()=>{
 configurePolicy(null);
 try{
  assert.equal(hasPolicy(),false);
  assert.equal(isRepo("montymi/sesh"),false);
  assert.equal(isPrUrl("montymi/sesh","https://github.com/montymi/sesh/pull/1"),false);
  assert.throws(()=>repoUrl("montymi/sesh"),/invalid repository/);assert.throws(()=>apiRoot("montymi/sesh"),/invalid repository/);
  assert.throws(()=>policy(),/policy_not_configured/);
 }finally{configurePolicy(parsePolicy(DOC));}
 assert.equal(isRepo("montymi/sesh"),true);
 assert.equal(isPrUrl("montymi/sesh","https://github.com/montymi/sesh/pull/12"),true);
 for(const u of ["https://github.com/montymi/other/pull/12","https://github.com/montymi/sesh/pull/0","https://github.com/montymi/sesh/pull/12/files","http://github.com/montymi/sesh/pull/1","https://github.com/montymi/sesh/pull/1x",5])assert.equal(isPrUrl("montymi/sesh",u),false,String(u));
});
