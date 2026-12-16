// Controller-only listener. No public minting, claim, dispatch or administrative route.
import {openRunStore} from "./run-store.mjs";
import {createLoopbackBroker} from "./broker-http.mjs";
import {configuredProviders} from "./broker-config.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
const store=openRunStore("/identity/symphony-runs/runs.sqlite");
const {mode,readFile,infer}=configuredProviders(store);
const server=createLoopbackBroker({store,readFile,infer});
// Off unless SYMPHONY_SESH_DISPATCH=enabled. Admission is real but verifies Charon-signed
// statements and needs pinned keys (SYMPHONY_ADMISSION_*); without them, and for the still
// missing scope, validation and runtime seams, the fail-closed defaults refuse every run
// before any lock, nonce or claim.
const dispatch=startSeshDispatch({store,seams:{}});
server.listen(8081,"127.0.0.1",()=>{
 console.log("BROKER_LISTENING "+mode);
 console.log("SESH_DISPATCH "+dispatch.status+(dispatch.code?" "+dispatch.code:""));
});
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{
 dispatch.server?.close();
 server.close(()=>{store.close();process.exit(0)});
});
