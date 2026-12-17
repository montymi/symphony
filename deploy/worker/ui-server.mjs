// The run viewer's read API: GETs under /ui/api on the controller's loopback listener, each needing the bearer
// token (SYMPHONY_UI_TOKEN, 64 hex chosen by the operator). The viewer gateway (deploy/viewer_gateway) holds that
// token, signs the person in and serves the page; the browser never sees it. Off when no token is configured:
// /ui/api is then a 404 like any other path. Nothing here can start, stop, claim, edit or release anything.
import {createHash,timingSafeEqual} from "node:crypto";
export const UI_TOKEN_RE=/^[0-9a-f]{64}$/;
const common={"x-content-type-options":"nosniff","referrer-policy":"no-referrer","cache-control":"no-store","cross-origin-resource-policy":"same-origin"};
const json=(res,status,body)=>{res.writeHead(status,{"content-type":"application/json; charset=utf-8",...common});res.end(JSON.stringify(body));};
const digest=v=>createHash("sha256").update(v).digest();
export const isUiPath=url=>typeof url==="string"&&(url==="/ui/api"||url.startsWith("/ui/api/"));

export function createUi({store,token}){
 if(typeof token!=="string"||!UI_TOKEN_RE.test(token)||typeof store?.listRuns!=="function")throw Error("invalid run viewer configuration");
 const want=digest(token);
 const authorized=req=>{
  const h=req.headers.authorization;
  return typeof h==="string"&&/^Bearer [0-9a-f]{64}$/.test(h)&&timingSafeEqual(digest(h.slice(7)),want);
 };
 return function ui(req,res){
  try{
   const url=new URL(req.url,"http://localhost");
   const path=url.pathname;
   if(req.method!=="GET")return json(res,405,{error:"method not allowed"});
   if(!authorized(req))return json(res,401,{error:"unauthorized"});
   if(path==="/ui/api/runs"&&url.search==="")return json(res,200,{now:Date.now(),runs:store.listRuns(30)});
   const m=/^\/ui\/api\/runs\/(sesh-[0-9a-f]{64})(?:\/(events|usage))?$/.exec(path);
   if(!m)return json(res,404,{error:"not found"});
   const run=store.getRun(m[1]);
   if(run===undefined)return json(res,404,{error:"not found"});
   if(m[2]===undefined&&url.search==="")return json(res,200,{run:{name:run.name,ticket:run.ticket_id,revision:run.revision,state:run.state,updated_at:run.updated_at,expires_at:run.expires_at}});
   if(m[2]==="usage"&&url.search==="")return json(res,200,store.usageForRun(run.name));
   if(m[2]==="events"){
    const after=url.searchParams.get("after"),limit=url.searchParams.get("limit");
    const a=after===null?0:Number(after),l=limit===null?200:Number(limit);
    if(!Number.isSafeInteger(a)||a<0||!Number.isSafeInteger(l)||l<1||l>500)return json(res,400,{error:"bad request"});
    const events=store.traceEvents(run.name,a,l);
    return json(res,200,{state:run.state,events,last:events.length?events[events.length-1].seq:a});
   }
   return json(res,404,{error:"not found"});
  }catch{
   if(!res.headersSent)json(res,500,{error:"error"});
  }
 };
}
