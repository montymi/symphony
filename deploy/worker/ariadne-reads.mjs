// Single-repository, single-commit reads eligible for separate worker authorization.
// This list describes the protocol. It cannot grant a tool.
import {DISCOVERY_MODE,isDiscoveryPath} from "./scope-policy.mjs";

export const extraReads=Object.freeze(["coverage","crypto","impact","outline","overlap","radar","scope","xray"]);
export const extraCapabilities=Object.freeze(extraReads.map(v=>"ariadne."+v+"@1"));

export function validWorkerQueries(verbs,mode,verified,asOf,commit){
 return mode===DISCOVERY_MODE&&verified===true&&asOf===commit&&
   Array.isArray(verbs)&&verbs.length>0&&verbs.length<=extraReads.length&&
   verbs.every((v,i)=>extraReads.includes(v)&&(i===0||verbs[i-1]<v));
}

// An operand is data, never a repository, revision, URL, or free-form sentence.
const operand=(s,max)=>s.length<=max&&s.toLowerCase()!=="system"&&
 /^[a-zA-Z0-9_./-]+$/.test(s)&&isDiscoveryPath(s)&&
 s.split("/").every(p=>/^[a-zA-Z0-9_]/.test(p)&&!/[.](key|pem)$/i.test(p));
export function extraOperand(verb,name){
 if(typeof name!=="string"||name.length>400)return false;
 switch(verb){
  case "radar":case "coverage":case "xray":return name==="";
  case "outline":case "crypto":case "impact":return name===""||operand(name,120);
  case "scope":return operand(name,400);
  case "overlap":{
   const parts=name.split("~");
   return parts.length>=2&&parts.length<=4&&new Set(parts).size===parts.length&&parts.every(s=>operand(s,120));
  }
  default:return false;
 }
}
