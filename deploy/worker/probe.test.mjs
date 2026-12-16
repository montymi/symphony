import test from "node:test";
import assert from "node:assert/strict";
import { checkWorker, options } from "./probe.mjs";

test("requests no mounts, credentials or exposed ports", () => {
  assert.deepEqual(options(), {persistent:false, networkPolicy:"deny-all", timeout:60000, resources:{vcpus:1}, ports:[]});
});
test("requires successful command and exact sentinel, then stops", async () => {
  let stopped = 0;
  const r = await checkWorker(async () => ({
    runCommand: async () => ({exitCode:0, stdout:async()=>"WORKER_PROBE_OK\n"}),
    stop:async()=>{stopped++;}
  }));
  assert.equal(r.status,"passed");
  assert.equal(stopped,1);
});
test("stops even on probe error, rejects bad exit and cleanup failure", async () => {
  let stopped = 0;
  const create = (runCommand, stop = async()=>{stopped++;}) => async()=>({runCommand,stop});
  await assert.rejects(checkWorker(create(async()=>{throw Error("transport");})));
  await assert.rejects(checkWorker(create(async()=>({exitCode:13,stdout:async()=>"WORKER_PROBE_OK"}))));
  await assert.rejects(checkWorker(create(async()=>({exitCode:0,stdout:async()=>"wrong"}))));
  assert.equal(stopped,3);
  await assert.rejects(checkWorker(create(async()=>({exitCode:0,stdout:async()=>"WORKER_PROBE_OK"}),async()=>{throw Error("stop");})));
});
