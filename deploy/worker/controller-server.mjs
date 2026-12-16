// Controller-only listener. No public minting, claim, dispatch or administrative route.
import {openRunStore} from "./run-store.mjs";
import {createLoopbackBroker} from "./broker-http.mjs";
import {configuredProviders} from "./broker-config.mjs";
const store=openRunStore("/identity/symphony-runs/runs.sqlite");
const {mode,readFile,infer}=configuredProviders(store);
const server=createLoopbackBroker({store,readFile,infer});
server.listen(8081,"127.0.0.1",()=>console.log("BROKER_LISTENING "+mode));
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{server.close(()=>{store.close();process.exit(0)});});
