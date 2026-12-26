// Real ADMISSION seam adapter. It VERIFIES a Charon-signed statement; it never trusts the
// ticket text, the worker or the poller, and never signs anything. Contract and producer
// requirements: docs/contracts/admission-statement.md (the Charon producer is NOT built).
import {readFileSync,openSync,closeSync,fstatSync,lstatSync,constants,readSync} from "node:fs";
import {join,isAbsolute} from "node:path";
import {isRepo,isTicketId} from "./repo-policy.mjs";
import {fileScopeHash as hashScope,DISCOVERY_MODE,REPORT_EFFECT} from "./scope-policy.mjs";
import {AdmissionError,DEFAULT_SKEW_SECONDS,MAX_ENVELOPE_BYTES,serviceMatches,
  parseStrict,pinKeys,verifyEnvelope} from "./admission-statement.mjs";

const fail = code => { throw new AdmissionError(code); };
const SHA = /^[0-9a-f]{40}$/;
const REASON = {not_entitled:"user_not_entitled",repo_not_visible:"repo_not_visible",repo_not_indexed:"repo_not_indexed"};

// ---- statement source: operator-owned private directory (no network, no public endpoint) ----
// File name is derived only from the live, re-verified binding: admission-<ticket>-<rev>-<64hex>.json
export function createFileStatementSource(dir) {
  if (typeof dir !== "string" || !isAbsolute(dir) || dir.includes("\0")) fail("admission_config_invalid");
  return ({ticketId,revision,textHash}) => {
    if (!isTicketId(ticketId) || !Number.isSafeInteger(revision) || revision < 1 || !/^sha256:[0-9a-f]{64}$/.test(textHash)) fail("admission_statement_missing");
    try {
      const d = lstatSync(dir);
      if (!d.isDirectory() || (d.mode & 0o022) !== 0) fail("admission_source_unsafe");
      const fd = openSync(join(dir,`admission-${ticketId}-${revision}-${textHash.slice(7)}.json`),constants.O_RDONLY|constants.O_NOFOLLOW);
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1 || (st.mode & 0o022) !== 0) fail("admission_source_unsafe");
        if (st.size > MAX_ENVELOPE_BYTES) fail("admission_statement_too_large");
        const buf = Buffer.alloc(st.size);
        let off = 0;
        while (off < st.size) { const n = readSync(fd,buf,off,st.size-off,off); if (n <= 0) break; off += n; }
        if (off !== st.size) fail("admission_statement_missing");
        return buf;
      } finally { closeSync(fd); }
    } catch (e) {
      if (e instanceof AdmissionError) throw e;
      return fail("admission_statement_missing");
    }
  };
}

// The statement source the adapter uses when the intake is the delivery path (instead of a directory).
export function createStoreStatementSource(store) {
  if (typeof store?.getAdmissionEnvelope !== "function") throw new AdmissionError("admission_config_invalid");
  return ({ticketId,revision,textHash}) => {
    let raw;
    try { raw = store.getAdmissionEnvelope({ticketId,revision,textHash}); } catch { raw = undefined; }
    if (!raw) throw new AdmissionError("admission_statement_missing");
    return raw;
  };
}

