// The @vercel/sandbox SDK is part of the trusted control plane image. These tests pin what
// the image installs: one exact reviewed version, a lockfile with integrity hashes, no install
// scripts, and nothing else in the worker's dependency tree.
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync, existsSync} from "node:fs";

const here=p=>new URL(p,import.meta.url);
const json=p=>JSON.parse(readFileSync(here(p),"utf8"));
// The Dockerfile exists in a repository checkout, not inside the image this suite also runs in.
const DOCKERFILE=here("../../Dockerfile");
const dockerfile=()=>readFileSync(DOCKERFILE,"utf8");
const EXACT=/^\d+\.\d+\.\d+$/;

test("package.json pins @vercel/sandbox to one exact version and nothing else",()=>{
 const pkg=json("./package.json");
 assert.equal(pkg.private,true);
 assert.deepEqual(Object.keys(pkg.dependencies??{}),["@vercel/sandbox"]);
 assert.match(pkg.dependencies["@vercel/sandbox"],EXACT);
 assert.equal(pkg.devDependencies,undefined);
 assert.equal(pkg.scripts,undefined,"no lifecycle scripts");
});

test("the lockfile agrees with package.json and every package has an integrity hash",()=>{
 const pkg=json("./package.json");
 const lock=json("./package-lock.json");
 assert.equal(lock.lockfileVersion,3);
 const root=lock.packages[""];
 assert.deepEqual(root.dependencies,pkg.dependencies);
 const sdk=lock.packages["node_modules/@vercel/sandbox"];
 assert.equal(sdk.version,pkg.dependencies["@vercel/sandbox"]);
 for(const [path,entry] of Object.entries(lock.packages)){
  if(path==="")continue;
  assert.match(entry.integrity??"",/^sha512-/,`${path} has no integrity hash`);
  assert.match(entry.resolved??"",/^https:\/\/registry\.npmjs\.org\//,`${path} is not from the npm registry`);
 }
});

test("no locked package runs an install script",()=>{
 const lock=json("./package-lock.json");
 const scripted=Object.entries(lock.packages).filter(([,e])=>e.hasInstallScript).map(([p])=>p);
 assert.deepEqual(scripted,[]);
});

test("the image installs only from the lockfile, without scripts, and copies just node_modules",{skip:!existsSync(DOCKERFILE)&&"no Dockerfile beside this checkout (running inside the image)"},()=>{
 const d=dockerfile();
 assert.match(d,/npm ci --omit=dev --ignore-scripts/);
 assert.match(d,/COPY deploy\/worker\/package\.json deploy\/worker\/package-lock\.json /);
 assert.match(d,/COPY --from=sandbox_sdk \/sdk\/node_modules \/app\/worker\/node_modules/);
 assert.doesNotMatch(d,/npm install/);
 // The copy comes after the worker directory, which holds no node_modules of its own.
 assert.ok(d.indexOf("COPY deploy/worker/ /app/worker/")<d.indexOf("COPY --from=sandbox_sdk"));
 // The image's own test run asserts the SDK really loads.
 assert.match(d,/SYMPHONY_EXPECT_SDK=1 node --test/);
});

test("when the image says the SDK is installed, the loader returns a class with create()",async()=>{
 if(process.env.SYMPHONY_EXPECT_SDK!=="1")return;
 const {loadSandbox}=await import("./sandbox-loader.mjs");
 const Sandbox=await loadSandbox();
 assert.equal(typeof Sandbox?.create,"function");
 assert.ok(existsSync(here("./node_modules/@vercel/sandbox/package.json")));
});
