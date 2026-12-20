// Git receive-pack's update command compares the exact old object atomically.
// A REST ref PATCH with force:false alone would also accept an intervening
// rewind. All objects are already present via Git-data, so send an empty pack.
import {createHash} from "node:crypto";
import {repoUrl} from "./repo-policy.mjs";
import {commitId} from "./git-objects.mjs";
export async function advanceRef(p,token,fetcher){
 const ref="refs/heads/"+p.branch;
 if(!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(p.branch)||p.branch.includes("..")||
    p.branch===p.baseName||p.commit.parents[0]!==p.target.head||commitId(p.commit)!==p.head)
  throw Error("invalid update");
 const command=Buffer.from(p.target.head+" "+p.head+" "+ref+"\0report-status\n");
 const pack=Buffer.from("5041434b0000000200000000","hex");
 const body=Buffer.concat([Buffer.from((command.length+4).toString(16).padStart(4,"0")),command,
  Buffer.from("0000"),pack,createHash("sha1").update(pack).digest()]);
 const res=await fetcher(repoUrl(p.repo)+"/git-receive-pack",{method:"POST",body,redirect:"error",
  signal:AbortSignal.timeout(15000),headers:{Authorization:"Basic "+Buffer.from("x-access-token:"+token).toString("base64"),
   "Content-Type":"application/x-git-receive-pack-request",Accept:"application/x-git-receive-pack-result"}});
 // A transport success does not prove a ref update. The caller always reads
 // the ref, commit and PR back, including after an ambiguous response.
 if(res.body){
  const reader=res.body.getReader();
  let size=0;
  try{
   for(;;){
    const {value,done}=await reader.read();
    if(done)break;
    if((size+=value.length)>65536)break;
   }
  }finally{await reader.cancel().catch(()=>{});}
 }
}
