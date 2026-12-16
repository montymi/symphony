// Controller-only listener. No public minting, claim, dispatch or administrative route.
import {openRunStore} from "./run-store.mjs";
import {createLoopbackBroker} from "./broker-http.mjs";
import {controllerProviders} from "./controller.mjs";
const store=openRunStore("/identity/symphony-runs/runs.sqlite");
const model="subconscious/deepseek-v4.1-flash-marathon";
const deny=async()=>{throw Error("provider disabled")};
const server=createLoopbackBroker({store,readFile:deny,infer:deny});
server.listen(8081,"127.0.0.1",()=>console.log("BROKER_LISTENING disabled"));
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{server.close(()=>{store.close();process.exit(0)});});
