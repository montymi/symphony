// Off by default. Only SYMPHONY_SESH_DISPATCH=enabled plus a valid private bridge
// configuration starts the loopback dispatch listener; anything else refuses.
import {createBridgeClient,SECRET_RE} from "./bridge-client.mjs";
import {admissionSeamFromEnv} from "./admission-adapter.mjs";
import {createDispatcher,createDispatchServer} from "./dispatch-bridge.mjs";
import {SeamError} from "./dispatch-seams.mjs";
import {createScopeSeam,hasScopeEnv} from "./scope-resolver.mjs";
import {createRuntimeSeam,hasRuntimeEnv} from "./runtime-seam.mjs";
import {createValidationSeam,hasValidationEnv} from "./validation-seam.mjs";
import {hasPolicy} from "./policy.mjs";
const port=(v,fallback)=>{
 const raw=v??fallback;
 const n=/^[1-9][0-9]{3,4}$/.test(raw)?Number(raw):0;
 return n>=1024&&n<=65535?n:0;
};
export function startSeshDispatch({env=process.env,store,seams,fetcher,log=console.log,loadSandbox,bootRecovery,visibility}){
 if(env.SYMPHONY_SESH_DISPATCH!=="enabled")return {status:"disabled"};
 if(!hasPolicy())return {status:"refused",code:"policy_not_configured"};
 const controller=port(env.SYMPHONY_BRIDGE_CONTROLLER_PORT,"8082"),elixir=port(env.SYMPHONY_BRIDGE_ELIXIR_PORT,"8083");
 const reserved=new Set([8080,8081,Number(env.PORT)||0]);
 if(!SECRET_RE.test(env.SYMPHONY_BRIDGE_SECRET??"")||!controller||!elixir||controller===elixir||reserved.has(controller)||reserved.has(elixir))
  return {status:"refused",code:"invalid_bridge_config"};
 try{
  const secret=env.SYMPHONY_BRIDGE_SECRET;
  const client=createBridgeClient({url:"http://127.0.0.1:"+elixir,secret,...(fetcher?{fetcher}:{})});
  // Per-ticket scope lives in the signed admission statement, never in the environment: a leftover
  // SYMPHONY_SCOPE_* variable is a stale pin that could silently disagree, so startup refuses.
  if(hasScopeEnv(env))throw new SeamError("invalid_scope_config");
  // An explicitly injected seam always wins. Admission has a real verifier; absent pinned keys it stays
  // admission_not_configured. The scope seam reads the repo, commit and file scope from that verifier's
  // verified (not consumed) statement, so it exists exactly when admission is configured from the environment.
  const injected=seams&&typeof seams==="object";
  const admission=injected&&seams.admission===undefined?admissionSeamFromEnv({env,store,log}):undefined;
  const scope=admission&&seams.scope===undefined?createScopeSeam({reader:admission}):undefined;
  // Same rule for validation and runtime: injected wins, absent config stays fail-closed, invalid config refuses startup.
  const sdk=loadSandbox?{loadSandbox}:{};
  const validation=injected&&seams.validation===undefined&&hasValidationEnv(env)?createValidationSeam({env,log,...sdk}):undefined;
  const runtime=injected&&seams.runtime===undefined&&hasRuntimeEnv(env)?createRuntimeSeam({env,...sdk}):undefined;
  const wired=injected?{...seams,...(admission?{admission}:{}),...(scope?{scope}:{}),...(validation?{validation}:{}),...(runtime?{runtime}:{})}:seams;
  const reportOwner=env.SYMPHONY_REPORT_OWNER_SUBJECT??env.SYMPHONY_ADMISSION_OWNER_SUBJECT;
  const dispatcher=createDispatcher({store,client,reportOwner,requireContract:true,visibility,seams:wired,log,bootRecovery});
  const server=createDispatchServer({secret,dispatcher});
  // A bind failure must degrade to "no dispatch", never crash the broker process.
  server.on("error",()=>log("SESH_DISPATCH refused listen_failed"));
  server.listen(controller,"127.0.0.1");
  return {status:"enabled",server,dispatcher,readContext:client.readContext};
 }catch(e){
  return {status:"refused",code:typeof e?.code==="string"?e.code:"invalid_bridge_config"};
 }
}
