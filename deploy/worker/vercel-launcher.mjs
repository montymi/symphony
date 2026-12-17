// Trusted controller adapter. Snapshot is prepared and reviewed outside any run.
import {readFile} from "node:fs/promises";
const ORIGIN=/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;
const RUN=/^sesh-[0-9a-f]{64}$/;
const MAX=65536;
const wrapper=String.raw`
import os, resource, subprocess, sys, tempfile
from pathlib import Path
p=Path("symphony-envelope.json")
data=p.read_bytes()
p.unlink()
if len(data)>65536: sys.exit(1)
with tempfile.TemporaryFile() as out:
    def limit():
        resource.setrlimit(resource.RLIMIT_FSIZE,(65536,65536))
    r=subprocess.run([sys.executable,"symphony-worker.py"],input=data,stdout=out,stderr=subprocess.DEVNULL,preexec_fn=limit)
    if r.returncode: sys.exit(1)
    out.seek(0)
    result=out.read(65537)
    if len(result)>65536: sys.exit(1)
    sys.stdout.buffer.write(result)
`;
// `broker` is the one origin the worker may reach, from the operator policy (never a constant here).
export function vercelWorker({Sandbox,token,teamId,projectId,snapshotId,broker,workerSource}){
 if(!Sandbox?.create||![token,teamId,projectId,snapshotId].every(x=>typeof x==="string"&&x.length>0)||!/^snap_[A-Za-z0-9_-]+$/.test(snapshotId)||typeof broker!=="string"||!ORIGIN.test(broker))throw Error("missing reviewed sandbox configuration");
 return {
  async create(opts){
   if(!RUN.test(opts?.name)||!Number.isSafeInteger(opts.timeout)||opts.timeout<10000||opts.timeout>600000)throw Error("invalid sandbox scope");
   return Sandbox.create({name:opts.name,token,teamId,projectId,source:{type:"snapshot",snapshotId},persistent:false,timeout:opts.timeout,resources:{vcpus:1},ports:[],networkPolicy:{allow:[new URL(broker).hostname]}});
  },
  async launch(vm,{config,token:runToken}){
   if(config?.broker!==broker||!RUN.test(config.run)||!/^[0-9a-f]{64}$/.test(runToken))throw Error("invalid worker envelope");
   const data=Buffer.from(JSON.stringify({config,token:runToken}));
   if(data.length>MAX)throw Error("worker envelope too large");
   const code=workerSource??await readFile(new URL("./deepagents_worker.py",import.meta.url));
   await vm.writeFiles([{path:"symphony-worker.py",content:Buffer.from(code)},{path:"symphony-envelope.json",content:data}]);
   const r=await vm.runCommand({cmd:"python3",args:["-I","-c",wrapper]});
   if(r.exitCode!==0)throw Error("worker failed");
   const output=await r.stdout();
   if(typeof output!=="string"||Buffer.byteLength(output)>MAX)throw Error("worker output too large");
   try{return JSON.parse(output);}catch{throw Error("invalid worker output");}
  }
 };
}
