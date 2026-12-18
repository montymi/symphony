// Trusted controller adapter. Snapshot is prepared and reviewed outside any run.
import {readFile} from "node:fs/promises";
import {MAX_SANDBOX_MS} from "./lifecycle.mjs";
const ORIGIN=/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;
const RUN=/^sesh-[0-9a-f]{64}$/;
const MAX=65536;
// The worker's stderr is discarded (it could carry a credential), so it says why it failed by its exit
// code, a fixed secret-free reason. Keep in step with EXIT in deepagents_worker.py. The wrapper adds 11
// (result over the size limit) and passes the rest through; anything else is "worker_failed".
export const WORKER_EXIT=Object.freeze({2:"worker_config_invalid",3:"worker_envelope_invalid",4:"worker_import_failed",
 5:"worker_broker_refused",6:"worker_broker_error",7:"worker_broker_unreachable",8:"worker_tool_refused",
 9:"worker_patch_budget",10:"worker_agent_failed",11:"worker_result_too_large"});
// The wait for a worker is one long request. A dropped connection (a proxy, a reset, the provider restarting) must not
// end a healthy run, so a waited-for command is started detached and waited for again, up to POLL_RETRIES times in a
// row, and a failure says what kind it was by a fixed word, never by the provider's message.
const POLL_RETRIES=20,POLL_BACKOFF_MS=3000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export function transportDetail(e){
 const text=`${e?.name??""} ${e?.code??""} ${e?.message??""}`;
 const status=Number(e?.response?.status??e?.status);
 if(/timeout|timed out|ETIMEDOUT|AbortError/i.test(text))return "timeout";
 if(/ECONN|EPIPE|socket|fetch failed|terminated|stream|network|ConnectionError/i.test(text))return "connection";
 if(status>=500)return "provider_error";
 if(status>=400)return "provider_refused";
 return "unknown";
}
async function finish(started,{retries=POLL_RETRIES,backoff=POLL_BACKOFF_MS,wait=sleep}={}){
 if(typeof started?.exitCode==="number")return started;
 let failures=0;
 for(;;){
  try{return await started.wait();}
  catch(e){if(++failures>retries)throw e;await wait(backoff);}
 }
}
export {finish as waitForWorker};
const TRANSPORT_LABELS=new Set(["ConnectError","ReadTimeout","ConnectTimeout","APIConnectionError","APITimeoutError","TransportError","RemoteProtocolError","WriteTimeout","PoolTimeout","ReadError","WriteError","CloseError","NetworkError","ProxyError"]);
export const workerWrapper=String.raw`
import os, resource, subprocess, sys, tempfile
from pathlib import Path
p=Path("symphony-envelope.json")
data=p.read_bytes()
p.unlink()
if len(data)>65536: sys.exit(3)
with tempfile.TemporaryFile() as out:
    def limit():
        resource.setrlimit(resource.RLIMIT_FSIZE,(65536,65536))
    r=subprocess.run([sys.executable,"symphony-worker.py"],input=data,stdout=out,stderr=subprocess.DEVNULL,preexec_fn=limit)
    if r.returncode == -25: sys.exit(11)  # SIGXFSZ: the result outgrew the file size limit
    if r.returncode:
        if r.returncode == 7:
            out.seek(0)
            raw=out.read(97)
            if raw.endswith(b"\n"): raw=raw[:-1]
            if raw in {b"ConnectError", b"ReadTimeout", b"ConnectTimeout", b"APIConnectionError", b"APITimeoutError", b"TransportError", b"RemoteProtocolError", b"WriteTimeout", b"PoolTimeout", b"ReadError", b"WriteError", b"CloseError", b"NetworkError", b"ProxyError"}:
                sys.stdout.buffer.write(raw)
        sys.exit(r.returncode if 2 <= r.returncode <= 10 else 1)
    out.seek(0)
    result=out.read(65537)
    if len(result)>65536: sys.exit(11)
    sys.stdout.buffer.write(result)
`;
// `broker` is the one origin the worker may reach, from the operator policy (never a constant here).
export function vercelWorker({Sandbox,token,teamId,projectId,snapshotId,broker,workerSource}){
 if(!Sandbox?.create||![token,teamId,projectId,snapshotId].every(x=>typeof x==="string"&&x.length>0)||!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId)||typeof broker!=="string"||!ORIGIN.test(broker))throw Error("missing reviewed sandbox configuration");
 return {
  async create(opts){
   if(!RUN.test(opts?.name)||!Number.isSafeInteger(opts.timeout)||opts.timeout<10000||opts.timeout>MAX_SANDBOX_MS)throw Error("invalid sandbox scope");
   return Sandbox.create({name:opts.name,token,teamId,projectId,source:{type:"snapshot",snapshotId},persistent:false,timeout:opts.timeout,resources:{vcpus:1},ports:[],networkPolicy:{allow:[new URL(broker).hostname]}});
  },
  // Stop a run's sandbox by its name, for a run a restart left half-stopped. Resolves only when the provider has
  // confirmed it: "stopped", or "gone" when the provider no longer knows the sandbox (it ended with its timeout).
  // Any other failure throws and the caller leaves the run as it is.
  async stop(name){
   if(!RUN.test(name)||typeof Sandbox.get!=="function")throw Error("invalid sandbox scope");
   let vm;
   try{vm=await Sandbox.get({name,token,teamId,projectId});}
   catch(e){if(e?.response?.status===404)return "gone";throw e;}
   await vm.stop();
   return "stopped";
  },
  async launch(vm,{config,token:runToken}){
   if(config?.broker!==broker||!RUN.test(config.run)||!/^[0-9a-f]{64}$/.test(runToken))throw Error("invalid worker envelope");
   const data=Buffer.from(JSON.stringify({config,token:runToken}));
   if(data.length>MAX)throw Error("worker envelope too large");
   const code=workerSource??await readFile(new URL("./deepagents_worker.py",import.meta.url));
   await vm.writeFiles([{path:"symphony-worker.py",content:Buffer.from(code)},{path:"symphony-envelope.json",content:data}]);
   let r;
   try{r=await finish(await vm.runCommand({cmd:"python3",args:["-I","-c",workerWrapper],detached:true}));}
   catch(e){const err=Error("worker transport failed");err.code="worker_failed";err.detail=transportDetail(e);throw err;}
   if(r.exitCode!==0){
    const e=Error("worker failed");e.code=WORKER_EXIT[r.exitCode]??"worker_failed";
    // Only exact, fixed transport labels on exit 7 are admitted.
    if(r.exitCode===7)try{const name=String(await r.stdout());if(TRANSPORT_LABELS.has(name))e.detail=name.toLowerCase();}catch{}
    throw e;
   }
   const output=await r.stdout();
   if(typeof output!=="string"||Buffer.byteLength(output)>MAX)throw Error("worker output too large");
   try{return JSON.parse(output);}catch{throw Error("invalid worker output");}
  }
 };
}
