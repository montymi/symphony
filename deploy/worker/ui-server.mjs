import {qualityEvidence} from "./quality-review.mjs";
import {validationEvidence,validationRounds} from "./validation-evidence.mjs";
import {authorityEvidence} from "./authority-evidence.mjs";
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
const ISSUER=/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;
export function parseRunVisibility(value){
 if(value===undefined)return "shared";
 if(value!=="shared"&&value!=="per-initiator")throw Error("invalid run visibility: use shared or per-initiator");
 return value;
}
function viewerFromHeader(value,issuer){
 if(typeof issuer!=="string"||!ISSUER.test(issuer))return undefined;
 if(typeof value!=="string"||value.length>2048||!/^[A-Za-z0-9_-]+$/.test(value))return undefined;
 try{
  const raw=Buffer.from(value,"base64url");
  if(raw.toString("base64url")!==value)return undefined;
  const text=new TextDecoder("utf-8",{fatal:true}).decode(raw),viewer=JSON.parse(text);
  if(!viewer||typeof viewer!=="object"||Array.isArray(viewer)||Object.keys(viewer).sort().join()!=="admin,issuer,subject"||
     viewer.issuer!==issuer||typeof viewer.subject!=="string"||!viewer.subject||viewer.subject.length>200||
     /[\x00-\x1f\x7f]/.test(viewer.subject)||!viewer.subject.isWellFormed()||typeof viewer.admin!=="boolean")return undefined;
  return viewer;
 }catch{return undefined;}
}

// A missing or unreadable snapshot leaves release status unknown. Keep the run list usable.
function releaseSnapshot(store){
 try{
  const {open_run,dispatch_locked,draining,idle}=store.releaseStatus();
  if(typeof open_run==="boolean"&&typeof dispatch_locked==="boolean"&&typeof draining==="boolean"&&
     idle===(!open_run&&!dispatch_locked&&!draining))return {open_run,dispatch_locked,draining,idle};
 }catch{}
}

export function createUi({store,token,visibility="shared",issuer,reviewReader}){
 visibility=parseRunVisibility(visibility);
 if(typeof token!=="string"||!UI_TOKEN_RE.test(token)||typeof store?.listRuns!=="function")throw Error("invalid run viewer configuration");
 if(visibility==="per-initiator"&&(typeof issuer!=="string"||!ISSUER.test(issuer)||
    typeof store.canViewRun!=="function"||typeof store.unassignedRunCount!=="function"||typeof store.runOwner!=="function"))throw Error("invalid private run viewer configuration");
 const want=digest(token);
 const authorized=req=>{
  const h=req.headers.authorization;
  return typeof h==="string"&&/^Bearer [0-9a-f]{64}$/.test(h)&&timingSafeEqual(digest(h.slice(7)),want);
 };
 return function ui(req,res){
  try{
   res.setHeader?.("x-symphony-run-visibility",visibility);
   const url=new URL(req.url,"http://localhost");
   const path=url.pathname;
   if(req.method!=="GET")return json(res,405,{error:"method not allowed"});
   if(!authorized(req))return json(res,401,{error:"unauthorized"});
   const requestedVisibility=req.headers["x-symphony-run-visibility"];
   if((visibility==="per-initiator"&&requestedVisibility===undefined)||
      (requestedVisibility!==undefined&&requestedVisibility!==visibility))return json(res,503,{error:"run visibility configuration mismatch"});
   // Both gateway modes project an authenticated principal. Only private mode
   // scopes history by that identity. Global release status always requires admin.
   const principal=requestedVisibility===visibility?viewerFromHeader(req.headers["x-symphony-viewer"],issuer):undefined;
   const viewer=visibility==="per-initiator"?principal:undefined;
   if(visibility==="per-initiator"&&viewer===undefined)return json(res,401,{error:"unauthorized"});
   const review=viewer?.admin===true;
   if(path==="/ui/api/runs"&&url.search==="")return json(res,200,{now:Date.now(),visibility,review,
    release:principal?.admin===true?releaseSnapshot(store):undefined,
    ...(review?{legacy_unassigned:store.unassignedRunCount()}:{}),runs:store.listRuns(30,viewer)});
   // One call's complete reasoning, fetched when the viewer opens it (the events carry only a preview).
   const mr=/^\/ui\/api\/runs\/(sesh-[0-9a-f]{64})\/events\/([1-9][0-9]{0,8})\/reasoning$/.exec(path);
   const m=mr??/^\/ui\/api\/runs\/(sesh-[0-9a-f]{64})(?:\/(events|usage))?$/.exec(path);
   if(!m)return json(res,404,{error:"not found"});
   const run=store.getRun(m[1]);
   if(run===undefined||(viewer!==undefined&&!store.canViewRun(run.name,viewer)))return json(res,404,{error:"not found"});
   if(mr){
    if(url.search!=="")return json(res,400,{error:"bad request"});
    const text=store.traceReasoning(run.name,Number(mr[2]));
    return text===undefined?json(res,404,{error:"not found"}):json(res,200,{seq:Number(mr[2]),text});
   }
   if(m[2]===undefined&&url.search===""){
    const validation=validationEvidence(store,run),rounds=validationRounds(store,run),authority=authorityEvidence(store,run,validation);
    const respond=quality=>json(res,200,{run:{name:run.name,ticket:run.ticket_id,revision:run.revision,state:run.state,updated_at:run.updated_at,expires_at:run.expires_at,
     ...(review?{ownership:store.runOwner(run.name)===undefined?"legacy-unassigned":"assigned"}:{})},validation,rounds,quality,authority});
    const evidence=qualityEvidence(store,run,validation,reviewReader);
    return evidence instanceof Promise?evidence.then(respond):respond(evidence);
   }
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
