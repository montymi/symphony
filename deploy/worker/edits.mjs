// The worker proposes small edits to files it read, never whole files; the trusted controller applies
// them to the pinned commit's real text. A model reply cannot hold a large file, and the worker's result
// is capped at 64 KiB, so whole-file output could never carry a change to a large file.
//
// Nothing here trusts the worker: every edit must name an admitted existing file, replace text that occurs
// exactly once in what that file currently is, and stay within size limits. The result is the same
// {path: complete text} map the validation and the GitHub writer already take.
export const MAX_FILE_BYTES=262144;          // one file's complete text after the edits
export const MAX_REPLACEMENT_BYTES=1048576;  // all files together
export const MAX_EDITS=200,MAX_EDIT_SIDE_BYTES=16384;
export {MAX_NEW_FILE_BYTES} from "./envelope.mjs";
import {MAX_NEW_FILE_BYTES} from "./envelope.mjs";
const bytes=s=>Buffer.byteLength(s);
const bad=()=>Error("invalid worker edits");
const plain=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const text=v=>typeof v==="string"&&!v.includes("\x00");

// The same bound the validation step and the GitHub writer enforce on the final text.
export const withinReplacementLimits=r=>plain(r)&&Object.values(r).every(v=>typeof v==="string"&&bytes(v)<=MAX_FILE_BYTES)&&
 Object.values(r).reduce((n,v)=>n+bytes(v),0)<=MAX_REPLACEMENT_BYTES;

// edits: [{path,old,new}] in the order made; newFiles: {path: complete text} for admitted new paths only.
// originals: {path: text at the pinned commit} for every path in edits. Returns {path: complete text}.
export function applyEdits({edits,newFiles={},files,addable=[],originals}){
 if(!Array.isArray(edits)||edits.length>MAX_EDITS||!plain(newFiles)||!Array.isArray(files)||!Array.isArray(addable)||!plain(originals))throw bad();
 const existing=new Set(files),additions=new Set(addable),working=new Map();
 for(const e of edits){
  if(!plain(e)||Object.keys(e).sort().join()!=="new,old,path"||typeof e.path!=="string"||!existing.has(e.path)||
     !text(e.old)||!text(e.new)||!e.old||e.old===e.new||bytes(e.old)>MAX_EDIT_SIDE_BYTES||bytes(e.new)>MAX_EDIT_SIDE_BYTES)throw bad();
  const current=working.has(e.path)?working.get(e.path):originals[e.path];
  if(!text(current))throw bad();                         // an edit to a file the controller could not read
  const at=current.indexOf(e.old);
  if(at<0||current.indexOf(e.old,at+1)>=0)throw bad();   // not found, or ambiguous: either is refused
  working.set(e.path,current.slice(0,at)+e.new+current.slice(at+e.old.length));
 }
 const out={};
 for(const [path,result] of working){
  if(result!==originals[path])out[path]=result;          // an edit that cancels out changes nothing
 }
 for(const [path,content] of Object.entries(newFiles)){
  if(!additions.has(path)||existing.has(path)||path in out||!text(content)||!content||bytes(content)>MAX_NEW_FILE_BYTES)throw bad();
  out[path]=content;
 }
 const entries=Object.entries(out);
 if(!entries.length||entries.some(([,v])=>bytes(v)>MAX_FILE_BYTES)||entries.reduce((n,[,v])=>n+bytes(v),0)>MAX_REPLACEMENT_BYTES)throw bad();
 return out;
}
