// The operator's policy: the ONE place that names who Symphony is, which repositories it may act on, and
// how each is validated. Code holds only structural rules (hash and commit shapes, path traversal, bounds);
// no owner, repository, language, tool, account, grant or origin is a constant here. Unset or invalid
// policy refuses everything (fail closed), and the boot log names the policy version and digest.
//
//   SYMPHONY_POLICY_FILE  absolute path to the JSON document (preferred), or
//   SYMPHONY_POLICY       the same JSON inline
//
// {
//   "version": 1,
//   "service":  {"id","issuer","styx_subject","grants":["<verb>@<n>", ...],    who signs for whom; grants are one app's verbs
//                "read_only_grants"?:[...], "context_grants"?:[...], "worker_context_grants"?:[...]},         the same app's read-only subset; another app's read-only verbs
//   "connect":  {"origin":"https://...","issuer":"https://..."},                where capabilities are invoked; who issues tokens
//   "broker":   {"origin":"https://..."},                                        where workers reach the broker
//   "inference": {"base_url":"https://...", "model":"<id>"}?,                    optional: the one model endpoint the broker may call
//   "branches": {"prefix":"<handle>"},                                           work lands on <prefix>/<session>/<ticket>/<slug>
//   "repos":    {"<owner>/<name>" | "<owner>/*": "<profile>"},                  what may be acted on; exact beats wildcard
//   "profiles": {"<profile>": {"image"?:"<sandbox image>", "hosts":[...], "checks":[{name,cwd,cmd,args,timeoutMs}, ...]}}
// }
// A check is an opaque argument vector run without a shell. Its authority is the operator's: it never comes
// from a ticket, a worker, a proposal or a file in the repository, so any language's tools fit.
import {extraCapabilities} from "./ariadne-reads.mjs";
import {createHash} from "node:crypto";
import {readFileSync,lstatSync} from "node:fs";
import {isAbsolute} from "node:path";
import {SeamError} from "./dispatch-seams.mjs";

export const POLICY_VERSION=1;
const invalid=()=>new SeamError("invalid_policy");
const NAME=/^[a-z][a-z0-9-]{0,39}$/,SUBJECT=/^[0-9]{1,30}$/,GRANT=/^[a-z0-9][a-z0-9._-]{0,62}@[0-9]{1,3}$/;
const OWNER=/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/,REPO=/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ORIGIN=/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;
const IMAGE=/^[A-Za-z0-9][A-Za-z0-9./:@_-]{0,254}$/,PROFILE=/^[a-z0-9][a-z0-9_-]{0,39}$/;
const HOST=/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const CMD=/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/,SEG=/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const own=(o,keys)=>o&&typeof o==="object"&&!Array.isArray(o)&&Object.keys(o).every(k=>keys.includes(k));
const relPath=p=>p==="."||(typeof p==="string"&&p.length<=512&&p.split("/").every(s=>SEG.test(s)&&!s.endsWith(".")));

