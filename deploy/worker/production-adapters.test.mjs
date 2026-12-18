import "./use-test-policy.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {vercelWorker,WORKER_EXIT,waitForWorker,transportDetail,workerWrapper} from "./vercel-launcher.mjs";
import {spawnSync} from "node:child_process";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {MAX_SANDBOX_MS} from "./lifecycle.mjs";
import {githubWriter,branchFor} from "./github-writer.mjs";

const run="sesh-"+"a".repeat(64), commit="b".repeat(40), tree="c".repeat(40), blob="d".repeat(40);
const broker="https://symphony.montymi.com";
const config={broker,run,repo:"montymi/sesh",commit,task:"Edit a.py",files:["a.py"]};
const args={repo:{name:config.repo,commit},claim:{service:"symphony",id:30,ready_revision:1,expires_at:new Date(Date.now()+120000).toISOString()},run,title:"Expose authorized ticket editing!",session:"Sesh",replacements:{"a.py":"x=2\n"}};

test("launcher supplies only the run credential to the worker, and restricts egress",async()=>{
 let createOptions, files, command;
 const vm={writeFiles:async f=>{files=f},runCommand:async c=>{command=c;return {exitCode:0,stdout:async()=>JSON.stringify({run,replacements:{"a.py":"x=2\n"}})}}};
 const adapter=vercelWorker({Sandbox:{create:async opts=>{createOptions=opts;return vm}},token:"control-plane-secret",teamId:"team",projectId:"project",snapshotId:"snap_test",broker:"https://symphony.montymi.com",workerSource:"print('worker')"});
¶»§q«^