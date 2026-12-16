// Off by default. Only SYMPHONY_SESH_DISPATCH=enabled plus a valid private bridge
// configuration starts the loopback dispatch listener; anything else refuses.
import {createBridgeClient,SECRET_RE} from "./bridge-client.mjs";
import {createDispatcher,createDispatchServer} from "./dispatch-bridge.mjs";
import {createScopeSeam,hasScopeEnv} from "./scope-resolver.mjs";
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
  // An explicitly injected seam always wins. Absent SYMPHONY_SCOPE_* leaves the fail-closed default;
  // present-but-invalid scope config refuses startup (never a partial or guessed scope).
  const wired=seams&&typeof seams==="object"&&seams.scope===undefined&&hasScopeEnv(env)?{...seams,scope:createScopeSeam({env})}:seams;
  const dispatcher=createDispatcher({store,client,seams:wired,log});
  const server=createDispatchServer({secret,dispatcher});
  // A bind failure must degrade to "no dispatch", never crash the broker process.
  server.on("error",()=>log("SESH_DISPATCH refused listen_failed"));
  server.listen(controller,"127.0.0.1");
  return {status:"enabled",server,dispatcher};
 }catch(e){
  return {status:"refused",code:typeof e?.code==="string"?e.code:"invalid_bridge_config"};
 }
}