// ---- adapter ----
export function createAdmissionAdapter({keys,ownerSubject,fetchStatement,store,now=()=>Math.floor(Date.now()/1000),skewSeconds=DEFAULT_SKEW_SECONDS}) {
  if (!(keys instanceof Map) || !keys.size || typeof ownerSubject !== "string" || !ownerSubject || ownerSubject.length > 200 ||
      typeof fetchStatement !== "function" || typeof store?.consumeAdmissionStatement !== "function" ||
      !Number.isSafeInteger(skewSeconds) || skewSeconds < 0 || skewSeconds > 120) throw new AdmissionError("admission_config_invalid");
  // The signed statement for exactly this live binding, verified (pinned key, strict schema, owner
  // subject, ticket binding, time window, policy-clean scope) WITHOUT consuming it. The scope seam
  // takes the per-ticket repo, commit and file scope from here. Consumption stays in admit().
  async function readStatement(binding) {
    if (!binding || !isTicketId(binding.ticketId) || !Number.isSafeInteger(binding.revision) || binding.revision < 1 || !/^sha256:[0-9a-f]{64}$/.test(binding.textHash))
      fail("admission_binding_mismatch");
    let raw;
    try { raw = await fetchStatement({ticketId:binding.ticketId,revision:binding.revision,textHash:binding.textHash}); }
    catch (e) { throw e instanceof AdmissionError ? e : new AdmissionError("admission_statement_missing"); }
    const s = verifyEnvelope(raw,keys);
    if (s.ticket.id !== binding.ticketId || s.ticket.ready_revision !== binding.revision || s.ticket.text_hash !== binding.textHash ||
        s.initiating_subject !== ownerSubject) fail("admission_binding_mismatch");
    const t = now();
    if (!Number.isSafeInteger(t)) fail("admission_clock_invalid");
    if (t + skewSeconds < s.issued_at) fail("admission_not_yet_valid");
    if (t >= s.expires_at) fail("admission_expired");
    return s;
  }
  async function admit(binding,repo,scope) {
    if (!binding || !repo || !scope || !isTicketId(binding.ticketId) || !isRepo(repo.name) || !SHA.test(repo.commit) ||
        !Array.isArray(scope.files) || !Array.isArray(scope.newFiles) || scope.files.length < 1 || scope.files.length + scope.newFiles.length > 16)
      fail("admission_scope_invalid");
    // Recompute the file-scope hash exactly as dispatchOnce does; never trust the passed-in value alone.
    if(scope.readMode!==undefined&&scope.readMode!==DISCOVERY_MODE)fail("admission_scope_invalid");
    if(scope.effect!==undefined&&(scope.effect!==REPORT_EFFECT||scope.readMode!==DISCOVERY_MODE||scope.newFiles.length))fail("admission_scope_invalid");
    const fileScopeHash = hashScope(scope);
    if (scope.fileScopeHash !== fileScopeHash) fail("admission_binding_mismatch");
    const s = await readStatement(binding);
    // Exact bound-field match against the controller's own scope (the ticket binding was checked on read).
    if (s.repo !== repo.name || s.base_commit !== repo.commit || s.file_scope_hash !== fileScopeHash || s.scope.readMode !== scope.readMode || s.scope.effect !== scope.effect) fail("admission_binding_mismatch");
    if (!serviceMatches(s) || s.service_authorized !== true) fail("admission_service_denied");
    if (s.user_authorized !== true) fail("admission_user_denied");
    const a = s.ariadne;
    let ariadne;
    if (a.decision === "entitled") {
      ariadne = {status:"available",serviceAuthorized:true,userRepoVisible:true,snapshot:a.snapshot,asOf:a.as_of,
        queries:[...a.queries],...(a.worker_queries?{workerQueries:[...a.worker_queries]}:{}),sourceVerified:a.source_verified,context:a.context};
    } else if (REASON[a.decision]) {
      // Only an explicit negative with scoped source verification may fall back to source inspection.
      if (a.source_verified !== true) fail("admission_ariadne_source_unverified");
      ariadne = {status:"unavailable",reason:REASON[a.decision],sourceVerified:true};
    } else fail("admission_ariadne_unknown");
    // Single use, persisted. Last step: only a fully verified statement is ever consumed.
    let first;
    try { first = store.consumeAdmissionStatement({statementId:s.statement_id,ticketId:binding.ticketId,revision:binding.revision,expiresAt:s.expires_at},now()); }
    catch { return fail("admission_replay_store_failed"); }
    if (first !== true) fail("admission_replayed");
    return {ticketId:binding.ticketId,revision:binding.revision,textHash:binding.textHash,repo:repo.name,commit:repo.commit,
      fileScopeHash,...(s.scope.readMode===undefined?{}:{readMode:s.scope.readMode}),...(s.scope.effect===undefined?{}:{effect:s.scope.effect}),expiresAt:s.expires_at*1000,subject:s.initiating_subject,userAuthorized:true,serviceAuthorized:true,ariadne};
  }
  return Object.freeze({configured:true,admit,readStatement});
}

// ---- operator configuration. Absent keys => undefined => seam stays admission_not_configured ----
//   SYMPHONY_ADMISSION_KEYS_FILE   absolute path to {"keys":[{"kid","public_key"}]} (preferred), or
//   SYMPHONY_ADMISSION_KEYS        the same JSON inline
//   SYMPHONY_ADMISSION_OWNER_SUBJECT  pinned initiating owner subject id
//   SYMPHONY_ADMISSION_STATEMENT_DIR  absolute private dir the Charon side drops statements into, OR
//   SYMPHONY_ADMISSION_INTAKE_SECRET  statements arrive over the private intake (admission-intake.mjs); not both
export function admissionConfigFromEnv(env) {
  const file = env.SYMPHONY_ADMISSION_KEYS_FILE, inline = env.SYMPHONY_ADMISSION_KEYS;
  if (!file && !inline) fail("admission_config_invalid");
  if (file && inline) fail("admission_config_invalid");
  if (file && (!isAbsolute(file) || lstatSync(file).size > 8192)) fail("admission_config_invalid");
  const text = file ? readFileSync(file) : Buffer.from(inline,"utf8");
  if (text.length > 8192) fail("admission_config_invalid");
  const doc = parseStrict(text);
  if (!doc || Object.keys(doc).join() !== "keys") fail("admission_keys_invalid");
  return {keys:pinKeys(doc.keys),ownerSubject:env.SYMPHONY_ADMISSION_OWNER_SUBJECT};
}

// Statement source is exactly one of: SYMPHONY_ADMISSION_STATEMENT_DIR (operator-owned directory) or the
// private intake (SYMPHONY_ADMISSION_INTAKE_SECRET, statements arrive over HTTP into the run store).
export function admissionSeamFromEnv({env=process.env,store,log=()=>{},now}) {
  if (!env.SYMPHONY_ADMISSION_KEYS_FILE && !env.SYMPHONY_ADMISSION_KEYS) return undefined;
  try {
    const {keys,ownerSubject} = admissionConfigFromEnv(env);
    const intake = env.SYMPHONY_ADMISSION_INTAKE_SECRET;
    if (intake !== undefined && intake !== "" && env.SYMPHONY_ADMISSION_STATEMENT_DIR) fail("admission_config_invalid");
    const fetchStatement = intake !== undefined && intake !== "" ? createStoreStatementSource(store) : createFileStatementSource(env.SYMPHONY_ADMISSION_STATEMENT_DIR);
    return createAdmissionAdapter({keys,ownerSubject,store,fetchStatement,...(now?{now}:{})});
  } catch (e) {
    log("SESH_ADMISSION refused "+(e instanceof AdmissionError?e.code:"admission_config_invalid"));
    return undefined;
  }
}
