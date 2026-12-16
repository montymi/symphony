// Off by default. Only SYMPHONY_SESH_DISPATCH=enabled plus a valid private bridge
// configuration starts the loopback dispatch listener; anything else refuses.
import {createBridgeClient,SECRET_RE} from "./bridge-client.mjs";
import {admissionSeamFromEnv} from "./admission-adapter.mjs";
import {createDispatcher,createDispatchServer} from "./dispatch-bridge.mjs";
const port=(v,fallback)=>{
 const raw=v??fallback;
 const n=/^[1-9][0-9]{3,4}$/.test(raw)?Number(raw):0;
 return n>=1024&&n<=65535?n:0;
};
export function startSeshDispatch({env=process.env,store,seams,fetcher,log=console.log}){
 if(env.SYMPHONY_SESH_DISPATCH!=="enabled")return {status:"disabled"};
 const controller=port(env.SYMPHONY_BRIDGE_CONTROLLER_PORT,"8082"),elixir=port(env.SYMPHONY_BRIDGE_ELIXIR_PORT,"8083");
 const reserved=new Set([8080,8081,Number(env.PORT)||0]);
 if(!SECRET_RE.test(env.SYMPHONY_BRIDGE_SECRET??"")||!controller||!elixir||controller===elixir||reserved.has(controller)||reserved.has(elixir))
  return {status:"refused",code:"invalid_bridge_config"};
 try{
  const secret=env.SYMPHONY_BRIDGE_SECRET;
  const client=createBridgeClient({url:"http://127.0.0.1:"+elixir,secret,...(fetcher?{fetcher}:{})});
  // Admission is the only seam with a real adapter here; absent key config it stays
  // admission_not_configured. An explicitly injected seam always wins.
  const admission=seams&&typeof seams==="object"&&seams.admission===undefined?admissionSeamFromEnv({env,store,log}):undefined;
  const dispatcher=createDispatcher({store,client,seams:admission?{...seams,admission}:seams,log});
  const server=createDispatchServer({secret,dispatcher});
  // A bind failure must degrade to "no dispatch", never crash the broker process.
  server.on("error",()=>log("SESH_DISPATCH refused listen_failed"));
  server.listen(controller,"127.0.0.1");
  return {status:"enabled",server,dispatcher};
 }catch(e){
  return {status:"refused",code:typeof e?.code==="string"?e.code:"invalid_bridge_config"};
 }
}
