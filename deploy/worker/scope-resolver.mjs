// Operator-owned run scope for Sesh dispatch. Configured ONLY from operator environment,
// parsed strictly once at construction. Never reads ticket text, worker output or poller
// input: resolve() looks at nothing but the ticket id of an already-approved binding.
//   SYMPHONY_SCOPE_REPO       exactly "montymi/sesh"
//   SYMPHONY_SCOPE_COMMIT     full lowercase 40-hex commit SHA
//   SYMPHONY_SCOPE_FILES      comma-separated existing paths to modify (1..16)
//   SYMPHONY_SCOPE_NEW_FILES  optional comma-separated paths to create (files+new <= 16)
import {createHash} from "node:crypto";
import {SeamError} from "./dispatch-seams.mjs";
export const SCOPE_ENV_KEYS=Object.freeze(["SYMPHONY_SCOPE_REPO","SYMPHONY_SCOPE_COMMIT","SYMPHONY_SCOPE_FILES","SYMPHONY_SCOPE_NEW_FILES"]);
const REPO="montymi/sesh",SHA=/^[0-9a-f]{40}$/,MAX_PATHS=16,MAX_PATH=512,MAX_LIST=4096;
// Allowlist, not denylist: wildcards, spaces, backslash, %, control, unicode, '->' etc. cannot appear.
const SEGMENT=/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const invalid=()=>new SeamError("invalid_scope_config");
const sha=v=>createHash("sha256").update(v).digest("hex");

// Same canonical form dispatchOnce and the admission adapter hash: sorted files/newFiles.
export function fileScopeHash({files,newFiles}){
 return sha(JSON.stringify({files:[...files].sort(),newFiles:[...newFiles].sort()}));
}
function parsePath(p){
 if(p.length>MAX_PATH)throw invalid();
 const segs=p.split("/");
 // Leading dot is refused per segment, so ".", "..", ".git" and hidden entries are all rejected.
 for(const s of segs)if(!SEGMENT.test(s)||s.endsWith("."))throw invalid();
 return p;
}
function parseList(raw,{required}){
 if(raw===undefined){if(required)throw invalid();return [];}
 if(typeof raw!=="string"||raw===""||Buffer.byteLength(raw)>MAX_LIST)throw invalid();
 return raw.split(",").map(parsePath);
}
export function parseScope(env){
 if(!env||typeof env!=="object")throw invalid();
 if(env.SYMPHONY_SCOPE_REPO!==REPO||!SHA.test(env.SYMPHONY_SCOPE_COMMIT??""))throw invalid();
 const files=parseList(env.SYMPHONY_SCOPE_FILES,{required:true}),newFiles=parseList(env.SYMPHONY_SCOPE_NEW_FILES,{required:false});
 const all=[...files,...newFiles];
 if(all.length>MAX_PATHS||new Set(all.map(p=>p.toLowerCase())).size!==all.length)throw invalid();
 // A path may not be both a file and a directory of another admitted path (symlink/dir confusion).
 const set=new Set(all.map(p=>p.toLowerCase()));
 for(const p of set){const parts=p.split("/");for(let i=1;i<parts.length;i++)if(set.has(parts.slice(0,i).join("/")))throw invalid();}
 const sorted={files:Object.freeze([...files].sort()),newFiles:Object.freeze([...newFiles].sort())};
 return Object.freeze({repo:Object.freeze({name:REPO,commit:env.SYMPHONY_SCOPE_COMMIT}),
  files:sorted.files,newFiles:sorted.newFiles,fileScopeHash:fileScopeHash(sorted)});
}
export const hasScopeEnv=env=>!!env&&typeof env==="object"&&SCOPE_ENV_KEYS.some(k=>env[k]!==undefined);

export function createScopeSeam({env}){
 const scope=parseScope(env); // throws SeamError("invalid_scope_config"); env is snapshotted here
 return Object.freeze({configured:true,
  async resolve(binding){
   // Only the approved ticket id is consulted; nothing else on the binding can influence scope.
   if(!binding||typeof binding!=="object"||binding.ticketId!==30)throw new SeamError("scope_binding_invalid");
   return scope;
  }});
}
