// Symphony-Report/1 (docs/contracts/report-runs.md): a ticket that asks for findings to be read and judged, and nothing else.
// Pure rules, no I/O. The request is the owner's; everything in a verdict is a model's and is treated as hostile: it can only
// become words from the lists below, line numbers, and names of files this run was really served.
import {checkScopePaths,isDiscoveryPath,REPORT_EFFECT} from "./scope-policy.mjs";
export {REPORT_EFFECT};
export const MAX_ROWS=12,MAX_ROW=290,MAX_CITES=3;
// The words a worker may use. Sesh keeps the same lists (styx/report.py); report-request-vectors.json holds them to it.
export const WORDS=Object.freeze({
 basis:Object.freeze({
  likely_real:Object.freeze(["no_guard","weak_guard","unsafe_default","exposed_secret"]),
  likely_false:Object.freeze(["guard","constant_input","operator_input","test_only","rule_misfit"]),
  unsure:Object.freeze(["needs_callers","needs_configuration","outside_repository","not_enough_evidence"])}),
 reach:Object.freeze(["anyone","signed_in","service","operator","none_found","unknown"]),
 impact:Object.freeze(["code_run","data_read","data_change","sign_in","outage","secret","minor","none","unknown"]),
 unchecked:Object.freeze(["callers","configuration","deployment","other_repositories","framework"]),
 role:Object.freeze(["source","guard","sink","caller"])});
// A basis that names a kind of line stands only on a cite of that kind.
export const BASIS_ROLE=Object.freeze({guard:"guard",weak_guard:"guard",constant_input:"source",operator_input:"source"});
// Said only by the controller, about a row whose evidence failed or that nobody answered.
export const CONTROLLER_BASIS=Object.freeze(["evidence_failed","not_answered"]);
const HEADER=/^Symphony-Report\/1 ([0-9a-f]{40})$/,QUESTION=/^Question ([!-~][ -~]{0,398})$/;
const ASKED=/^F([1-9][0-9]?) \| (\S+) \| ([1-9][0-9]{0,6}) \| ([A-Za-z0-9._-]{1,200}) \| ([0-9a-f]{8,64}|-)$/;
const CITED_PATH=/^[A-Za-z0-9._@+/-]{1,200}$/;
const refuse=detail=>{throw Object.assign(Error("report_refused"),{code:"report_refused",detail});};

// Anything that starts like a report request is one, well formed or refused. It never falls back to a run that writes.
export const asksReport=description=>typeof description==="string"&&/^\s*symphony-report/i.test(description);
export function parseReport(description){
 if(!asksReport(description))return undefined;
 if(/symphony-spec/i.test(description)||!/^[ -~\n]*$/.test(description))refuse("report_text");
 const [header,question,...lines]=description.split("\n");
 const h=HEADER.exec(header),q=QUESTION.exec(question??"");
 if(!h||!q)refuse("report_header");
 if(lines.length<1||lines.length>MAX_ROWS)refuse("report_rows");
 const rows=lines.map((line,i)=>{
  const m=ASKED.exec(line);
  if(!m||Number(m[1])!==i+1)refuse("report_row");
  return Object.freeze({id:"F"+m[1],path:m[2],line:Number(m[3]),rule:m[4],key:m[5]==="-"?"":m[5]});
 });
 const files=[...new Set(rows.map(r=>r.path))].sort();
 try{checkScopePaths(files,[]);}catch{refuse("report_path");}
 return Object.freeze({commit:h[1],question:q[1],files:Object.freeze(files),rows:Object.freeze(rows)});
}

const plain=v=>v!==null&&typeof v==="object"&&!Array.isArray(v);
const exact=(v,keys)=>plain(v)&&Object.keys(v).sort().join()===keys;
const lineNo=n=>Number.isSafeInteger(n)&&n>=1&&n<=9999999;
const doubted=(id,basis)=>({id,verdict:"unsure",basis,reach:"unknown",impact:"unknown",unchecked:["everything"],cites:[]});

// Which files the controller has to read to check these verdicts: only ones the broker served, whatever else is named.
export function citedFiles(verdicts,request,served){
 const asked=new Map(request.rows.map(r=>[r.id,r])),want=new Set();
 for(const v of Array.isArray(verdicts)?verdicts.slice(0,MAX_ROWS*2):[]){
  if(asked.has(v?.id))want.add(asked.get(v.id).path);
  for(const c of Array.isArray(v?.cites)?v.cites.slice(0,MAX_CITES):[])if(typeof c?.path==="string")want.add(c.path);
 }
 return [...want].filter(p=>served.has(p)&&isDiscoveryPath(p)).sort();
}

