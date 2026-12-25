// Pure scope invariants shared by the statement verifier and the scope seam. The per-ticket values
// (repo commit, file lists) come from the signed admission statement; the INVARIANTS live here, in code:
// repo is a montymi repository (shape only; the signed statement names which), at most 16 paths, the per-segment path allowlist and rejections,
// and a Symphony-side deny list of sensitive paths. Hades (Charon) enforces the same rules before signing.
import {createHash} from "node:crypto";
export const MAX_SCOPE_PATHS=16;
const MAX_PATH=512;
// Allowlist, not denylist: wildcards, spaces, backslash, %, control, unicode, '->' etc. cannot appear.
const SEGMENT=/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
const DENIED_SEGMENTS=Object.freeze([".git",".github",".claude",".ssh"]);
const DENIED_BASENAMES=Object.freeze([".npmrc",".netrc"]);

export class ScopePolicyError extends Error{
 constructor(reason){super("scope_"+reason);this.name="ScopePolicyError";this.reason=reason;}
}
const fail=reason=>{throw new ScopePolicyError(reason);};

// Same canonical form dispatchOnce and the admission adapter hash: sorted files/newFiles.
export const DISCOVERY_MODE="repository";
// A signed scope that may change nothing (docs/contracts/report-runs.md). It only ever narrows: such a run reads the whole
// repository at the pinned commit and has no file to create.
export const REPORT_EFFECT="report";
export function fileScopeHash({files,newFiles,readMode,effect}){
 if(readMode!==undefined&&readMode!==DISCOVERY_MODE)fail("shape");
 if(effect!==undefined&&(effect!==REPORT_EFFECT||readMode!==DISCOVERY_MODE||newFiles.length))fail("shape");
 return createHash("sha256").update(JSON.stringify({files:[...files].sort(),newFiles:[...newFiles].sort(),...(readMode===undefined?{}:{readMode}),...(effect===undefined?{}:{effect})})).digest("hex");
}
// Deny list for sensitive paths. Deliberately independent of (and checked before) the path allowlist,
// so it stays in force even if the allowlist is ever loosened. Lockfiles are NOT denied.
export function isDeniedPath(p){
 if(typeof p!=="string")return false;
 const segs=p.toLowerCase().split("/"),base=segs[segs.length-1];
 return segs.some(s=>DENIED_SEGMENTS.includes(s))||base.startsWith(".env")||DENIED_BASENAMES.includes(base)||base.endsWith(".pem")||base.endsWith(".key");
}
// Shared by the durable broker and the immutable Git-tree adapter.
export function isDiscoveryPath(p){
 return typeof p==="string"&&p.length>0&&p.length<=MAX_PATH&&p.split("/").length<=20&&
  p.split("/").every(s=>SEGMENT.test(s)&&!s.endsWith("."))&&!isDeniedPath(p);
}
function checkPath(p){
 if(typeof p!=="string")fail("shape");
 if(isDeniedPath(p))fail("denied");
 if(p.length>MAX_PATH)fail("path");
 // Leading dot is refused per segment, so ".", "..", ".git" and hidden entries are all rejected.
 for(const s of p.split("/"))if(!SEGMENT.test(s)||s.endsWith("."))fail("path");
}
// Throws ScopePolicyError(reason) with reason in shape|denied|path|duplicate|conflict|count; returns true.
export function checkScopePaths(files,newFiles){
 if(!Array.isArray(files)||!Array.isArray(newFiles)||files.length<1)fail("shape");
 const all=[...files,...newFiles];
 all.forEach(checkPath);
 if(all.length>MAX_SCOPE_PATHS)fail("count");
 const set=new Set(all.map(p=>p.toLowerCase()));
 if(set.size!==all.length)fail("duplicate");
 // A path may not be both a file and a directory of another admitted path (symlink/dir confusion).
 for(const p of set){const parts=p.split("/");for(let i=1;i<parts.length;i++)if(set.has(parts.slice(0,i).join("/")))fail("conflict");}
 return true;
}
