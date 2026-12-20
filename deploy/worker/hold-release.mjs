// Invoked by the operator over Railway SSH. No HTTP route or token in the viewer.
import {DatabaseSync} from "node:sqlite";
import {lstatSync} from "node:fs";
import {holdRelease} from "./run-store.mjs";

const path="/identity/symphony-runs/runs.sqlite";
const [deploymentId,commit]=process.argv.slice(2);
if(!lstatSync(path).isFile())throw Error("missing production run store");
// Never initialize an empty store, migrate it, or perform controller boot recovery.
const db=new DatabaseSync(path);
try{
  db.exec("PRAGMA busy_timeout=5000");
  const result=holdRelease(db,{deploymentId,commit});
  console.log(JSON.stringify({deploymentId,commit,...result}));
}finally{
  db.close();
}
