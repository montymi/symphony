// Run scope for Sesh dispatch. The PER-TICKET values (repo commit, file lists) are NOT configuration: they come
// from the Charon-signed admission statement for exactly this ticket revision, verified by the admission
// adapter (pinned key, strict schema incl. policy-clean scope, owner subject, ticket binding, time window)
// and read WITHOUT consuming it (single-use consumption stays in admission). Nothing here reads the
// environment, ticket text, worker output or poller input. Invariants (repo, <=16 paths, path rules, deny
// list) live in scope-policy.mjs, in code. A leftover SYMPHONY_SCOPE_* variable refuses startup.
import {SeamError} from "./dispatch-seams.mjs";
import {isRepo,isTicketId} from "./repo-policy.mjs";

// Any SYMPHONY_SCOPE_* variable is a stale per-ticket pin: its mere presence is refused by startSeshDispatch.
export const hasScopeEnv=env=>!!env&&typeof env==="object"&&Object.keys(env).some(k=>k.startsWith("SYMPHONY_SCOPE_")&&env[k]!==undefined);

const deepFreeze=a=>Object.freeze([...a]);
export function createScopeSeam({reader}={}){
 if(typeof reader?.readStatement!=="function")throw new SeamError("invalid_scope_config");
 return Object.freeze({configured:true,
  async resolve(binding){
   // Only the approved binding (ticket id, revision, text hash) is consulted to find the statement.
   if(!binding||typeof binding!=="object"||!isTicketId(binding.ticketId))throw new SeamError("scope_binding_invalid");
   const s=await reader.readStatement(binding);
   if(!s||typeof s!=="object"||typeof s.scope!=="object"||!s.scope)throw new SeamError("scope_binding_invalid");
   if(!isRepo(s.repo))throw new SeamError("admission_scope_invalid");
   return Object.freeze({repo:Object.freeze({name:s.repo,commit:s.base_commit}),
    files:deepFreeze(s.scope.files),newFiles:deepFreeze(s.scope.newFiles),...(s.scope.readMode===undefined?{}:{readMode:s.scope.readMode}),...(s.scope.effect===undefined?{}:{effect:s.scope.effect}),fileScopeHash:s.file_scope_hash});
  }});
}
