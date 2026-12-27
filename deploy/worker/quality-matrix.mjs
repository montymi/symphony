// Trusted controller only. Keep source coordinates and fixed vocabulary, never
// ticket text, code, comments, free-form model labels or check output.
import {createHash} from "node:crypto";
import {checkScopePaths,fileScopeHash} from "./scope-policy.mjs";
import {blobId,treeId} from "./git-objects.mjs";
import {receiptId} from "./validation-receipt.mjs";
import {binding} from "./resume-binding.mjs";

const digest=text=>createHash("sha256").update(text).digest("hex");
import {testPath} from "./contract.mjs";
const topics={
 authorization:/\b(authori[sz]\w*|permissions?|owners?|roles?)\b/i,
 revisions:/\b(revisions?|history|version\w*)\b/i,
 concurrency:/\b(concurren\w*|stale|race|atomic)\b/i,
 validation:/\b(validat\w*|reject\w*|invalid)\b/i,
 interface:/\b(ui|frontend|browser|interface)\b/i,
 tests:/\b(tests?|testing|coverage|regression)\b/i,
};
// An acceptance gate is an approved line that opens with [machine] or [person], after an optional list mark.
// The tag says who can check it; the wording stays in Sesh. docs/contracts/acceptance-gates.md.
const GATES=["machine","person"];
const gateOf=text=>/^\s*(?:[-*]\s+)?\[(machine|person)\]\s+\S/i.exec(text)?.[1].toLowerCase();
const valid=(v)=>{if(!v)throw Error("invalid QA evidence");};
const MAX_ROWS=64;
function references(text,paths){
 const words=new Set(text.split(/[^A-Za-z0-9._@+\/-]+/).map(w=>w.replace(/\.$/,"")));
 return paths.flatMap((path,i)=>words.has(path)?[i]:[]);
}
function matrix({title,description},paths){
 const lines=[title,...description.split(/\r\n?|\n/)];
 const rows=[];
 for(const [line,text] of lines.entries()){
  if(!text.trim())continue;
  if(rows.length===MAX_ROWS)return {rows,truncated:true};
  const gate=line?gateOf(text):undefined; // the title is never a gate
  rows.push({line,topics:Object.keys(topics).filter(k=>topics[k].test(text)),refs:references(text,paths),...(gate?{gate}:{})});
 }
 return {rows,truncated:false};
}
// Check each proposed blob against the trees prepared by the trusted writer.
// A file in scope is not necessarily part of the candidate.
function changedFiles(plan,replacements){
 const trees=new Map(plan.payload.trees.map(t=>[t.sha,t.tree]));
 return Object.entries(replacements).map(([path,content])=>{
  const parts=path.split("/");
  let sha=plan.tree;
  for(const [i,part] of parts.entries()){
   const tree=trees.get(sha);
   valid(tree&&treeId(tree)===sha);
   const entry=tree.find(e=>e.path===part);
   valid(entry?.type===(i===parts.length-1?"blob":"tree"));
   sha=entry.sha;
  }
  valid(sha===blobId(content));
  return {path,blob:sha};
 });
}
export function createQualityMatrix(db,priorRed){
 db.exec(`CREATE TABLE IF NOT EXISTS quality_evidence (
  run_name TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL, digest TEXT NOT NULL,
  PRIMARY KEY(run_name,kind)
 ) STRICT;`);
 const put=(name,kind,value)=>{
  const data=JSON.stringify(value);
  valid(Buffer.byteLength(data)<=65536);
  db.prepare("INSERT INTO quality_evidence VALUES(?,?,?,?)").run(name,kind,data,digest(data));
 };
 const read=(name,kind)=>{
  const r=db.prepare("SELECT data,digest FROM quality_evidence WHERE run_name=? AND kind=?").get(name,kind);
  if(!r)return;
  valid(r.digest===digest(r.data));
  const data=JSON.parse(r.data);
  valid(data.run===name);
  return data;
 };
 const bound=name=>{
  const run=db.prepare("SELECT * FROM runs WHERE name=?").get(name);
  const b=run&&binding(db,run);
  valid(b);
  return b;
 };
 return {
  capture(name,approved,scope){
   const {run,pre,scopeHash}=bound(name);
   valid(run.state==="reserved"&&scopeHash===fileScopeHash(scope));
   checkScopePaths(scope.files,scope.newFiles);
   const {title,description}=approved;
   valid(typeof title==="string"&&typeof description==="string"&&
     "sha256:"+digest(JSON.stringify([title,description]))===pre.text_hash);
   put(name,"intent",{run:name,textHash:pre.text_hash,scope,...matrix(approved,[...scope.files,...scope.newFiles])});
  },
  contract(name,spec,proof,receipt){
   const b=bound(name),{run,pre}=b;
   const recorded=JSON.parse(pre.evidence);
   const {scope}=read(name,"intent");
   const paths=[...scope.files,...scope.newFiles];
   const green=receiptId(receipt);
   // A carried proof must still resolve to the authenticated original round.
   // The passing receipt always belongs to this new claim and candidate.
   if(proof.redRun)valid(JSON.stringify(priorRed(b,spec,proof.redRun,Date.now()))===JSON.stringify(proof));
   const red=db.prepare("SELECT round,receipt FROM validation_rounds WHERE run_name=? AND digest=?").get(proof.redRun??name,proof.roundReceipt);
   valid(run.state==="stopped"&&spec.id===recorded.contract&&spec.graph===recorded.contextHash&&
    red&&receiptId(JSON.parse(red.receipt))===proof.roundReceipt&&spec.cases.every(item=>JSON.parse(red.receipt).checks.some(c=>c.on==="candidate"&&c.name===proof.checks[item.id]&&c.outcome==="failed"))&&
    db.prepare("SELECT digest FROM validation_receipts WHERE run_name=?").get(name)?.digest===green);
   put(name,"contract",{run:name,spec:spec.id,graph:spec.graph,base:spec.base,green,round:red.round,
    red:proof.roundReceipt,tests:proof.tests,...(proof.corrections?{corrections:proof.corrections}:{}),...(proof.redRun?{redRun:proof.redRun}:{}),
    ...(spec.parent?{pr:spec.parent.number,head:spec.parent.head,parent:spec.parent.run}:{}),
    cases:spec.cases.map(c=>({id:c.id,source:paths.indexOf(c.source),test:paths.indexOf(c.test),check:proof.checks[c.id],failed:proof.failed.includes(c.id),...(c.was?{edit:true}:{})}))});
  },
  candidate(name,plan,replacements,receipt){
   const {run,pre,scopeHash}=bound(name);
   valid(run.state==="stopped"&&plan.run===name&&plan.textHash===pre.text_hash&&scopeHash===fileScopeHash(plan.scope));
   const id=receiptId(receipt);
   valid(db.prepare("SELECT digest FROM validation_receipts WHERE run_name=?").get(name)?.digest===id&&
    ["run","repo","head","tree","base","baseTree","ticketId","revision"].every(k=>receipt[k]===plan[k]));
   const files=changedFiles(plan,replacements);
   valid(files.length&&files.every(f=>plan.scope.files.includes(f.path)||plan.scope.newFiles.includes(f.path)));
   put(name,"candidate",{run:name,id,files});
  },
  get(name,id){
   const record=read(name,"intent");
   if(!record)return;
   const {run,pre,scopeHash}=bound(name);
   const {scope,rows,truncated}=record;
   checkScopePaths(scope.files,scope.newFiles);
   valid(record.textHash===pre.text_hash&&fileScopeHash(scope)===scopeHash&&typeof truncated==="boolean");
   const paths=[...scope.files,...scope.newFiles];
   const candidate=id&&read(name,"candidate");
   if(candidate)valid(candidate.id===id&&candidate.files.every(f=>paths.includes(f.path)&&typeof f.blob==="string"&&/^[0-9a-f]{40}$/.test(f.blob)));
   const files=paths.map(path=>({path,added:scope.newFiles.includes(path),test:testPath(path),
    blob:candidate?.files.find(f=>f.path===path)?.blob??null}));
   valid(Array.isArray(rows)&&rows.length>0&&rows.length<=MAX_ROWS&&rows[0].line===0);
   const criteria=rows.map(({line,topics:labels,refs,gate},i)=>{
    valid(Number.isSafeInteger(line)&&line>=0&&(!i||line>rows[i-1].line)&&(gate===undefined||(line>0&&GATES.includes(gate)))&&
     labels.every(k=>typeof k==="string"&&Object.hasOwn(topics,k))&&refs.every(n=>Number.isSafeInteger(n)&&files[n]));
    return {id:line?"L"+line:"T",topics:labels,refs,...(gate?{gate}:{})};
   });
   const contract=read(name,"contract");
   if(contract)valid(contract.green===id&&contract.cases.every(c=>files[c.test]?.test&&files[c.source]&&!files[c.source].test));
   return {...(contract?{contract}:{}),repo:run.repo,textHash:pre.text_hash,criteria,files,truncated,hasCandidate:!!candidate};
  }
 };
}
