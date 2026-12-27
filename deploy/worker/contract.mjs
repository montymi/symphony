// The approved description is the contract. No proposal, comment or graph result can
// opt a run into branch updates. File coordinates only narrow the signed scope.
import {createHash} from "node:crypto";
import {receiptId} from "./validation-receipt.mjs";
import {fileScopeHash} from "./scope-policy.mjs";
import {commitId} from "./git-objects.mjs";
import {policy} from "./policy.mjs";
import {assertionIds} from "./red-assertions.mjs";
export const digest=s=>createHash("sha256").update(s).digest("hex");
// `rule` names which rule refused, from a fixed vocabulary, so a refused run says why. It travels as the outcome's detail.
const requireSpec=(ok,rule)=>{if(!ok)throw Object.assign(Error("contract_refused"),{code:"contract_refused",...(rule?{detail:rule}:{})});};
export const testPath=path=>/(^|\/)(tests?|specs?|__tests__)(\/|$)|(^|\/)test_[^/]+|[._-](test|spec)\.[^/]+$/i.test(path);

// A row's words, kept apart so that its test can be held to them. `Was` states what the code does today: it makes the row an edit.
const SCENARIO=/^Given (\S.*?) When (\S.*?) Then (\S.*?)(?: Was (\S.*))?$/;
// Approved prose a run may change without a row, once the tests are proven. Never code, configuration or a lock file.
const docPath=path=>/\.(?:mdx?|rst|adoc)$/i.test(path)&&!testPath(path);
const words=s=>s.trim().split(/\s+/).join(" ");
const COMMENT=/^\s*(?:#|\/\/|\/\*+|\*(?!\/))\s?(.*?)(?:\*\/)?\s*$/;
// The test for a row carries the row: comments that say its Given, When and Then in the approved words, in that order, with code
// after When and code after Then. This ties each test to its criterion where a reviewer reads it. It cannot show that the code
// under a step does what the step says; the failing and passing runs and the reviewer do that.
export function carriesSteps(text,c,outcome=c.then){
 const sections=[];
 let section;
 for(const line of text.split("\n")){
  if(!line.trim())continue;
  const said=COMMENT.exec(line)?.[1];
  const id=said===undefined?/(?:^|[^a-zA-Z0-9])SPEC_(B[1-9]\d{0,3})(?![a-zA-Z0-9])/.exec(line)?.[1]:undefined;
  if(id){section=id===c.id?[]:undefined;if(section)sections.push(section);}
  section?.push(said??"\0");
 }
 return sections.some(lines=>{
  const s=words(lines.join(" ")),after=(step,from)=>{const i=from<0?-1:s.indexOf(step,from);return i<0?-1:i+step.length;};
  const when=after("When "+c.when,after("Given "+c.given,0)),code=when<0?-1:s.indexOf("\0",when);
  const then=after("Then "+outcome,code);
  return then>=0&&s.indexOf("\0",then)>=0;
 });
}

export function parseContract(description){
 if(!/symphony-spec/i.test(description))return;
 const [header,product,design,technical,...rows]=description.split("\n");
 const m=/^Symphony-Spec\/1 ([a-f0-9]{40})(?: (sesh-[a-f0-9]{64}) ([1-9]\d{0,9}) ([a-f0-9]{40}))?$/.exec(header);
 requireSpec(m&&/^PRD \S/.test(product)&&/^Design \S/.test(design)&&/^Technical \S/.test(technical)&&
  rows.length>0&&rows.length<=24&&!/[\x00-\x09\x0b-\x1f\x7f]/.test(description),"spec_header");
 const ids=new Set();
 const cases=rows.map(row=>{
  const [id,source,test,scenario,...rest]=row.split(" | ");
  const said=SCENARIO.exec(scenario??"")?.slice(1).map(s=>s&&words(s));
  requireSpec(!rest.length&&/^B[1-9]\d{0,3}$/.test(id)&&!ids.has(id)&&source&&test&&said&&said[2]!==said[3],"spec_row");
  ids.add(id);
  const [given,when,then,was]=said;
  return {id,source,test,given,when,then,...(was?{was}:{})};
 });
 return {id:digest(description),base:m[1],cases,...(m[2]?{parent:{run:m[2],number:Number(m[3]),head:m[4]}}:{})};
}

export function bindContract(spec,repo,scope,graph){
 requireSpec(spec.base===repo.commit,"spec_base_stale");
 requireSpec(graph?.status==="available"&&graph.asOf===spec.base,"graph_not_current");
 const a=JSON.parse(graph.context);
 requireSpec(a.snapshot===graph.snapshot&&a.commit===spec.base&&a.repo===repo.name.split("/")[1]&&
  ["query","connections","neighbors","decisions","repos"].every(v=>Array.isArray(a.results?.[v]?.rows))&&
  a.results.repos.rows.some(r=>r.repo===a.repo&&r.as_of===a.commit&&r.stale!==true)&&
  a.results.query.rows.some(r=>r.file===a.focus)&&scope.files.includes(a.focus),"graph_context");
 const paths=new Set([...scope.files,...scope.newFiles]);
 requireSpec(spec.cases.every(c=>paths.has(c.source)&&!testPath(c.source)&&paths.has(c.test)&&testPath(c.test)),"spec_files_unapproved");
 const mapped=new Set(spec.cases.flatMap(c=>[c.source,c.test]));
 return {...spec,docs:[...paths].filter(p=>docPath(p)&&!mapped.has(p)),graph:digest(graph.context)};
}

// Resolve the parent solely from the trusted delivery journal. Require the same
// owner, repository, session, main commit, file and read scope, and a live review.
export async function resolveParent({store,spec,binding,repo,scope,subject,readParent}){
 const {number}=spec.parent;
 const lineage=[];
 let link=spec.parent;
 while(link){
  const p=store.getDeliveryIntent(link.run),owner=store.runOwner(link.run),d=store.getDelivery(link.run);
  requireSpec(p?.run===link.run&&p.head===link.head&&p.repo===repo.name&&/^[a-f0-9]{40}$/.test(p.base??"")&&commitId(p.commit)===link.head&&
   p.session===binding.session&&p.ticketId!==binding.ticketId&&fileScopeHash(p.scope)===fileScopeHash(scope)&&
   owner?.subject===subject&&owner.issuer===policy().connect.issuer&&store.getRun(link.run)?.state==="stopped"&&
   d?.state==="submitted"&&d.pr==="https://github.com/"+p.repo+"/pull/"+number&&store.requireValidationReceipt(link.run,p).pr===d.pr&&
   !lineage.some(old=>old.run===p.run)&&lineage.length<16,"parent_delivery");
  lineage.push(p);
  link=p.target;
 }
 const p=lineage[0];
 const verify=async()=>{
  const approved=[];
  for(const prior of lineage){
   const t=await readParent(prior.ticketId);
   requireSpec(t?.status==="review"&&t.session===prior.session&&t.id===prior.ticketId&&t.ready_revision===prior.revision&&
    t.text_hash===prior.textHash&&"sha256:"+digest(JSON.stringify([t.title,t.description]))===prior.textHash,"parent_ticket");
   approved.push(t.title+"\n\n"+t.description);
  }
  return approved.join("\n\nEarlier requirements:\n");
 };
 const original=await verify();
 const target={...spec.parent,base:p.base,branch:p.branch,baseName:p.baseName,ticket:p.target?.ticket??p.ticketId,revision:p.revision,
  title:p.target?.title??p.title,session:p.session,tree:p.tree,commit:p.commit,priorBody:p.body,contract:spec.id};
 return {target,verify,original};
}

// A test-only round is compared against the delivered proposal, including new
// files. A failed installation, broken baseline or arbitrary nonzero exit is
// never a regression signal. Keep exact test bytes fixed through final delivery.
export function testCycle(spec,initial={}){
 const tests=new Set(spec.cases.map(c=>c.test)),sources=new Set([...spec.cases.map(c=>c.source),...(spec.docs??[])]),code=new Set(spec.cases.map(c=>c.source));
 // An edit is proven in three steps: its test passes on the code as it is today (BEFORE), then, edited to the new outcome, fails
 // there (RED), then passes on the new code (GREEN). New behavior has no BEFORE. A spec with no `Was` row starts at RED.
 const edits=spec.cases.filter(c=>c.was);
 let evidence,locked,before=!edits.length,corrections=0;
 const testFiles=r=>Object.fromEntries([...tests].map(t=>[t,r[t]]));
 const delta=r=>[...new Set([...Object.keys(initial),...Object.keys(r)])].filter(p=>r[p]!==initial[p]);
 // The tests a RED proof was recorded for, unchanged. Anything else has no proof and cannot be delivered.
 const unchanged=r=>!!locked&&[...tests].every(t=>r[t]===locked[t]);
 const check=r=>{
  requireSpec(delta(r).every(p=>tests.has(p)||(locked&&sources.has(p))),locked?"edit_outside_spec":"source_edit_before_red");
  const missing=[];
  for(const c of before?spec.cases:edits){
   const {id,test}=c;
   const tag=new RegExp("(^|[^a-zA-Z0-9])SPEC_"+id+"(?![a-zA-Z0-9])");
   requireSpec(typeof r[test]==="string"&&tag.test(r[test]),"test_tag_missing");
   requireSpec(!tag.test(initial[test]??""),"test_tag_already_there");
   if(!carriesSteps(r[test],c,before?c.then:c.was))missing.push(id);
  }
  // Behavior ids only: the agent has the words in its task.
  if(missing.length)throw Object.assign(Error("contract_refused"),{code:"contract_refused",detail:"test_steps_missing",cases:missing});
 };
 const matches=f=>{
  if(f?.on!=="candidate"||f.outcome!=="failed")return [];
  const ids=f.assertionIds??assertionIds(f.output??"");
  return spec.cases.filter(c=>ids.includes(c.id)).map(c=>c.id);
 };
 return {
  check,matches,unchanged,
  // Before RED only the mapped tests may change. After it the sources may too, and a test may be corrected: the
  // corrected tests then need a fresh RED, on the sources as they were before this run, before they count.
  permits:path=>tests.has(path)||(!!locked&&sources.has(path)),
  redView(r){
   const view={...r};
   for(const s of sources){if(initial[s]===undefined)delete view[s];else view[s]=initial[s];}
   return view;
  },
  mapped:f=>matches(f).length>0,
  get ready(){return !!locked;},
  get phase(){return locked?"green":before?"red":"before";},
  tests:[...tests],
  get proof(){return evidence;},
  proves:(r,proof)=>digest(JSON.stringify(testFiles(r)))===proof?.tests,
  // Only the controller can supply authenticated, receipt-checked evidence.
  // Recompute the test lock from the replayed test-only proposal, never a worker flag.
  restore(r,proof){
   requireSpec(!locked&&proof?.redRun,"red_proof_invalid");
   check(r);
   const files=testFiles(r);
   requireSpec(digest(JSON.stringify(files))===proof.tests&&
    proof.failed.length===spec.cases.length&&spec.cases.every(c=>proof.failed.includes(c.id)&&proof.checks[c.id]),"red_proof_invalid");
   before=true;
   corrections=proof.corrections??0;
   locked=files;
   evidence=proof;
  },
  // The tests of the edited rows, alone, in a suite that passes on today's code. That each one really ran is shown next: the
  // same test, edited to the new outcome, has to fail by its own assertion.
  before(r,receipt,baseSkipped=false){
   check(r);
   if(before||delta(r).some(p=>!tests.has(p))||receipt.cleanup!=="stopped"||!receipt.checks.every(c=>c.outcome==="passed"||(baseSkipped===true&&c.on==="base"&&c.outcome==="not_run")))return false;
   before=true;
   return true;
  },
  // `baseSkipped`: the round proved only the candidate because the controller already holds a recorded proof of this base.
  red(r,receipt,f,baseSkipped=false){
   check(r);
   // A RED proof is for tests alone, and there is nothing to prove again while the proven tests are unchanged.
   if(!before||delta(r).some(p=>!tests.has(p))||unchanged(r)||receipt.cleanup!=="stopped"||!receipt.checks.filter(c=>c.on==="base").every(c=>c.outcome==="passed"||(baseSkipped===true&&c.outcome==="not_run")))return false;
   const failures=Array.isArray(f)?f:[f];
   const failed=[...new Set(failures.flatMap(matches))];
   if(failed.length!==spec.cases.length||failures.some(x=>!matches(x).length||
     !receipt.checks.some(c=>c.on==="candidate"&&c.name===x.name&&c.outcome==="failed")))return false;
   if(locked)corrections+=1;
   locked=testFiles(r);
   const checks=Object.fromEntries(failures.flatMap(f=>matches(f).map(id=>[id,f.name])));
   evidence={roundReceipt:receiptId(receipt),checks,failed,tests:digest(JSON.stringify(locked)),...(corrections?{corrections}:{})};
   return true;
  },
  finish(r){
   requireSpec(before,"before_never_recorded");
   check(r);
   requireSpec(!!locked,"red_never_recorded");
   requireSpec(unchanged(r),"tests_changed_after_red");
   requireSpec(delta(r).some(p=>code.has(p)),"no_source_change");
   return evidence;
  }
 };
}
