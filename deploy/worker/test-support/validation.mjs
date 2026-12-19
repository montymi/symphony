import {commitId} from "../git-objects.mjs";
import {fileScopeHash} from "../scope-policy.mjs";
import {policy} from "../policy.mjs";
import {checkConfigHash} from "../validation-receipt.mjs";
export function fakePlan({repo,claim,run,files=["a.py"],newFiles=[],readMode,title="Approved edit",session="Sesh"}){
 const person={name:"symphony",email:"symphony@users.noreply.github.com",date:"2026-12-19T12:00:00Z"};
 const commit={tree:"e".repeat(40),parents:[repo.commit],message:"Approved edit\n",author:person,committer:person};
 return {version:1,run,repo:repo.name,ticketId:claim.id,revision:claim.ready_revision,claimId:claim.claim_id,textHash:claim.text_hash,
  expiresAt:Date.parse(claim.expires_at),branch:"montymi/sesh/"+claim.id+"/approved-edit",baseName:"main",base:repo.commit,baseTree:"d".repeat(40),
  tree:commit.tree,head:commitId(commit),commit,title,session,scope:{files,newFiles,...(readMode===undefined?{}:{readMode})},body:"fixture",payload:{blobs:[],trees:[]}};
}
export function passingReceipt(plan){
 const now=Date.now();return {version:1,run:plan.run,repo:plan.repo,ticketId:plan.ticketId,revision:plan.revision,base:plan.base,baseTree:plan.baseTree,tree:plan.tree,head:plan.head,
  configHash:checkConfigHash(plan.repo),startedAt:now,finishedAt:now,cleanup:"stopped",
  checks:["base","candidate"].flatMap(on=>policy().profileFor(plan.repo).checks.map(c=>({name:c.name,on,outcome:"passed",durationMs:1,commit:on==="base"?plan.base:plan.head,tree:on==="base"?plan.baseTree:plan.tree})))};
}
export const prepareFake=(store,args)=>{
 if(!store.getPreclaim(args.claim.id,args.claim.ready_revision))store.prepareClaim({ticketId:args.claim.id,revision:args.claim.ready_revision,textHash:args.claim.text_hash,
  repo:args.repo.name,commit:args.repo.commit,admissionDigest:"d".repeat(64),evidence:JSON.stringify({fileScopeHash:fileScopeHash({files:args.files,newFiles:args.newFiles,readMode:args.readMode})})});
 return fakePlan(args);
};
export async function fakeWrite(args,pr){
 await args.journal.save({...args.prepared,validation:args.validation});return pr;
}
export async function validatedWrite(write,args){
 const prepared=args.prepared??await write.prepare(args),validation=args.validation??passingReceipt(prepared);
 return write({...args,prepared,validation});
}
