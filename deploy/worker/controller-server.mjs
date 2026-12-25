import {createReviewReader} from "./quality-review.mjs";
// Controller-only listener. No public minting, claim, dispatch or administrative route.
import {openRunStore} from "./run-store.mjs";
import {createLoopbackBroker} from "./broker-http.mjs";
import {configuredProviders} from "./broker-config.mjs";
import {startSeshDispatch} from "./dispatch-wiring.mjs";
import {startAdmissionIntake} from "./admission-intake.mjs";
import {loadPolicy,configurePolicy,hasPolicy,policy} from "./policy.mjs";
import {createUi,UI_TOKEN_RE,parseRunVisibility} from "./ui-server.mjs";
import {reconcileOnBoot,retryWhileUnavailable} from "./reconcile.mjs";
// The operator policy names everything this service may act on. Unset or invalid: every run refuses.
const visibility=parseRunVisibility(process.env.SYMPHONY_RUN_VISIBILITY);
let policyStatus="not_configured";
try{const p=loadPolicy();if(p){configurePolicy(p);policyStatus="loaded v"+p.version+" "+p.digest.slice(0,12);}}
catch{policyStatus="refused invalid_policy";}
const resume=process.env.SYMPHONY_RESUME;
if(resume!==undefined&&resume!=="on"&&resume!=="off")throw Error("invalid resume configuration");
const store=openRunStore("/identity/symphony-runs/runs.sqlite",{candidateCheckpointKey:process.env.SYMPHONY_CANDIDATE_CHECKPOINT_KEY,resumeProposals:resume!=="off"});
console.log("SESH_MODEL_RECOVERY unknown n"+store.recoverModelCalls());
// Read before dispatch can start a run of its own: whatever is not "stopped" now was left by a process that is gone.
const orphans=store.unresolved().filter(r=>["starting","running","stopping"].includes(r.state));
const {mode,readFile,infer}=configuredProviders(store);
// The run viewer's read API exists only when the operator sets SYMPHONY_UI_TOKEN; the gateway holds it.
const uiToken=process.env.SYMPHONY_UI_TOKEN;
const ui=uiToken!==undefined&&UI_TOKEN_RE.test(uiToken)?createUi({store,token:uiToken,visibility,
 reviewReader:createReviewReader({token:process.env.SYMPHONY_RUNTIME_GITHUB_READ_TOKEN}),issuer:hasPolicy()?policy().connect.issuer:undefined}):undefined;

// Off unless SYMPHONY_SESH_DISPATCH=enabled. Admission is real but verifies Charon-signed
// statements and needs pinned keys (SYMPHONY_ADMISSION_*); without them, and for the still
// missing scope, validation and runtime seams, the fail-closed defaults refuse every run
// before any lock, nonce or claim.
// Broker readiness lets Elixir start its Sesh bridge. Dispatch waits for the boot stop sweep, then
// reconciles the retained slot through that bridge; failed reads retry on the next valid wake-up.
let finishBootRecovery;
const bootRecovery=new Promise(resolve=>{finishBootRecovery=resolve;});
const dispatch=startSeshDispatch({store,seams:{},bootRecovery,visibility});
const server=createLoopbackBroker({store,readFile,infer,ui,readContext:dispatch.readContext});
// Private statement intake for Charon-signed admission statements: off unless
// SYMPHONY_ADMISSION_INTAKE_SECRET is set. Never on the public port; it does not enable dispatch.
const intake=startAdmissionIntake({store,log:console.log});
server.listen(8081,"127.0.0.1",()=>{
 console.log("BROKER_LISTENING "+mode);
 console.log("SESH_RUN_VISIBILITY "+visibility.replace("-","_"));
 console.log("SESH_POLICY "+policyStatus);
 console.log("SESH_DISPATCH "+dispatch.status+(dispatch.code?" "+dispatch.code:""));
 console.log("SESH_ADMISSION_INTAKE "+intake.status+(intake.code?" "+intake.code:""));
 reconcileOnBoot({store,runs:orphans}).finally(finishBootRecovery)
  .then(()=>retryWhileUnavailable(()=>dispatch.dispatcher?.reconcile())).catch(()=>console.log("SESH_RECONCILE skipped unexpected_error"));
});
for(const signal of ["SIGTERM","SIGINT"])process.on(signal,()=>{
 dispatch.server?.close();
 intake.server?.close();
 server.close(()=>{store.close();process.exit(0)});
});