function parseChecks(list){
 if(!Array.isArray(list)||list.length<1||list.length>8)throw invalid();
 const names=new Set();
 return Object.freeze(list.map(c=>{
  if(!c||typeof c!=="object"||Array.isArray(c)||Object.keys(c).sort().join()!=="args,cmd,cwd,name,timeoutMs")throw invalid();
  const {name,cwd,cmd,args,timeoutMs}=c;
  if(typeof name!=="string"||!/^[a-z0-9-]{1,32}$/.test(name)||names.has(name)||!relPath(cwd)||typeof cmd!=="string"||!CMD.test(cmd)||
     !Array.isArray(args)||args.length>16||!args.every(a=>typeof a==="string"&&a.length<=256&&!/[\x00-\x1f\x7f]/.test(a))||
     !Number.isSafeInteger(timeoutMs)||timeoutMs<1000||timeoutMs>900000)throw invalid();
  names.add(name);
  return Object.freeze({name,cwd,cmd,args:Object.freeze([...args]),timeoutMs});
 }));
}
export function parsePolicy(doc,rawText){
 if(!own(doc,["version","service","connect","broker","inference","branches","repos","profiles"])||doc.version!==POLICY_VERSION)throw invalid();
 const sv=doc.service;
 if(!own(sv,["id","issuer","styx_subject","grants","read_only_grants","context_grants","worker_context_grants"])||!NAME.test(sv.id??"")||!NAME.test(sv.issuer??"")||!SUBJECT.test(sv.styx_subject??""))throw invalid();
 const grantList=(list,required)=>{
  if(list===undefined&&!required)return Object.freeze([]);
  if(!Array.isArray(list)||list.length<1||list.length>16||new Set(list).size!==list.length||!list.every(g=>typeof g==="string"&&GRANT.test(g)))throw invalid();
  return Object.freeze([...list]);
 };
 const appOf=g=>g.slice(0,g.indexOf("."));   // "<app>.<verb>@<n>"
 const grants=grantList(sv.grants,true),readOnly=grantList(sv.read_only_grants,false),context=grantList(sv.context_grants,false);
 const worker=grantList(sv.worker_context_grants,false);
 if(!worker.every(g=>extraCapabilities.includes(g)&&context.includes(g)))throw invalid();
 // One app's verbs, its read-only subset, and (optionally) another app's read-only verbs.
 const app=appOf(grants[0]);
 if(!grants.every(g=>g.includes(".")&&appOf(g)===app)||!readOnly.every(g=>grants.includes(g)))throw invalid();
 if(context.length&&(!context.every(g=>g.includes(".")&&appOf(g)===appOf(context[0]))||appOf(context[0])===app))throw invalid();
 if(!own(doc.connect,["origin","issuer"])||typeof doc.connect.origin!=="string"||!ORIGIN.test(doc.connect.origin)||typeof doc.connect.issuer!=="string"||!ORIGIN.test(doc.connect.issuer))throw invalid();
 if(!own(doc.broker,["origin"])||typeof doc.broker.origin!=="string"||!ORIGIN.test(doc.broker.origin))throw invalid();
 if(!own(doc.branches,["prefix"])||typeof doc.branches.prefix!=="string"||!/^[a-z0-9][a-z0-9-]{0,38}$/.test(doc.branches.prefix))throw invalid();
 if(doc.inference!==undefined&&(!own(doc.inference,["base_url","model"])||typeof doc.inference.base_url!=="string"||!/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?(\/[A-Za-z0-9._~\/-]{0,200})?$/.test(doc.inference.base_url)||doc.inference.base_url.endsWith("/")||typeof doc.inference.model!=="string"||!/^[A-Za-z0-9._\/-]{1,128}$/.test(doc.inference.model)))throw invalid();
 const profiles=new Map();
 if(!doc.profiles||typeof doc.profiles!=="object"||Array.isArray(doc.profiles))throw invalid();
 const pe=Object.entries(doc.profiles);
 if(pe.length<1||pe.length>50)throw invalid();
 for(const [name,p] of pe){
  if(!PROFILE.test(name)||!own(p,["image","hosts","checks"])||!Array.isArray(p.hosts)||p.hosts.length<1||p.hosts.length>8||
     new Set(p.hosts).size!==p.hosts.length||!p.hosts.every(h=>typeof h==="string"&&HOST.test(h))||
     (p.image!==undefined&&(typeof p.image!=="string"||!IMAGE.test(p.image))))throw invalid();
  profiles.set(name,Object.freeze({name,image:p.image,hosts:Object.freeze([...p.hosts]),checks:parseChecks(p.checks)}));
 }
 const exact=new Map(),owners=new Map();
 if(!doc.repos||typeof doc.repos!=="object"||Array.isArray(doc.repos))throw invalid();
 const re=Object.entries(doc.repos);
 if(re.length<1||re.length>2000)throw invalid();
 for(const [key,profile] of re){
  const [owner,name,...rest]=key.split("/");
  if(rest.length||!OWNER.test(owner??"")||!(name==="*"||(REPO.test(name??"")&&!name.includes("..")&&!name.endsWith(".git")))||!profiles.has(profile))throw invalid();
  (name==="*"?owners:exact).set(name==="*"?owner:key,profiles.get(profile));
 }
 const digest=createHash("sha256").update(rawText??JSON.stringify(doc)).digest("hex"); // the raw bytes when loaded, so Node and Elixir report the same digest
 return Object.freeze({version:POLICY_VERSION,digest,
  service:Object.freeze({id:sv.id,issuer:sv.issuer,styxSubject:sv.styx_subject,grants,readOnlyGrants:readOnly,contextGrants:context,workerContextGrants:worker,app}),
  connect:Object.freeze({origin:doc.connect.origin,issuer:doc.connect.issuer}),
  brokerOrigin:doc.broker.origin,
  branchPrefix:doc.branches.prefix,
  inference:doc.inference?Object.freeze({baseUrl:doc.inference.base_url,model:doc.inference.model}):null,
  // exact repo beats "<owner>/*"; no match is no authority
  profileFor(repo){
   if(typeof repo!=="string")return null;
   const i=repo.indexOf("/");
   if(i<1||repo.indexOf("/",i+1)!==-1)return null;
   const name=repo.slice(i+1);
   if(!REPO.test(name)||name.includes("..")||name.endsWith(".git"))return null;
   return exact.get(repo)??owners.get(repo.slice(0,i))??null;
  }});
}
export function loadPolicy(env=process.env){
 const file=env.SYMPHONY_POLICY_FILE,inline=env.SYMPHONY_POLICY;
 if(file===undefined&&inline===undefined)return null;
 if(file!==undefined&&inline!==undefined)throw invalid();
 let text;
 if(file!==undefined){
  if(typeof file!=="string"||!isAbsolute(file)||lstatSync(file).size>1048576)throw invalid();
  text=readFileSync(file,"utf8");
 }else{
  if(typeof inline!=="string"||inline.length>1048576)throw invalid();
  text=inline;
 }
 let doc;
 try{doc=JSON.parse(text);}catch{throw invalid();}
 return parsePolicy(doc,text);
}
let current=null;
export const configurePolicy=p=>{current=p??null;};
export function policy(){
 if(!current)throw new SeamError("policy_not_configured");
 return current;
}
export const hasPolicy=()=>current!==null;
