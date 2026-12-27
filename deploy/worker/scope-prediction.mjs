// Ariadne's predicted scope for a run: the files the requirement brings up, read before the worker starts and
// held against what the run then changed. It is an observation only. The admitted file scope is still decided by
// the signed admission statement; nothing here widens it, narrows it, or can fail a run. Every function returns
// a value instead of throwing, and the worker never receives this result. Interactive reads require a separate grant.
import {policy} from "./policy.mjs";
import {graphRepo} from "./ariadne.mjs";
const SHA=/^[0-9a-f]{40}$/;
const MAX_WORDS=440,MAX_FILES=40,MAX_PATH=512;
const RINGS=["named","near"];

export const predictionGranted=()=>{try{return policy().service.contextGrants.includes("ariadne.scope@1");}catch{return false;}};

// The requirement as the one word a graph read takes: its words in order, joined by "-". Ticket text is data;
// only letters and digits survive, so nothing in it can shape the sentence beyond its words.
export function requirementWords(task){
 if(typeof task!=="string")return "";
 const seen=new Set(),out=[];
 let length=0;
 for(const raw of task.match(/[A-Za-z][A-Za-z0-9]{2,39}/g)??[]){
  const w=raw.toLowerCase();
  if(seen.has(w))continue;
  if(length+w.length+(out.length?1:0)>MAX_WORDS)break;
  seen.add(w);out.push(w);length+=w.length+(out.length>1?1:0);
 }
 return out.join("-");
}

// {status:"available",asOf,files:[{path,ring,confidence}]} or {status:<why not>}. Never throws.
export async function predictScope({task,repo,readContext}){
 try{
  if(!predictionGranted())return {status:"not_granted"};
  const name=requirementWords(task),graph=graphRepo(repo?.name);
  if(typeof readContext!=="function"||!graph||!SHA.test(repo.commit??"")||!name)return {status:"unavailable"};
  const result=await readContext({repo:graph,commit:repo.commit,verb:"scope",name});
  if(result?.repo!==graph||!SHA.test(result.as_of??"")||typeof result.data!=="string"||result.clipped!==false)return {status:"unavailable"};
  const rows=JSON.parse(result.data);
  if(!Array.isArray(rows))return {status:"unavailable"};
  const files=[],seen=new Set();
  for(const row of rows){
   if(files.length>=MAX_FILES)break;
   const path=row?.file;
   if(typeof path!=="string"||!path||path.length>MAX_PATH||seen.has(path)||!RINGS.includes(row.ring))continue;
   const confidence=typeof row.confidence==="number"&&row.confidence>=0&&row.confidence<=1?row.confidence:0;
   seen.add(path);files.push({path,ring:row.ring,confidence});
  }
  return {status:"available",asOf:result.as_of,files};
 }catch{return {status:"unavailable"};}
}

const ringOf=(prediction,path)=>prediction.files.find(f=>f.path===path)?.ring;

// What is recorded before the worker starts: the prediction, and how the admitted scope sits in it. `unadmitted`
// is what the prediction lists and the owner did not admit: where a run is likeliest to ask for more scope.
export function predictedEvent(prediction,admitted){
 if(prediction?.status!=="available")return {status:typeof prediction?.status==="string"?prediction.status:"unavailable"};
 const paths=[...new Set(admitted)];
 return {status:"available",asOf:prediction.asOf,files:prediction.files,
  admitted:{count:paths.length,predicted:paths.filter(p=>ringOf(prediction,p)).length,
   unpredicted:paths.filter(p=>!ringOf(prediction,p)).slice(0,16)},
  unadmitted:prediction.files.filter(f=>f.ring==="named"&&!paths.includes(f.path)).slice(0,10).map(f=>f.path)};
}

// What is recorded once the candidate is known: each changed file, inside the prediction or outside it.
export function comparedEvent(prediction,changed){
 if(prediction?.status!=="available"||!Array.isArray(changed))return null;
 const paths=[...new Set(changed.filter(p=>typeof p==="string"&&p&&p.length<=MAX_PATH))].sort().slice(0,64);
 const marks=paths.map(path=>({path,ring:ringOf(prediction,path)??"outside"}));
 const outside=marks.filter(m=>m.ring==="outside").length;
 return {asOf:prediction.asOf,changed:marks,inside:marks.length-outside,outside,
  share:marks.length?Math.round(1000*outside/marks.length)/1000:null};
}
