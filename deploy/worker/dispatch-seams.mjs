// Typed contracts for the four privileged seams the Sesh dispatch bridge needs.
// Every default refuses with an explicit code. NOTHING here fakes success: a seam
// counts as configured only when a real adapter is injected by the operator's
// trusted controller composition, never from ticket text, caller input or env flags.
//
// @typedef {{ticketId:30,revision:number,textHash:string,task:string}} Binding
//   Re-read from the live ticket by the controller (title+description hash verified).
// @typedef {{name:"montymi/sesh",commit:string}} Repo        Immutable 40-hex base commit.
// @typedef {{files:string[],newFiles:string[],fileScopeHash:string}} Scope
//
// ADMISSION  {configured:true, admit(binding:Binding, repo:Repo, scope:Scope):Promise<Admission>}
//   Real Charon adapter. Must, at call time (no caching across runs), resolve:
//     userAuthorized    = the INITIATING user (the owner who marked the ticket ready) is
//                         currently entitled to Sesh and to repo montymi/sesh;
//     serviceAuthorized = Symphony's own service grant currently covers this exact
//                         run scope (repo, commit, file scope);
//     the run is permitted only for the intersection: user entitlement AND service grant
//     AND requested run scope (repo/commit/files). Neither side may widen the other.
//   and return {ticketId,revision,textHash,repo,commit,fileScopeHash,subject,
//     userAuthorized:true,serviceAuthorized:true,ariadne}. The echoed binding fields must equal
//   the inputs exactly (checkAdmission re-verifies). `ariadne` is mandatory ONLY when Ariadne
//   is available to the initiating user: {status:"available",serviceAuthorized:true,
//   userRepoVisible:true,snapshot,asOf(40-hex),queries:[repos,query,neighbors,connections,
//   decisions],sourceVerified?,context<=12000B}; otherwise {status:"unavailable",
//   reason:"user_not_entitled"|"repo_not_visible"|"repo_not_indexed",sourceVerified:true}.
//   Unknown or errored entitlement MUST throw (refuse), never degrade to "unavailable".
//
// SCOPE  {configured:true, resolve(binding:Binding):Promise<{repo:Repo,files:string[],newFiles:string[]}>}
//   Trusted, operator-owned run scope (pinned main commit, admitted paths <=16). Ticket text
//   must never choose paths or commit. Implemented by scope-resolver.mjs: read from the verified, signed admission statement (not env).
//
// VALIDATION  {configured:true, preflight(repo), validate({repo,replacements,claim,plan})}
//   Real trusted validator (outside the worker). Returns a bounded validation receipt for
//   every configured check on both pinned base and exact planned candidate commit. Missing,
//   failed or mismatched evidence refuses PR creation and Sesh submission.
//
// RUNTIME  {configured:true, build(scope):Promise<{broker,create,launch,preparePR,writePR,verifyPR,limits,spend}>}
//   Composition of vercelWorker (create/launch), githubWriter bound to the admitted scope
//   (read-only preparePR, receipt-bound writePR, final verifyPR), broker limits and spend.
export class SeamError extends Error {
 constructor(code){super(code);this.name="SeamError";this.code=code;}
}
const refuse=code=>async()=>{throw new SeamError(code);};
export const failClosedSeams=Object.freeze({
 admission:Object.freeze({configured:false,admit:refuse("admission_not_configured")}),
 scope:Object.freeze({configured:false,resolve:refuse("scope_not_configured")}),
 validation:Object.freeze({configured:false,preflight:refuse("validation_not_configured"),validate:refuse("validation_not_configured")}),
 runtime:Object.freeze({configured:false,build:refuse("runtime_not_configured")})
});
const method={admission:"admit",scope:"resolve",validation:"validate",runtime:"build"};
export function resolveSeams(provided={}){
 const out={};
 for(const name of Object.keys(failClosedSeams)){
  const seam=provided[name];
  if(seam===undefined){out[name]=failClosedSeams[name];continue;}
  if(seam?.configured!==true||typeof seam[method[name]]!=="function")throw new SeamError("invalid_"+name+"_seam");
  if(name==="validation"&&typeof seam.preflight!=="function")throw new SeamError("invalid_validation_seam");
  out[name]=seam;
 }
 for(const name of Object.keys(provided))if(!(name in failClosedSeams))throw new SeamError("unknown_seam");
 return Object.freeze(out);
}
// First unconfigured seam code, checked BEFORE any lock, nonce or claim exists.
export function firstUnconfigured(seams){
 for(const name of ["admission","scope","validation","runtime"])
  if(seams[name].configured!==true)return name+"_not_configured";
 return null;
}