// The answer for every asked id. A quote must be the exact text of its line in the file the CONTROLLER read at the pinned
// commit, and the file must have been served to the run. A row that fails any rule is kept, as unsure: never dropped.
export function judge(verdicts,request,{served,sources}){
 const given=new Map(),repeated=new Set();
 for(const v of Array.isArray(verdicts)?verdicts:[]){
  if(!request.rows.some(r=>r.id===v?.id))continue;
  if(given.has(v.id))repeated.add(v.id);
  given.set(v.id,v);
 }
 const holds=(path,line,quote)=>{
  if(typeof quote!=="string"||!quote.trim()||!served.has(path)||typeof sources.get(path)!=="string"||!lineNo(line))return false;
  return sources.get(path).split("\n")[line-1]?.trim()===quote.trim();
 };
 const check=(row,v)=>{
  if(repeated.has(row.id)||!exact(v,"basis,cites,id,impact,quote,reach,unchecked,verdict"))return;
  const {verdict,basis,reach,impact,unchecked,cites}=v;
  const known=verdict==="duplicate"?request.rows.some(r=>r.id===basis&&r.id!==row.id):Object.hasOwn(WORDS.basis,verdict)&&WORDS.basis[verdict].includes(basis);
  if(!known||!WORDS.reach.includes(reach)||!WORDS.impact.includes(impact)||!Array.isArray(unchecked)||!unchecked.length||
     new Set(unchecked).size!==unchecked.length||!unchecked.every(w=>WORDS.unchecked.includes(w))||
     !Array.isArray(cites)||cites.length>MAX_CITES)return;
  if(!cites.every(c=>exact(c,"line,path,quote,role")&&WORDS.role.includes(c.role)&&typeof c.path==="string"&&CITED_PATH.test(c.path)&&
     isDiscoveryPath(c.path)&&holds(c.path,c.line,c.quote)))return;
  if(verdict!=="unsure"&&!holds(row.path,row.line,v.quote))return;
  // The finding's own line is the quote, never evidence about itself.
  if(cites.some(c=>c.path===row.path&&c.line===row.line))return;
  if(verdict==="likely_false"&&!cites.length)return;
  if(Object.hasOwn(BASIS_ROLE,basis)&&!cites.some(c=>c.role===BASIS_ROLE[basis]))return;
  return {id:row.id,verdict,basis,reach,impact,unchecked:[...unchecked],cites:cites.map(({role,path,line})=>({role,path,line}))};
 };
 const out=request.rows.map(row=>given.has(row.id)?check(row,given.get(row.id))??doubted(row.id,"evidence_failed"):doubted(row.id,"not_answered"));
 const stands=new Set(out.filter(r=>r.verdict!=="duplicate"&&!CONTROLLER_BASIS.includes(r.basis)).map(r=>r.id));
 return out.map(r=>r.verdict==="duplicate"&&!stands.has(r.basis)?doubted(r.id,"evidence_failed"):r);
}

// Report/1 has no authenticated scanner severity. Until it does, any decisive verdict may
// be High. Recheck all of them (including duplicates); already-unsure rows cannot be strengthened.
// Selection happens in the controller after quote validation, not on a model-supplied severity.
export function verificationRows(request,first){
 const decisive=new Set(first.filter(r=>r.verdict!=="unsure").map(r=>r.id));
 return request.rows.filter(r=>decisive.has(r.id));
}

// Compare independent, separately judged rows. Agreement must include the reason, exposure and
// impact, not just the label. A checked caller is mandatory for a decisive second answer.
// No caller found is not proof of absence; do not promote or silently retain a first-pass verdict.
export function reconcileVerification(first,selected,second){
 const ids=new Set(selected.map(r=>r.id)),byId=new Map(second.map(r=>[r.id,r]));
 const counts={requested:ids.size,confirmed:0,disagreed:0,missing:0,noCaller:0};
 const result=first.map(r=>{
  if(!ids.has(r.id))return r;
  const v=byId.get(r.id);
  if(!v||CONTROLLER_BASIS.includes(v.basis)){
   counts.missing++;
   return doubted(r.id,v?.basis==="evidence_failed"?"evidence_failed":"not_answered");
  }
  if(!v.cites.some(c=>c.role==="caller")||v.unchecked.includes("callers")||["none_found","unknown"].includes(v.reach)){
   counts.noCaller++;
   return {...doubted(r.id,"needs_callers"),unchecked:["callers"]};
  }
  if(["verdict","basis","reach","impact"].some(k=>r[k]!==v[k])){
   counts.disagreed++;
   return {...doubted(r.id,"not_enough_evidence"),unchecked:[...WORDS.unchecked]};
  }
  // Prefer independent evidence and keep any uncertainty not resolved by checking the caller.
  // Sesh limits each row to 290 characters: put the shortest caller first, and do
  // not publish a decisive verdict if even that caller would be truncated away.
  const confirmed={...v,cites:[...v.cites].sort((a,b)=>Number(b.role==="caller")-Number(a.role==="caller")||
    (a.role==="caller"&&b.role==="caller"?(a.path+":"+a.line).length-(b.path+":"+b.line).length:0)),
   unchecked:[...new Set([...r.unchecked.filter(w=>w!=="callers"),...v.unchecked])]};
  if(!reportText([confirmed]).includes(" caller@")){
   counts.noCaller++;
   return {...doubted(r.id,"not_enough_evidence"),unchecked:[...WORDS.unchecked]};
  }
  counts.confirmed++;
  return confirmed;
 });
 // A duplicate cannot stand if its target lost its independent verdict. Do not count it as confirmed.
 const stands=new Set(result.filter(r=>r.verdict!=="duplicate"&&r.verdict!=="unsure").map(r=>r.id));
 const rows=result.map(r=>{
  if(r.verdict!=="duplicate"||stands.has(r.basis))return r;
  counts.confirmed--;counts.disagreed++;
  return {...doubted(r.id,"not_enough_evidence"),unchecked:[...WORDS.unchecked]};
 });
 return {rows,counts};
}

// The rows as Sesh takes them. A citation that does not fit is counted, not cut.
export function reportText(rows){
 return rows.map(r=>{
  const head=`${r.id} ${r.verdict} ${r.basis} reach=${r.reach} impact=${r.impact} unchecked=${r.unchecked.join()}`;
  const cites=r.cites.map(c=>` ${c.role}@${c.path}:${c.line}`);
  let kept=cites.length;
  const text=()=>head+cites.slice(0,kept).join("")+(kept<cites.length?" more="+(cites.length-kept):"");
  while(text().length>MAX_ROW)kept--;
  return text();
 }).join("; ");
}
export const REPORT_TEXT=/^F[1-9][0-9]? [A-Za-z0-9 ._@+/,:;=_-]{1,3599}$/;
