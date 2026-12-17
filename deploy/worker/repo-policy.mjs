// Structural rules about repositories and tickets, and nothing named: WHICH repositories Symphony may act on
// is the operator's policy (policy.mjs), never a constant here. A repository is acted on only if the policy
// names it (exactly, or by "<owner>/*"). No policy, or no match, is no authority.
import {hasPolicy,policy} from "./policy.mjs";
export const isRepo=name=>hasPolicy()&&policy().profileFor(name)!==null;
export const isTicketId=n=>Number.isSafeInteger(n)&&n>=1&&n<=2147483647;
// The forge adapter (GitHub) addresses a repository by its name; the name must already be policy-approved.
export const repoUrl=name=>{if(!isRepo(name))throw Error("invalid repository");return "https://github.com/"+name+".git";};
export const apiRoot=name=>{if(!isRepo(name))throw Error("invalid repository");return "https://api.github.com/repos/"+name;};
// A PR address for exactly this repo, and nothing else.
export const isPrUrl=(name,url)=>isRepo(name)&&typeof url==="string"&&url.startsWith("https://github.com/"+name+"/pull/")&&/^[1-9][0-9]{0,9}$/.test(url.slice(("https://github.com/"+name+"/pull/").length));
// Lowercase kebab slug for branch segments; empty input gives the fallback.
export const slug=(text,max,fallback)=>{
 const s=String(text??"").normalize("NFKD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"").slice(0,max).replace(/-+$/,"");
 return s||fallback;
};
