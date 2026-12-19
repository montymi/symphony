// Local integration fixture: the real SQLite store and controller read handler, never a production listener.
import "../worker/use-test-policy.mjs";
import {createServer} from "node:http";
import {openRunStore} from "../worker/run-store.mjs";
import {planRun} from "../worker/lifecycle.mjs";
import {createUi} from "../worker/ui-server.mjs";

const [path,visibility]=process.argv.slice(2),issuer="https://styx.example";
const store=openRunStore(path),names=[];
for(const [i,subject] of ["alice","bob",undefined].entries()){
 const now=Date.now(),claim={service:"symphony",id:i+1,claim_id:i+1,ready_revision:1,
  text_hash:"sha256:"+"a".repeat(64),nonce:(i+1).toString(16).padStart(32,"0"),
  expires_at:new Date(now+300000).toISOString()};
 const plan=planRun(claim,{name:"montymi/sesh",commit:"c".repeat(40)},now);
 store.reserve(plan,claim,now,subject===undefined?undefined:{issuer,subject});
 store.recordTrace(plan.name,"fixture",{message:subject??"legacy"});
 names.push(plan.name);
}
const server=createServer(createUi({store,token:"a".repeat(64),visibility,issuer}));
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({port:server.address().port,names})));
process.on("SIGTERM",()=>server.close(()=>{store.close();process.exit(0);}));
