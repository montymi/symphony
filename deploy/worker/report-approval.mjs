// Read-only report authority comes from a fresh, service-authenticated Sesh read.
// This is a separate approval path, not a fabricated Hades statement. It cannot authorize writes.
import {approvedTicket} from "./dispatch-once.mjs";
import {SeamError} from "./dispatch-seams.mjs";
import {parseReport,REPORT_EFFECT} from "./report-contract.mjs";
import {policy} from "./policy.mjs";
import {isRepo} from "./repo-policy.mjs";
import {checkScopePaths,fileScopeHash,DISCOVERY_MODE} from "./scope-policy.mjs";
const HASH=/^sha256:[0-9a-f]{64}$/;
const same=(a,b)=>Array.isArray(a)&&a.length===b.length&&[...a].sort().every((v,i)=>v===b[i]);

export function reportApproval(item,ownerSubject,{recover=false}={}){
 if(typeof ownerSubject!=="string"||!ownerSubject.trim()||ownerSubject.length>200)
  throw new SeamError("report_owner_not_configured");
 const binding=approvedTicket(item,{recover});
 const request=parseReport(item.description);
 if(!request)throw new SeamError("report_effect_mismatch");
 if(item.readied_by!==ownerSubject)throw new SeamError("report_owner_mismatch");
 if(!HASH.test(item.approval_scope??""))throw new SeamError("report_approval_invalid");
 if(!isRepo(item.plan_repo)||!policy().profileFor(item.plan_repo))throw new SeamError("report_repo_refused");
 if(!Array.isArray(item.plan_new_files)||item.plan_new_files.length||!same(item.plan_files,request.files))
  throw new SeamError("report_scope_mismatch");
 checkScopePaths(item.plan_files,[]);
 const scope=Object.freeze({repo:Object.freeze({name:item.plan_repo,commit:request.commit}),
  files:Object.freeze([...request.files]),newFiles:Object.freeze([]),readMode:DISCOVERY_MODE,effect:REPORT_EFFECT});
 return Object.freeze({binding,scope,approvalScope:item.approval_scope,fileScopeHash:fileScopeHash(scope),
  // Graph entitlement is not inferred from Sesh or a service's own graph access.
  // This report uses pinned repository source; no unverified graph context reaches its worker.
  evidence:Object.freeze({subject:ownerSubject,status:"not_requested",authorization:"sesh_owner_ready"})});
}
