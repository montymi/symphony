import test from "node:test";
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {checkScopePaths,isDeniedPath,fileScopeHash,ScopePolicyError,SCOPE_REPO,MAX_SCOPE_PATHS} from "./scope-policy.mjs";

const sha=v=>createHash("sha256").update(v).digest("hex");
const reason=(...a)=>{const [files,newFiles]=a.length<2?[a[0],[]]:a;try{checkScopePaths(files,newFiles);return "ok";}catch(e){assert.ok(e instanceof ScopePolicyError);return e.reason;}};

test("constants and hash formula (sorted JSON.stringify of {files,newFiles}, as dispatchOnce computes it)",()=>{
 assert.equal(SCOPE_REPO,"montymi/sesh");assert.equal(MAX_SCOPE_PATHS,16);
 assert.equal(fileScopeHash({files:["b","a"],newFiles:["z","y"]}),sha(JSON.stringify({files:["a","b"],newFiles:["y","z"]})));
 assert.equal(fileScopeHash({files:["b","a"],newFiles:[]}),fileScopeHash({files:["a","b"],newFiles:[]}));
});
test("valid scopes pass",()=>{
 assert.equal(reason(["src/a.js","src/b.js"],["src/new.js"]),"ok");
 assert.equal(reason(["a/b-c_d@e+f/g.test.mjs","README","package-lock.json","pnpm-lock.yaml","Cargo.lock","yarn.lock"]),"ok");
 assert.equal(reason(["x".repeat(512)]),"ok");
});
test("shape: arrays of strings, at least one file",()=>{
 for(const [f,n] of [[undefined,[]],[[],[]],["a",[]],[["a"],"b"],[["a"],undefined],[[1],[]],[["a"],[null]],[{},[]]])assert.equal(reason(f,n),"shape");
});
test("every unsafe path shape is refused (path rules unchanged)",()=>{
 const bad=["","/abs/path","src/","src//a.js","./a.js","a/./b","../a","a/../b","a/..","..",".",".git/config","a/.git/x",".GIT/x",".hidden","a/.env",
  "src/*.js","src/**","src/a?.js","src/[ab].js","src/{a,b}.js","a b.js","a\\b","a%2e","a\x00b","a\nb","a\tb","src/é.js","a:b","a~b","a$b","a;b","a|b","a->b","a<b","a>b","trailing.","dir./a","a,b","x".repeat(513)];
 for(const p of bad){const r=reason([p]);assert.ok(r==="path"||r==="denied",p+" -> "+r);assert.notEqual(r,"ok",p);}
 for(const p of bad)assert.notEqual(reason(["ok.js"],[p]),"ok",p);
});
test("duplicates, case collisions, file/dir overlap and >16 paths",()=>{
 assert.equal(reason(["a.js","a.js"]),"duplicate");
 assert.equal(reason(["a.js","A.JS"]),"duplicate");
 assert.equal(reason(["a.js"],["a.js"]),"duplicate");
 assert.equal(reason(["a.js"],["A.js"]),"duplicate");
 assert.equal(reason(["a/b"],["a/b/c"]),"conflict");
 assert.equal(reason(["a/b/c","a"]),"conflict");
 const n=k=>Array.from({length:k},(_,i)=>"f"+i+".js");
 assert.equal(reason(n(16)),"ok");assert.equal(reason(n(15),["new.js"]),"ok");
 assert.equal(reason(n(17)),"count");assert.equal(reason(n(16),["new.js"]),"count");
});
test("deny list (in code): sensitive paths refused independent of the path allowlist",()=>{
 const denied=[".github/workflows/ci.yml","a/.github/x",".GITHUB/x",".claude/settings.json","x/.claude/y",".env",".env.local",".ENV.production","deploy/.env","a/.envrc",
  ".git/config",".ssh/id","a/.ssh/b",".npmrc","web/.npmrc",".netrc","certs/server.pem","a/PRIVATE.KEY","deploy/id.key"];
 for(const p of denied){assert.equal(isDeniedPath(p),true,p);assert.equal(reason([p]),"denied",p);assert.equal(reason(["ok.js"],[p]),"denied",p);}
 // Not denied: ordinary files, lockfiles, look-alikes.
 for(const p of ["package-lock.json","pnpm-lock.yaml","Cargo.lock","yarn.lock","poetry.lock","src/env.js","src/environment.mjs","github/x","claude/x","a/keys.js","a/pem","a/monkey","a/key.md","a/x.pem.md"])assert.equal(isDeniedPath(p),false,p);
 // The deny check works on raw strings, so it stays in force even for shapes the allowlist would refuse first.
 assert.equal(isDeniedPath(".github/"),true);assert.equal(isDeniedPath("a\\.github\\x"),false);
 assert.equal(isDeniedPath(5),false);
});
