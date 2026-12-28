import {REPORT_TEXT} from "./report-contract.mjs";
// Trusted single-host controller store. SQLite provides cross-process locking.
// Requires Node >=22.13 with node:sqlite. Place DB on a dedicated persistent
// local filesystem, never inside a worker or on a shared network filesystem.
import {baseProven} from "./base-proof.mjs";
import { DatabaseSync } from "node:sqlite";
import {createCandidateCheckpoints, checkpointKey} from "./candidate-checkpoints.mjs";
import {createQualityMatrix} from "./quality-matrix.mjs";
import {createProposalJournal} from "./proposal-journal.mjs";
import {createRepairChecks,MAX_ROUND_NUMBER} from "./repair-checks.mjs";
import { mkdirSync, chmodSync, lstatSync, openSync, closeSync, constants } from "node:fs";
import { planRun } from "./lifecycle.mjs";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {allowedContext} from "./ariadne.mjs";
import { authorizeOperation } from "./broker-policy.mjs";
import {DISCOVERY_MODE,fileScopeHash} from "./scope-policy.mjs";
import {commitId} from "./git-objects.mjs";
import {validateReceipt,receiptId} from "./validation-receipt.mjs";
import { normalizeChat, chatBytes } from "./chat-contract.mjs";
import { dirname, isAbsolute } from "node:path";
import { isPrUrl, isRepo } from "./repo-policy.mjs";

const transitions = {
  reserved: ["starting"],
  starting: ["running", "stopping"],
  running: ["stopping"],
  stopping: ["stopped"],
  stopped: []
};
const identity = value => value && typeof value === "object" && !Array.isArray(value) &&
  typeof value.issuer === "string" && /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/.test(value.issuer) &&
  typeof value.subject === "string" && value.subject.length > 0 && value.subject.length <= 200 &&
  !/[\x00-\x1f\x7f]/.test(value.subject) && value.subject.isWellFormed();
const viewerIdentity = value => identity(value) && typeof value.admin === "boolean";
// What a run's trace may hold: events and bytes per run, and how long events are kept.
// A call settled to a reported cost below this share of its reservation is charged this share: a guard against OUR
// parsing mistakes (a unit mix-up would otherwise refund nearly everything). It is not a defence against a provider
// that misreports, which the ledger can only mirror. The reservation prices the worst case (every output token the
// grant allows), so a call that costs a few hundred times less than that is normal, most of all with a cached prompt:
// the floor is a tenth of one percent, which still catches a thousandfold mistake and no longer decides the charge.
export const SETTLE_FLOOR_PERCENT = 0.1;
export const TRACE_MAX_EVENTS = 3000, TRACE_MAX_BYTES = 6 * 1024 * 1024, TRACE_KEEP_MS = 14 * 24 * 3600 * 1000;
// A call's complete reasoning can be hundreds of KB, so it is not kept in the event (that would use up the trace cap in a
// few calls). It goes in its own table with its own per-run cap, and the event keeps a preview and a flag.
export const BLOB_MAX_BYTES = 64 * 1024 * 1024;
export const MODEL_CALL_MAX_BYTES=16*1024*1024;
const RELEASE_HOLD_MS=30*60*1000;
function immediate(db,fn) {
  db.exec("BEGIN IMMEDIATE");
  try { const r=fn(); db.exec("COMMIT"); return r; }
  catch(e) { db.exec("ROLLBACK"); throw e; }
}

// A single read snapshot across the whole store. A stopped sandbox may still hold
// the delivery slot. The viewer's paginated list cannot determine release safety.
function releaseStatus(db,deploymentId,now) {
  const {open,locked,draining}=db.prepare(`SELECT
    EXISTS(SELECT 1 FROM runs WHERE state!='stopped') AS open,
    EXISTS(SELECT 1 FROM dispatch_lock) AS locked,
    EXISTS(SELECT 1 FROM release_hold WHERE deployment_id=? AND expires_at>?) AS draining`)
    .get(deploymentId??null,now);
  return {open_run:open===1,dispatch_locked:locked===1,draining:draining===1,idle:open===0&&locked===0&&draining===0};
}

// Operator-only CLI. Use an existing initialized store. The same write boundary
// protects the idle check and the two controller paths that can start new work.
export function holdRelease(db,{deploymentId,commit},now=Date.now()) {
  const expires_at=now+RELEASE_HOLD_MS;
  if(typeof deploymentId!=="string"||!/^[a-zA-Z0-9_-]{1,128}$/.test(deploymentId)||deploymentId!==process.env.RAILWAY_DEPLOYMENT_ID||
     typeof commit!=="string"||!/^[a-f0-9]{40}$/.test(commit)||!Number.isSafeInteger(now)||now<0||
     !Number.isSafeInteger(expires_at))throw Error("invalid release hold");
  return immediate(db,()=>{
    const status=releaseStatus(db,deploymentId,now);
    if(status.open_run)return {held:false,reason:"open_run"};
    if(status.dispatch_locked)return {held:false,reason:"dispatch_locked"};
    if(status.draining)return {held:false,reason:"draining"};
    if(!status.idle)throw Error("release status unavailable");
    db.prepare("DELETE FROM release_hold WHERE expires_at<=?").run(now);
    db.prepare("INSERT INTO release_hold(deployment_id,commit_sha,expires_at) VALUES(?,?,?)").run(deploymentId,commit,expires_at);
    return {held:true,expires_at};
  });
}

export function openRunStore(path, {blobMaxBytes = BLOB_MAX_BYTES, candidateCheckpointKey, resumeProposals=true} = {}) {
  const key=checkpointKey(candidateCheckpointKey);
  if (typeof path !== "string" || !isAbsolute(path)) throw Error("absolute store path required");
  mkdirSync(dirname(path), {recursive:true, mode:0o700});
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || (parent.mode & 0o077) !== 0) throw Error("private store directory required");
  const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  closeSync(fd);
  const file = lstatSync(path);
  if (!file.isFile() || file.nlink !== 1 || (file.mode & 0o077) !== 0) throw Error("private regular store file required");
  const db = new DatabaseSync(path);
  const deploymentId=process.env.RAILWAY_DEPLOYMENT_ID;
  const draining=now=>db.prepare("SELECT 1 FROM release_hold WHERE deployment_id=? AND expires_at>?")
    .get(deploymentId??null,now)!==undefined;
  chmodSync(path,0o600);
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS runs (
      name TEXT PRIMARY KEY, ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL,
      claim_id INTEGER NOT NULL UNIQUE, repo TEXT NOT NULL, commit_sha TEXT NOT NULL,
      expires_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('reserved','starting','running','stopping','stopped')),
      updated_at INTEGER NOT NULL, UNIQUE(ticket_id,revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS broker_grants (
      run_name TEXT PRIMARY KEY REFERENCES runs(name), digest TEXT NOT NULL,
      models TEXT NOT NULL, max_output INTEGER NOT NULL,
      remaining_units INTEGER NOT NULL, remaining_reads INTEGER NOT NULL,
      remaining_calls INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS broker_context (
      run_name TEXT NOT NULL REFERENCES runs(name), verb TEXT NOT NULL,
      PRIMARY KEY(run_name,verb)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS broker_requests (
      run_name TEXT NOT NULL REFERENCES runs(name), request_id TEXT NOT NULL,
      kind TEXT NOT NULL, reserved_units INTEGER NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(run_name,request_id)
    ) STRICT;`);
  db.exec("PRAGMA foreign_keys=ON");
  // Attribution is immutable and created atomically with a new run. Historical runs deliberately have no
  // row: neither today's configured owner nor old, unsigned metadata silently assigns their ownership.
  db.exec(`CREATE TABLE IF NOT EXISTS run_owners (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), issuer TEXT NOT NULL, subject TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS run_owners_identity ON run_owners(issuer,subject,run_name);`);
  db.exec(`CREATE TABLE IF NOT EXISTS preclaims (
    ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL, text_hash TEXT NOT NULL,
    repo TEXT NOT NULL, commit_sha TEXT NOT NULL, nonce TEXT NOT NULL UNIQUE,
    admission_digest TEXT NOT NULL, evidence TEXT NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(ticket_id,revision)
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS broker_file_scope (
    run_name TEXT NOT NULL REFERENCES runs(name), path TEXT NOT NULL,
    PRIMARY KEY(run_name,path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS broker_discovery_scope (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), mode TEXT NOT NULL CHECK(mode='repository')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS spend_limits (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), remaining_microdollars INTEGER NOT NULL CHECK(remaining_microdollars>=0)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS spend_reservations (
    run_name TEXT NOT NULL, request_id TEXT NOT NULL, microdollars INTEGER NOT NULL CHECK(microdollars>0),
    PRIMARY KEY(run_name,request_id),
    FOREIGN KEY(run_name,request_id) REFERENCES broker_requests(run_name,request_id)
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS deliveries (
    run_name TEXT PRIMARY KEY REFERENCES runs(name),
    state TEXT NOT NULL CHECK(state IN ('writing','pr_recorded','submitted')),
    pr TEXT UNIQUE, updated_at INTEGER NOT NULL,
    CHECK((state='writing' AND pr IS NULL) OR (state!='writing' AND pr IS NOT NULL))
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_intents (
    run_name TEXT PRIMARY KEY REFERENCES deliveries(run_name), metadata TEXT NOT NULL,
    payload TEXT, pr_attempted INTEGER NOT NULL DEFAULT 0 CHECK(pr_attempted IN (0,1)),
    updated_at INTEGER NOT NULL
  ) STRICT;`);
  // Keep the original UNIQUE PR reservation for every ordinary delivery.
  // Children reserve a unique per-commit fragment. Only the checked lineage
  // may resolve that key back to the parent's canonical URL.
  db.exec(`CREATE TABLE IF NOT EXISTS delivery_refinements (
    run_name TEXT PRIMARY KEY REFERENCES deliveries(run_name),
    parent TEXT NOT NULL UNIQUE REFERENCES deliveries(run_name), url TEXT NOT NULL
  ) STRICT;
  CREATE VIEW IF NOT EXISTS delivery_links AS
    SELECT d.run_name,d.state,CASE WHEN d.pr IS NULL THEN NULL ELSE coalesce(r.url,d.pr) END AS pr,d.updated_at
    FROM deliveries d LEFT JOIN delivery_refinements r ON r.run_name=d.run_name;`);
  db.exec(`CREATE TABLE IF NOT EXISTS validation_receipts (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), digest TEXT NOT NULL, receipt TEXT NOT NULL,
    pr TEXT, updated_at INTEGER NOT NULL
  ) STRICT;`);
  // Content-free receipts of the checks the agent asked for while the run was live (the in-run repair loop). Evidence of
  // what ran on which exact candidate; never the receipt delivery requires, which stays in validation_receipts.
  db.exec(`CREATE TABLE IF NOT EXISTS validation_rounds (
    run_name TEXT NOT NULL REFERENCES runs(name), round INTEGER NOT NULL, digest TEXT NOT NULL, receipt TEXT NOT NULL,
    finished_at INTEGER NOT NULL, PRIMARY KEY(run_name,round)
  ) STRICT;`);
  // Report runs (docs/contracts/report-runs.md). What a grant may do beyond reading is nothing; which files it was given; and the
  // report itself, written before it is first sent so that a lost answer or a restart can only ever repeat the same text.
  db.exec(`CREATE TABLE IF NOT EXISTS broker_effects (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), effect TEXT NOT NULL CHECK(effect='report')
  ) STRICT;
  CREATE TABLE IF NOT EXISTS broker_served (
    run_name TEXT NOT NULL REFERENCES runs(name), path TEXT NOT NULL, PRIMARY KEY(run_name,path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS report_verification (
    run_name TEXT PRIMARY KEY REFERENCES runs(name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS broker_verification_served (
    run_name TEXT NOT NULL REFERENCES report_verification(run_name), path TEXT NOT NULL, PRIMARY KEY(run_name,path)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS run_reports (
    run_name TEXT PRIMARY KEY REFERENCES runs(name), text TEXT NOT NULL CHECK(length(text)<=3600),
    state TEXT NOT NULL CHECK(state IN ('pending','accepted','refused')), updated_at INTEGER NOT NULL
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS dispatch_lock (
    slot INTEGER PRIMARY KEY CHECK(slot=1), ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL,
    owner TEXT NOT NULL CHECK(length(owner)=32), acquired_at INTEGER NOT NULL
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS release_hold (
    deployment_id TEXT PRIMARY KEY, commit_sha TEXT NOT NULL CHECK(length(commit_sha)=40), expires_at INTEGER NOT NULL
  ) STRICT;`);
  db.exec(`CREATE TABLE IF NOT EXISTS admission_statements (
    statement_id TEXT PRIMARY KEY CHECK(length(statement_id)=32), ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL,
    expires_at INTEGER NOT NULL, consumed_at INTEGER NOT NULL
  ) STRICT;`);
  // Charon-signed envelopes delivered over the private intake (admission-intake.mjs). One per ticket
  // revision, immutable once stored; the adapter's statement source reads it and the single-use
  // consumption above is unchanged.
  db.exec(`CREATE TABLE IF NOT EXISTS admission_inbox (
    ticket_id INTEGER NOT NULL, revision INTEGER NOT NULL, text_hash TEXT NOT NULL CHECK(length(text_hash)=71),
    statement_id TEXT NOT NULL UNIQUE CHECK(length(statement_id)=32), envelope BLOB NOT NULL,
    expires_at INTEGER NOT NULL, received_at INTEGER NOT NULL, PRIMARY KEY(ticket_id,revision)
  ) STRICT;`);
  // The usage ledger: one row per model call, written in the same transaction that settles its spend. It is the
  // source of truth for tokens and money; the trace holds content previews only and is joined to this by request id.
  // Conservation, for every run: granted = remaining + sum(charged of settled calls) + sum(reserved of calls not
  // settled). A settled call is charged its actual cost, never more than it reserved unless it overran (then the run
  // is revoked); an unsettled call (a crash, a missing report, settling switched off) keeps its whole reservation.
  db.exec(`CREATE TABLE IF NOT EXISTS model_usage (
    run_name TEXT NOT NULL, request_id TEXT NOT NULL, call_no INTEGER NOT NULL, at INTEGER NOT NULL,
    model TEXT NOT NULL, max_tokens INTEGER NOT NULL, conversation_bytes INTEGER NOT NULL,
    reserved_microdollars INTEGER NOT NULL CHECK(reserved_microdollars>0),
    charged_microdollars INTEGER NOT NULL CHECK(charged_microdollars>0),
    refunded_microdollars INTEGER NOT NULL CHECK(refunded_microdollars>=0),
    settlement TEXT NOT NULL CHECK(settlement IN ('settled','kept','overrun')),
    reason TEXT NOT NULL CHECK(length(reason)<=24),
    prompt_tokens INTEGER, completion_tokens INTEGER, total_tokens INTEGER, cached_tokens INTEGER, reasoning_tokens INTEGER,
    finish_reason TEXT, latency_ms INTEGER, tool_calls TEXT NOT NULL, composition TEXT NOT NULL,
    PRIMARY KEY(run_name,request_id),
    FOREIGN KEY(run_name,request_id) REFERENCES spend_reservations(run_name,request_id)
  ) STRICT;`);
  // A bounded trace of what the agent did in each run, for the run viewer (ui-server.mjs). It holds previews of
  // the conversation and so is as sensitive as the run itself: capped per run, and pruned by age at open.
  db.exec(`CREATE TABLE IF NOT EXISTS run_events (
    run_name TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL CHECK(length(kind)<=32),
    data TEXT NOT NULL, PRIMARY KEY(run_name,seq)
  ) STRICT;`);
  db.prepare("DELETE FROM run_events WHERE at < ?").run(Date.now()-TRACE_KEEP_MS);
  db.exec(`CREATE TABLE IF NOT EXISTS run_blobs (
    run_name TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('reasoning')), at INTEGER NOT NULL,
    text TEXT NOT NULL, PRIMARY KEY(run_name,seq,kind)
  ) STRICT;`);
  db.prepare("DELETE FROM run_blobs WHERE at < ?").run(Date.now()-TRACE_KEEP_MS);
  db.prepare("DELETE FROM validation_rounds WHERE finished_at < ?").run(Date.now()-TRACE_KEEP_MS);
  // Requests contain the same sensitive source/conversation as a run. Drop their bodies once settled;
  // keep identity tombstones so a retry can never become a second billable dispatch.
  db.exec(`CREATE TABLE IF NOT EXISTS model_calls (
    run_name TEXT NOT NULL REFERENCES runs(name), request_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('queued','dispatched','succeeded','failed','unknown','expired')),
    request TEXT, result TEXT, error TEXT NOT NULL DEFAULT '', deadline INTEGER NOT NULL,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(run_name,request_id)
  ) STRICT;`);
  db.prepare("UPDATE model_calls SET request=NULL,result=NULL,state='expired',error='call_expired' WHERE deadline<=?").run(Date.now());
  const get = name => db.prepare("SELECT * FROM runs WHERE name=?").get(name);
  const intent = name => {
    const r=db.prepare("SELECT * FROM delivery_intents WHERE run_name=?").get(name);
    return r?{...JSON.parse(r.metadata),payload:r.payload===null?null:JSON.parse(r.payload),prAttempted:r.pr_attempted===1}:undefined;
  };
  const validation = name => {
    const r=db.prepare("SELECT * FROM validation_receipts WHERE run_name=?").get(name);
    return r?{id:r.digest,receipt:JSON.parse(r.receipt),pr:r.pr,url:r.pr?r.pr+"#validation-receipt":null}:undefined;
  };
  const requireValidation=(name,plan)=>{
    const v=validation(name);
    if(!v)throw Object.assign(Error("validation_receipt_missing"),{code:"validation_receipt_missing"});
    validateReceipt(v.receipt,plan,{storedConfig:true});
    if(v.id!==receiptId(v.receipt)||JSON.stringify(plan.validation)!==JSON.stringify(v.receipt))throw Error("validation receipt conflict");
    return v;
  };
  const transaction = fn => immediate(db,fn);
  const checkpoints=createCandidateCheckpoints(db,key),proposals=createProposalJournal(db,key),repair=createRepairChecks();
  transaction(()=>{checkpoints.prune(Date.now());proposals.prune(Date.now());});
  const effectOf=name=>typeof name==="string"?db.prepare("SELECT effect FROM broker_effects WHERE run_name=?").get(name)?.effect:undefined;
  const reportOf=name=>db.prepare("SELECT * FROM run_reports WHERE run_name=?").get(name);
  // Neither the grant nor the signed evidence of a report run lets it near a change, whoever asks.
  const mayChange=name=>{
    const run=get(name),pre=run&&db.prepare("SELECT evidence FROM preclaims WHERE ticket_id=? AND revision=?").get(run.ticket_id,run.revision);
    if(effectOf(name)!==undefined||(pre&&JSON.parse(pre.evidence).effect!==undefined))throw Error("report runs change nothing");
  };
  const settleReport=(name,state,now)=>transaction(()=>{
    if(!Number.isSafeInteger(now)||db.prepare("UPDATE run_reports SET state=?,updated_at=? WHERE run_name=? AND state='pending'").run(state,now,name).changes!==1)
      throw Error("report state conflict");
  });
  const authorize=(token,request,now)=>{
    if(typeof token!=="string"||!/^[0-9a-f]{64}$/.test(token)||!request||
       typeof request.runId!=="string"||typeof request.requestId!=="string"||
       !/^[0-9a-f]{32}$/.test(request.requestId)||!Number.isSafeInteger(now)) throw Error("broker denied");
    const digest=createHash("sha256").update(token).digest();
    const run=get(request.runId);
    const grant=db.prepare("SELECT * FROM broker_grants WHERE run_name=?").get(request.runId);
    const readMode=db.prepare("SELECT mode FROM broker_discovery_scope WHERE run_name=?").get(request.runId)?.mode;
    if(!run||!grant||grant.revoked||now<run.updated_at||
       !timingSafeEqual(digest,Buffer.from(grant.digest,"hex"))||
       !authorizeOperation({runId:run.name,state:run.state,expiresAt:run.expires_at-30000,
         repo:run.repo,commit:run.commit_sha,readMode,models:JSON.parse(grant.models),maxOutputTokens:grant.max_output},request,now))
      throw Error("broker denied");
    if(effectOf(run.name)!==undefined&&!["repo.read","repo.list","context.read","model.infer"].includes(request.kind))throw Error("broker denied");
    let units=0,reads=0,calls=0,chat;
    if(request.kind==="context.read"){
      if(!db.prepare("SELECT 1 FROM broker_context WHERE run_name=? AND verb=?").get(run.name,request.verb)||
         db.prepare("SELECT COUNT(*) AS n FROM broker_requests WHERE run_name=? AND kind='context.read'").get(run.name).n>=60)
        throw Error("context refused");
      reads=1;
    }else if(request.kind==="repo.read"||request.kind==="repo.list") {
      const count=db.prepare("SELECT COUNT(*) AS n FROM broker_file_scope WHERE run_name=?").get(run.name).n;
      if(readMode!==DISCOVERY_MODE&&count&&!db.prepare("SELECT 1 FROM broker_file_scope WHERE run_name=? AND path=?").get(run.name,request.path))throw Error("file scope denied");
      reads=1;
    }
    else {
      // Input bytes plus output ceiling are conservative work units, not billing tokens.
      if(request.chat!==undefined){
        if(request.input!==undefined)throw Error("ambiguous inference");
        chat=normalizeChat(request.chat);
        units=chatBytes(chat)+request.maxOutputTokens;
      }else{
        if(typeof request.input!=="string"||Buffer.byteLength(request.input)>65536) throw Error("broker denied");
        units=Buffer.byteLength(request.input)+request.maxOutputTokens;
      }
      calls=1;
    }
    if(grant.remaining_units<units||grant.remaining_reads<reads||grant.remaining_calls<calls) throw Error("broker budget exhausted");
    db.prepare("INSERT INTO broker_requests VALUES(?,?,?,?,?)").run(run.name,request.requestId,request.kind,units,now);
    db.prepare("UPDATE broker_grants SET remaining_units=remaining_units-?,remaining_reads=remaining_reads-?,remaining_calls=remaining_calls-? WHERE run_name=?")
      .run(units,reads,calls,run.name);
    return Object.freeze({runId:run.name,requestId:request.requestId,kind:request.kind,reservedUnits:units,
      ...(request.kind==="context.read"?{repo:run.repo,commit:run.commit_sha,name:request.name,verb:request.verb,readMode}:
        reads?{repo:run.repo,commit:run.commit_sha,path:request.path,...(readMode===undefined?{}:{readMode})}:{model:request.model,...(chat?{chat}:{input:request.input}),maxOutputTokens:request.maxOutputTokens})});
  };
  const callRow=(run,id)=>db.prepare("SELECT * FROM model_calls WHERE run_name=? AND request_id=?").get(run,id);
  const callBytes=run=>db.prepare("SELECT coalesce(sum(coalesce(length(cast(request AS BLOB)),0)+coalesce(length(cast(result AS BLOB)),0)),0) AS n FROM model_calls WHERE run_name=?").get(run).n;
  const liveGrant=(token,runName,now)=>{
    if(typeof token!=="string"||!/^[0-9a-f]{64}$/.test(token)||!Number.isSafeInteger(now))throw Error("broker denied");
    const run=get(runName),grant=db.prepare("SELECT * FROM broker_grants WHERE run_name=?").get(runName);
    if(!run||!grant||grant.revoked||run.state!=="running"||now<run.updated_at||now>=run.expires_at-30000||
       !timingSafeEqual(createHash("sha256").update(token).digest(),Buffer.from(grant.digest,"hex")))throw Error("broker denied");
    return {run,grant};
  };
  return {
    registerModelCall(token,request,now=Date.now()) {
      return transaction(()=>{
        const {run,grant}=liveGrant(token,request?.runId,now);
        db.prepare("UPDATE model_calls SET request=NULL,result=NULL,state='expired',error='call_expired' WHERE deadline<=? AND (request IS NOT NULL OR result IS NOT NULL)").run(now);
        if(request?.kind!=="model.infer"||!/^[0-9a-f]{32}$/.test(request.requestId??"")||
           !authorizeOperation({runId:run.name,state:run.state,expiresAt:run.expires_at-30000,
             models:JSON.parse(grant.models),maxOutputTokens:grant.max_output},request,now))throw Error("broker denied");
        const payload=JSON.stringify({runId:run.name,requestId:request.requestId,kind:request.kind,model:request.model,
          chat:normalizeChat(request.chat),maxOutputTokens:request.maxOutputTokens});
        const fingerprint=createHash("sha256").update(payload).digest("hex");
        const old=callRow(run.name,request.requestId);
        if(old){
          if(old.fingerprint!==fingerprint)throw Object.assign(Error("call id conflict"),{code:"call_conflict"});
          return old;
        }
        if(callBytes(run.name)+Buffer.byteLength(payload)>MODEL_CALL_MAX_BYTES)throw Object.assign(Error("call store full"),{code:"call_store_full"});
        // The budget debit and registration commit together, before provider dispatch. Only queued
        // calls can be picked up after a restart; 'dispatched' is an intent, never permission to resend.
        const op=authorize(token,request,now);
        const stored=JSON.stringify(op);
        if(callBytes(run.name)+Buffer.byteLength(stored)>MODEL_CALL_MAX_BYTES)throw Object.assign(Error("call store full"),{code:"call_store_full"});
        db.prepare("INSERT INTO model_calls VALUES(?,?,?,'queued',?,NULL,'',?,?,?)")
          .run(run.name,request.requestId,fingerprint,stored,run.expires_at-30000,now,now);
        return callRow(run.name,request.requestId);
      });
    },
    readModelCall(token,runName,id,now=Date.now()) {
      liveGrant(token,runName,now);
      if(typeof id!=="string"||!/^[0-9a-f]{32}$/.test(id))throw Error("broker denied");
      return callRow(runName,id);
    },
    startModelCall(runName,id,now=Date.now()) {
      return transaction(()=>{
        const changed=db.prepare("UPDATE model_calls SET state='dispatched',updated_at=? WHERE run_name=? AND request_id=? AND state='queued' AND deadline>?")
          .run(now,runName,id,now);
        return changed.changes===1?JSON.parse(callRow(runName,id).request):undefined;
      });
    },
    finishModelCall(runName,id,{result=null,error="",unknown=false}={},now=Date.now()) {
      return transaction(()=>{
        const row=callRow(runName,id);
        if(!row||row.state!=="dispatched")return false;
        if(result!==null&&(typeof result!=="string"||Buffer.byteLength(result)>1048576))throw Error("invalid model result");
        if(typeof error!=="string"||!/^[a-z_]{0,40}$/.test(error))throw Error("invalid model error");
        let state=result!==null?"succeeded":unknown?"unknown":"failed";
        if(now>=row.deadline){state="expired";result=null;error="call_expired";}
        else if(result!==null&&callBytes(runName)-Buffer.byteLength(row.request??"")+Buffer.byteLength(result)>MODEL_CALL_MAX_BYTES){
          state="failed";result=null;error="call_store_full";
        }
        db.prepare("UPDATE model_calls SET state=?,request=NULL,result=?,error=?,updated_at=? WHERE run_name=? AND request_id=? AND state='dispatched'")
          .run(state,result,error,now,runName,id);
        return true;
      });
    },
    // Call before the broker starts accepting requests. A lost upstream answer cannot safely be resent;
    // leave its spend reservation charged and surface uncertainty. Queued calls had no dispatch intent.
    recoverModelCalls(now=Date.now()) {
      return transaction(()=>db.prepare("UPDATE model_calls SET state='unknown',request=NULL,error='upstream_outcome_unknown',updated_at=? WHERE state='dispatched'").run(now).changes);
    },
    // Persist the nonce before making the remote claim. Retries must never invent
    // a different identity after an uncertain network outcome.
    prepareClaim({ticketId,revision,textHash,repo,commit,admissionDigest,evidence},now=Date.now()) {
      if(!Number.isSafeInteger(ticketId)||ticketId<1||!Number.isSafeInteger(revision)||revision<1||
         !/^sha256:[0-9a-f]{64}$/.test(textHash)||!isRepo(repo)||
         !/^[0-9a-f]{40}$/.test(commit)||!(/^[0-9a-f]{64}$/.test(admissionDigest))||
         !Number.isSafeInteger(now)||typeof evidence!=="string"||!evidence||Buffer.byteLength(evidence)>4096)throw Error("invalid preclaim binding");
      return transaction(()=>{
        const found=db.prepare("SELECT * FROM preclaims WHERE ticket_id=? AND revision=?").get(ticketId,revision);
        if(found){
          if(found.text_hash!==textHash||found.repo!==repo||found.commit_sha!==commit||
             found.admission_digest!==admissionDigest||found.evidence!==evidence)throw Error("preclaim scope conflict");
          return found.nonce;
        }
        const nonce=randomBytes(16).toString("hex");
        db.prepare("INSERT INTO preclaims VALUES(?,?,?,?,?,?,?,?,?)").run(ticketId,revision,textHash,repo,commit,nonce,admissionDigest,evidence,now);
        return nonce;
      });
    },
    getPreclaim(ticketId,revision) {
      return db.prepare("SELECT * FROM preclaims WHERE ticket_id=? AND revision=?").get(ticketId,revision);
    },
    // Whether nothing outside the sandbox can have happened for this claim: no run was started, or the run is
    // stopped (the provider confirmed it) and no PR write was ever begun. Only then may a claim be given back.
    canReleaseClaim(ticketId,revision) {
      const run=db.prepare("SELECT name,state FROM runs WHERE ticket_id=? AND revision=?").get(ticketId,revision);
      if(run===undefined)return true;
      return run.state==="stopped"&&db.prepare("SELECT 1 AS found FROM deliveries WHERE run_name=?").get(run.name)===undefined&&
        ["refused",undefined].includes(reportOf(run.name)?.state);
    },
    grantEffect(name) {return effectOf(name);},
    recordServed(name,path,token,now=Date.now()) {
      if(effectOf(name)!=="report"||typeof path!=="string"||!path||path.length>512)throw Error("served file denied");
      return transaction(()=>{
        // A delayed read from the first process must not become evidence for its verifier.
        liveGrant(token,name,now);
        db.prepare("INSERT OR IGNORE INTO broker_served VALUES(?,?)").run(name,path);
        if(db.prepare("SELECT 1 FROM report_verification WHERE run_name=?").get(name))
          db.prepare("INSERT OR IGNORE INTO broker_verification_served VALUES(?,?)").run(name,path);
      });
    },
    servedFiles(name,{verification=false}={}) {
      const sql=verification?"SELECT path FROM broker_verification_served WHERE run_name=?":"SELECT path FROM broker_served WHERE run_name=?";
      return new Set(db.prepare(sql).all(name).map(r=>r.path));
    },
    // Trusted controller only: rotate the credential once, not the grant or the spend ledger.
    // Existing in-flight requests lose access; the verifier gets a separate served-file ledger.
    beginReportVerification(name,token,now=Date.now()) {
      const next=randomBytes(32).toString("hex");
      return transaction(()=>{
        liveGrant(token,name,now);
        if(effectOf(name)!=="report"||db.prepare("SELECT 1 FROM model_calls WHERE run_name=? AND state IN ('queued','dispatched')").get(name))
          throw Error("verification denied");
        db.prepare("INSERT INTO report_verification VALUES(?)").run(name);
        // A fresh context cannot poll the first worker's durable completions, even if
        // it somehow learns an old call id. The usage/reservation ledger is untouched.
        db.prepare("UPDATE model_calls SET request=NULL,result=NULL,state='expired',error='verification_started' WHERE run_name=?").run(name);
        db.prepare("UPDATE broker_grants SET digest=?,remaining_calls=min(remaining_calls,16),max_output=min(max_output,16384) WHERE run_name=?")
          .run(createHash("sha256").update(next).digest("hex"),name);
        return next;
      });
    },
    // The report is written once. Saving the same text again is the same report; other text is refused.
    saveReport(name,text,now=Date.now()) {
      return transaction(()=>{
        const run=get(name),old=reportOf(name);
        if(run?.state!=="stopped"||effectOf(name)!=="report"||typeof text!=="string"||!REPORT_TEXT.test(text)||!Number.isSafeInteger(now)||now<run.updated_at)
          throw Error("report denied");
        if(old){if(old.text!==text)throw Error("report conflict");return;}
        db.prepare("INSERT INTO run_reports VALUES(?,?,'pending',?)").run(name,text,now);
      });
    },
    getReport(name) {return reportOf(name);},
    // Historical evidence needs delivery metadata, never the report's words.
    getReportState(name) {return db.prepare("SELECT run_name,state,updated_at FROM run_reports WHERE run_name=?").get(name);},
    acceptReport(name,now=Date.now()) {settleReport(name,"accepted",now);},
    refuseReport(name,now=Date.now()) {settleReport(name,"refused",now);},
    hasRun(ticketId,revision) {
      return db.prepare("SELECT 1 AS found FROM runs WHERE ticket_id=? AND revision=?").get(ticketId,revision)!==undefined;
    },
    // One durable dispatch slot for the whole controller. A lock left by a dead
    // process is only taken over for the SAME ticket revision and only while no
    // run row exists; anything else needs evidence-based reconciliation. Never an admin route.
    acquireDispatchLock({ticketId,revision,owner},now=Date.now()) {
      if(!Number.isSafeInteger(ticketId)||ticketId<1||!Number.isSafeInteger(revision)||revision<1||
         typeof owner!=="string"||!/^[0-9a-f]{32}$/.test(owner)||!Number.isSafeInteger(now))throw Error("invalid dispatch lock");
      return transaction(()=>{
        if(draining(now))return {acquired:false,reason:"draining"};
        const row=db.prepare("SELECT * FROM dispatch_lock WHERE slot=1").get();
        if(row?.owner===owner)return {acquired:false,reason:"in_flight"};
        if(db.prepare("SELECT 1 AS found FROM runs WHERE state!='stopped'").get())return {acquired:false,reason:"unresolved_run"};
        if(!row){
          db.prepare("INSERT INTO dispatch_lock VALUES(1,?,?,?,?)").run(ticketId,revision,owner,now);
          return {acquired:true,recovered:false};
        }
        if(row.ticket_id!==ticketId||row.revision!==revision)return {acquired:false,reason:"locked_other"};
        if(db.prepare("SELECT 1 AS found FROM runs WHERE ticket_id=? AND revision=?").get(ticketId,revision))
          return {acquired:false,reason:"reconcile_required"};
        db.prepare("UPDATE dispatch_lock SET owner=?,acquired_at=? WHERE slot=1").run(owner,now);
        return {acquired:true,recovered:true};
      });
    },
    releaseDispatchLock({ticketId,revision,owner}) {
      return transaction(()=>db.prepare("DELETE FROM dispatch_lock WHERE slot=1 AND ticket_id=? AND revision=? AND owner=?")
        .run(ticketId,revision,owner).changes===1);
    },
    // Trusted recovery reads the exact lock and its evidence together, before asking Sesh. No history scan:
    // stopped runs can still hold the slot, and unrelated historical runs must never release it.
    dispatchRecovery() {
      return transaction(()=>{
        const lock=db.prepare("SELECT * FROM dispatch_lock WHERE slot=1").get();
        if(!lock)return undefined;
        const preclaim=db.prepare("SELECT * FROM preclaims WHERE ticket_id=? AND revision=?").get(lock.ticket_id,lock.revision);
        const run=db.prepare("SELECT * FROM runs WHERE ticket_id=? AND revision=?").get(lock.ticket_id,lock.revision);
        const delivery=run?db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(run.name):undefined;
        return {lock,preclaim,run,delivery,report:run&&reportOf(run.name)};
      });
    },
    // Only after authoritative Sesh evidence fences this revision. Recheck local evidence and the full lock
    // identity atomically: a late answer must not clear a replacement lock or a newly started run/delivery.
    releaseReconciledDispatchLock(lock,now=Date.now()) {
      return transaction(()=>{
        const current=db.prepare("SELECT * FROM dispatch_lock WHERE slot=1").get();
        if(!current||["ticket_id","revision","owner","acquired_at"].some(k=>current[k]!==lock[k]))return false;
        const run=db.prepare("SELECT * FROM runs WHERE ticket_id=? AND revision=?").get(lock.ticket_id,lock.revision);
        if(run&&(!["reserved","stopped"].includes(run.state)||
          reportOf(run.name)?.state==="pending"||
          db.prepare("SELECT 1 AS found FROM deliveries WHERE run_name=?").get(run.name)))return false;
        if(db.prepare("SELECT 1 AS found FROM runs WHERE state!='stopped' AND (ticket_id!=? OR revision!=?)")
          .get(lock.ticket_id,lock.revision))return false;
        // 'reserved' precedes the durable 'starting' intent, so the provider was never called. Retire it
        // with the lock, otherwise unresolved() would keep blocking the next ticket after a restart.
        if(run?.state==="reserved"){
          if(!Number.isSafeInteger(now)||now<run.updated_at)return false;
          db.prepare("UPDATE runs SET state='stopped',updated_at=? WHERE name=? AND state='reserved'").run(now,run.name);
        }
        return db.prepare("DELETE FROM dispatch_lock WHERE slot=1 AND ticket_id=? AND revision=? AND owner=? AND acquired_at=?")
          .run(lock.ticket_id,lock.revision,lock.owner,lock.acquired_at).changes===1;
      });
    },
    reserve(plan,claim,now=Date.now(),owner) {
      if (!plan || !/^sesh-[0-9a-f]{64}$/.test(plan.name) ||
          !claim || !Number.isSafeInteger(claim.id) || claim.id<1 ||
          !Number.isSafeInteger(claim.ready_revision) || claim.ready_revision<1 ||
          !Number.isSafeInteger(claim.claim_id) || claim.claim_id<1 ||
          !isRepo(plan.repo?.name) ||
          !/^[0-9a-f]{40}$/.test(plan.repo?.commit??"") ||
          !Number.isSafeInteger(plan.expiresAt) || !Number.isSafeInteger(now) ||
          plan.expiresAt-now<40_000 || (owner !== undefined && !identity(owner))) throw Error("invalid reservation");
      const canonical = planRun(claim,plan.repo,now);
      if (canonical.name !== plan.name || canonical.expiresAt !== plan.expiresAt) throw Error("reservation binding mismatch");
      return transaction(()=>{
        if(draining(now))throw Error("release draining");
        db.prepare("INSERT INTO runs VALUES(?,?,?,?,?,?,?,'reserved',?)")
          .run(plan.name,claim.id,claim.ready_revision,claim.claim_id,plan.repo.name,plan.repo.commit,plan.expiresAt,now);
        if(owner !== undefined)db.prepare("INSERT INTO run_owners VALUES(?,?,?)").run(plan.name,owner.issuer,owner.subject);
        return get(plan.name);
      });
    },
    mark(next,name,expected,now=Date.now()) {
      if (!Number.isSafeInteger(now)) throw Error("invalid transition time");
      return transaction(()=>{
        const row=get(name), allowed=Array.isArray(expected)?expected:[expected];
        if(!row || now < row.updated_at || !allowed.includes(row.state) || !transitions[row.state]?.includes(next))
          throw Error("run transition conflict");
        if((next==="starting"||next==="running") && row.expires_at-now<30_000)
          throw Error("run lease expired");
        const result=db.prepare("UPDATE runs SET state=?,updated_at=? WHERE name=? AND state=?")
          .run(next,now,name,row.state);
        if(result.changes!==1) throw Error("run transition conflict");
        // A stopped/fenced worker can no longer read calls. Keep identity tombstones, not its full source
        // and replies, so many short runs cannot fill the persistent volume with inaccessible payloads.
        if(next==="stopping"&&key){try{checkpoints.fence(name,now);}catch{ /* checkpoint capture remains unavailable */ }}
        // A stopped worker holds no live authority. Revoke its grant here, not only in the controller's cleanup, which a killed
        // process never reaches: resume requires a revoked grant on the earlier run.
        if(next==="stopping"||next==="stopped")db.prepare("UPDATE broker_grants SET revoked=1 WHERE run_name=?").run(name);
        if(next==="stopping"||next==="stopped")db.prepare("UPDATE model_calls SET request=NULL,result=NULL,state='expired',error='run_stopped',updated_at=? WHERE run_name=?")
          .run(now,name);
        return get(name);
      });
    },
    // Persist intent before the external PR operation. An ambiguous write is
    // never repeated automatically. A confirmed receipt survives a crash.
    beginDelivery(name,now=Date.now()) {
      return transaction(()=>{
        mayChange(name);
        const run=get(name);
        if(!run||run.state!=="stopped"||now>=run.expires_at-30000||now<run.updated_at||!Number.isSafeInteger(now))throw Error("delivery denied");
        db.prepare("INSERT INTO deliveries VALUES(?,'writing',NULL,?)").run(name,now);
      });
    },
    restoreCandidate(name,scope,now=Date.now()) {
      if(!key||!resumeProposals)return undefined;
      return transaction(()=>checkpoints.restore(name,scope,now));
    },
    deliveredProposal(name,scope,now=Date.now()) {
      return transaction(()=>proposals.delivered(name,scope,now));
    },
    previousProposal(name,scope,now=Date.now()) {
      if(!key||!resumeProposals)return undefined;
      return transaction(()=>proposals.previous(name,scope,now));
    },
    previousRefinement(name,scope,spec,now=Date.now()) {
      if(!key||!resumeProposals)return;
      return transaction(()=>proposals.refinement.previous(name,scope,spec,now));
    },
    saveRefinementRed(name,scope,spec,round,proof,now=Date.now()) {
      if(key)return transaction(()=>proposals.refinement.saveRed(name,scope,spec,round,proof,now));
    },
    startProposalJournal(name,scope,seed,now=Date.now(),spec) {
      if(!key)return false;
      mayChange(name);
      return transaction(()=>proposals.start(name,scope,seed,now,resumeProposals?spec:undefined));
    },
    // In-run repair loop (controller memory only): the broker starts and polls a round, executeApproved registers the closure.
    repairChecks:repair,
    proposalOperation(token,request,now=Date.now()) {
      return transaction(()=>{const {run}=liveGrant(token,request.runId,now);if(request.kind==="proposal.save"&&!repair.permits(run.name,request.proposal?.path))throw Error("contract phase refused");
        return proposals.active(run,request,now);});
    },
    finishProposalJournal(name,marker,now=Date.now()) {
      return transaction(()=>proposals.finish(name,marker,now));
    },
    // Optional candidate preservation; no read/replay API, and never a validation receipt.
    saveCandidateCheckpoint(name,plan,replacements,now=Date.now()) {
      if(!key)return undefined;
      mayChange(name);
      return transaction(()=>checkpoints.capture(name,plan,replacements,now));
    },
    quality:createQualityMatrix(db,proposals.refinement.priorRed),
    saveValidationReceipt(name,plan,receipt,now=Date.now()) {
      return transaction(()=>{
        const run=get(name);
        if(run?.state!=="stopped"||plan?.run!==name||plan.repo!==run.repo||plan.base!==run.commit_sha||plan.ticketId!==run.ticket_id||plan.revision!==run.revision||
          !Number.isSafeInteger(now)||now<run.updated_at)throw Error("validation receipt denied");
        validateReceipt(receipt,plan,{requirePassed:false});
        const text=JSON.stringify(receipt),id=receiptId(receipt),old=validation(name);
        if(old){if(old.id!==id)throw Error("validation receipt conflict");}
        else db.prepare("INSERT INTO validation_receipts VALUES(?,?,?,NULL,?)").run(name,id,text,now);
        return validation(name);
      });
    },
    // One receipt per round, recorded while the run is live. The same strict receipt rules apply; a failed check is a result.
    saveValidationRound(name,round,plan,receipt,now=Date.now()) {
      return transaction(()=>{
        const run=get(name);
        if(run?.state!=="running"||!Number.isSafeInteger(round)||round<1||round>MAX_ROUND_NUMBER||plan?.run!==name||plan.repo!==run.repo||plan.base!==run.commit_sha||
          plan.ticketId!==run.ticket_id||plan.revision!==run.revision||!Number.isSafeInteger(now)||now<run.updated_at)throw Error("validation round denied");
        validateReceipt(receipt,plan,{requirePassed:false});
        db.prepare("INSERT OR IGNORE INTO validation_rounds VALUES(?,?,?,?,?)").run(name,round,receiptId(receipt),JSON.stringify(receipt),now);
      });
    },
    // See base-proof.mjs. Lets later rounds, even of a later run, skip re-proving an unchanged base. Never delivery evidence.
    baseProven(key) {return baseProven(db,key);},
    validationRounds(name) {
      return db.prepare("SELECT round,digest,receipt,finished_at FROM validation_rounds WHERE run_name=? ORDER BY round").all(name)
        .map(r=>({round:r.round,id:r.digest,receipt:JSON.parse(r.receipt),at:r.finished_at}));
    },
    getValidationReceipt(name) { return validation(name); },
    requireValidationReceipt(name,plan) { return requireValidation(name,plan); },
    // Only the controller-validated proposal for the original admitted scope can acquire a
    // delivery identity. No remote mutations precede this FULL-synchronous SQLite commit.
    saveDeliveryIntent(name,plan,now=Date.now()) {
      return transaction(()=>{
        const run=get(name),d=db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(name);
        const pre=run?db.prepare("SELECT * FROM preclaims WHERE ticket_id=? AND revision=?").get(run.ticket_id,run.revision):undefined;
        if(!run||run.state!=="stopped"||d?.state!=="writing"||!pre||!Number.isSafeInteger(now)||now<d.updated_at||now>=run.expires_at-30000||
          plan?.version!==1||plan.run!==name||plan.repo!==run.repo||plan.base!==run.commit_sha||plan.ticketId!==run.ticket_id||plan.revision!==run.revision||
          plan.claimId!==run.claim_id||plan.expiresAt!==run.expires_at||plan.textHash!==pre.text_hash||pre.repo!==run.repo||pre.commit_sha!==run.commit_sha||
          JSON.parse(pre.evidence).fileScopeHash!==fileScopeHash(plan.scope)||commitId(plan.commit)!==plan.head||plan.commit.tree!==plan.tree||
          plan.commit.parents[0]!==(plan.target?.head??run.commit_sha)||!plan.payload)throw Error("delivery intent denied");
        const evidence=JSON.parse(pre.evidence);
        if(evidence.target||plan.target){
          const parent=intent(evidence.target?.run);
          const t=plan.target;
          if(!parent||!t||t.run!==parent.run||t.head!==parent.head||parent.body!==t.priorBody||
            t.contract!==evidence.contract||t.branch!==parent.branch||parent.repo!==run.repo||
            (t.base??plan.base)!==parent.base||(plan.base!==parent.base&&plan.commit.parents[1]!==plan.base)||t.head!==evidence.target.head||t.number!==evidence.target.number||
            !db.prepare("SELECT 1 FROM delivery_links WHERE run_name=? AND state='submitted' AND pr=?")
             .get(t.run,"https://github.com/"+plan.repo+"/pull/"+t.number))throw Error("delivery lineage denied");
        }
        const {payload,prAttempted,...metadata}=plan;
        requireValidation(name,plan);
        const m=JSON.stringify(metadata),p=JSON.stringify(payload);
        if(Buffer.byteLength(m)+Buffer.byteLength(p)>4*1024*1024)throw Error("delivery intent too large");
        const old=db.prepare("SELECT * FROM delivery_intents WHERE run_name=?").get(name);
        if(old){if(old.metadata!==m||old.payload!==p)throw Error("delivery intent conflict");}
        else db.prepare("INSERT INTO delivery_intents(run_name,metadata,payload,updated_at) VALUES(?,?,?,?)").run(name,m,p,now);
        if(!old&&plan.target)db.prepare("INSERT INTO delivery_refinements VALUES(?,?,?)")
          .run(name,plan.target.run,"https://github.com/"+plan.repo+"/pull/"+plan.target.number);
        return intent(name);
      });
    },
    getDeliveryIntent(name) { return intent(name); },
    // Exactly one PR creation attempt, committed before POST. A lost acknowledgement is
    // reconciled by exact remote identity, never reset on restart or on an empty read.
    beginPRAttempt(name,now=Date.now()) {
      return transaction(()=>{
        const run=get(name),d=db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(name);
        if(run?.state!=="stopped"||d?.state!=="writing"||!Number.isSafeInteger(now)||now<d.updated_at||now>=run.expires_at-30000)throw Error("PR attempt denied");
        return db.prepare("UPDATE delivery_intents SET pr_attempted=1,updated_at=? WHERE run_name=? AND pr_attempted=0 AND updated_at<=?").run(now,name,now).changes===1;
      });
    },
    recordPR(name,pr,now=Date.now()) {
      return transaction(()=>{
        const run=get(name),delivery=db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(name);
        if(!run||!delivery||delivery.state!=="writing"||!Number.isSafeInteger(now)||now<delivery.updated_at||
           !isPrUrl(run.repo,pr))
          throw Error("PR receipt denied");
        const link=db.prepare("SELECT url FROM delivery_refinements WHERE run_name=?").get(name);
        if(link&&link.url!==pr)throw Error("PR lineage mismatch");
        const key=link?pr+"#"+intent(name).head:pr;
        const changed=db.prepare("UPDATE deliveries SET state='pr_recorded',pr=?,updated_at=? WHERE run_name=? AND state='writing'").run(key,now,name);
        if(changed.changes!==1)throw Error("delivery conflict");
        // Keep immutable identities for verification, discard source content after a receipt.
        db.prepare("UPDATE delivery_intents SET payload=NULL,updated_at=? WHERE run_name=?").run(now,name);
        if(intent(name)){
          requireValidation(name,intent(name));
          db.prepare("UPDATE validation_receipts SET pr=?,updated_at=? WHERE run_name=?").run(pr,now,name);
        }
      });
    },
    getDelivery(name) { return db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(name); },
    releaseSubmittedDispatchLock(lock,name,pr) {
      return transaction(()=>{
        const current=db.prepare("SELECT * FROM dispatch_lock WHERE slot=1").get(),run=get(name);
        if(!current||["ticket_id","revision","owner","acquired_at"].some(k=>current[k]!==lock[k])||
          run?.state!=="stopped"||run.ticket_id!==lock.ticket_id||run.revision!==lock.revision||
          !db.prepare("SELECT 1 FROM delivery_links WHERE run_name=? AND state='submitted' AND pr=?").get(name,pr)||
          !intent(name)||db.prepare("SELECT 1 FROM runs WHERE state!='stopped'").get())return false;
        return db.prepare("DELETE FROM dispatch_lock WHERE slot=1 AND ticket_id=? AND revision=? AND owner=? AND acquired_at=?")
          .run(lock.ticket_id,lock.revision,lock.owner,lock.acquired_at).changes===1;
      });
    },
    // Only after authoritative Sesh shows this revision done. Delivery rows are left as they are.
    releaseClosedDeliveryLock(lock,name) {
      return transaction(()=>{
        const current=db.prepare("SELECT * FROM dispatch_lock WHERE slot=1").get(),run=get(name);
        if(!current||["ticket_id","revision","owner","acquired_at"].some(k=>current[k]!==lock[k])||
          run?.state!=="stopped"||run.ticket_id!==lock.ticket_id||run.revision!==lock.revision||
          !intent(name)||db.prepare("SELECT 1 FROM runs WHERE state!='stopped'").get())return false;
        return db.prepare("DELETE FROM dispatch_lock WHERE slot=1 AND ticket_id=? AND revision=? AND owner=? AND acquired_at=?")
          .run(lock.ticket_id,lock.revision,lock.owner,lock.acquired_at).changes===1;
      });
    },
    markSubmitted(name,pr,now=Date.now()) {
      return transaction(()=>{
        const delivery=db.prepare("SELECT * FROM delivery_links WHERE run_name=?").get(name);
        if(!delivery||delivery.state!=="pr_recorded"||delivery.pr!==pr||!Number.isSafeInteger(now)||now<delivery.updated_at)throw Error("submission receipt denied");
        const changed=db.prepare("UPDATE deliveries SET state='submitted',updated_at=? WHERE run_name=? AND state='pr_recorded'").run(now,name);
        if(changed.changes!==1)throw Error("delivery conflict");
      });
    },
    // Trusted controller only. Issue once; no general token-mint endpoint.
    grantBroker(name,limits,now=Date.now()) {
      const integer=(n,max)=>Number.isSafeInteger(n)&&n>0&&n<=max;
      if(!Number.isSafeInteger(now)||!limits||!Array.isArray(limits.models)||limits.models.length>16||
         limits.models.some(m=>typeof m!=="string"||!m||m.length>128)||
         !integer(limits.maxOutputTokens,131072)||!integer(limits.totalUnits,1000000000)||
         !integer(limits.reads,10000)||!integer(limits.calls,10000)) throw Error("invalid broker limits");
      if(limits.files!==undefined&&(!Array.isArray(limits.files)||limits.files.length<1||limits.files.length>16||new Set(limits.files).size!==limits.files.length||limits.files.some(p=>typeof p!=="string"||!p||p.length>512)))throw Error("invalid file scope");
      if(limits.readMode!==undefined&&(limits.readMode!==DISCOVERY_MODE||!Array.isArray(limits.files)||!limits.files.length))throw Error("invalid discovery scope");
      if(limits.effect!==undefined&&(limits.effect!=="report"||limits.readMode!==DISCOVERY_MODE))throw Error("invalid grant effect");
      const token=randomBytes(32).toString("hex");
      const digest=createHash("sha256").update(token).digest("hex");
      return transaction(()=>{
        const run=get(name);
        if(!run||run.state!=="running"||now>=run.expires_at-30000||now<run.updated_at) throw Error("broker denied");
        db.prepare("INSERT INTO broker_grants VALUES(?,?,?,?,?,?,?,0)")
          .run(name,digest,JSON.stringify(limits.models),limits.maxOutputTokens,limits.totalUnits,limits.reads,limits.calls);
        for(const verb of limits.contextVerbs??[]){
          if(!allowedContext(verb,limits.readMode))throw Error("invalid context grant");
          db.prepare("INSERT INTO broker_context VALUES(?,?)").run(name,verb);
        }
        if(limits.files)for(const path of limits.files)db.prepare("INSERT INTO broker_file_scope VALUES(?,?)").run(name,path);
        if(limits.readMode===DISCOVERY_MODE)db.prepare("INSERT INTO broker_discovery_scope VALUES(?,?)").run(name,limits.readMode);
        if(limits.effect!==undefined)db.prepare("INSERT INTO broker_effects VALUES(?,?)").run(name,limits.effect);
        return token;
      });
    },
    // A cheap question asked before any body is read: does this token belong to a live broker grant (for this run,
    // when the path names one)? It decides nothing about the request; authorizeBroker still does that.
    grantKnown(token,runName) {
      if(typeof token!=="string"||!/^[0-9a-f]{64}$/.test(token))return false;
      if(runName!==undefined&&(typeof runName!=="string"||!/^sesh-[0-9a-f]{64}$/.test(runName)))return false;
      const digest=createHash("sha256").update(token).digest("hex");
      const row=runName===undefined
        ? db.prepare("SELECT 1 AS ok FROM broker_grants WHERE digest=? AND revoked=0 LIMIT 1").get(digest)
        : db.prepare("SELECT 1 AS ok FROM broker_grants WHERE run_name=? AND digest=? AND revoked=0").get(runName,digest);
      return row!==undefined;
    },
    // Context responses can arrive after the claim has expired or the worker has stopped.
    requireLiveGrant(token,runName,now=Date.now()) {
      liveGrant(token,runName,now);
    },
    authorizeBroker(token,request,now=Date.now()) {
      return transaction(()=>authorize(token,request,now));
    },
    // Set once by the trusted controller, never by a worker.
    grantSpend(name,microdollars,now=Date.now()) {
      if(!Number.isSafeInteger(microdollars)||microdollars<1||microdollars>100000000||
         !Number.isSafeInteger(now))throw Error("invalid spend limit");
      return transaction(()=>{
        const run=get(name);
        if(!run||run.state!=="running"||now<run.updated_at||now>=run.expires_at-30000)throw Error("spend denied");
        db.prepare("INSERT INTO spend_limits VALUES(?,?)").run(name,microdollars);
      });
    },
    reserveSpend(op,microdollars,now=Date.now()) {
      if(!Number.isSafeInteger(microdollars)||microdollars<1||!Number.isSafeInteger(now)||
         !op||op.kind!=="model.infer")throw Error("spend denied");
      return transaction(()=>{
        const run=get(op.runId);
        const grant=db.prepare("SELECT revoked FROM broker_grants WHERE run_name=?").get(op.runId);
        const request=db.prepare("SELECT kind FROM broker_requests WHERE run_name=? AND request_id=?").get(op.runId,op.requestId);
        if(!run||run.state!=="running"||!grant||grant.revoked||now<run.updated_at||now>=run.expires_at-30000||
           request?.kind!=="model.infer")throw Error("spend denied");
        db.prepare("INSERT INTO spend_reservations VALUES(?,?,?)").run(op.runId,op.requestId,microdollars);
        const result=db.prepare("UPDATE spend_limits SET remaining_microdollars=remaining_microdollars-? WHERE run_name=? AND remaining_microdollars>=?")
          .run(microdollars,op.runId,microdollars);
        if(result.changes!==1)throw Error("spend budget exhausted");
      });
    },
    // Settle one reserved model call to what it actually cost. Idempotent per (run, request): the second call returns
    // the first row and credits nothing. `actual` is the cost in whole microdollars computed from the provider's
    // report, or null when there is no usable report, in which case the whole reservation is kept. Never throws away
    // money: a refund is at most reservation minus charge, once. Past its reservation a call is an OVERRUN: the
    // excess is debited as far as the budget goes, the row says so, and the run's broker grant is revoked.
    settleSpend(op,{actual=null,reason="",usage=null,meta={}}={},now=Date.now()) {
      if(!op||op.kind!=="model.infer"||typeof op.runId!=="string"||typeof op.requestId!=="string"||
         (actual!==null&&(!Number.isSafeInteger(actual)||actual<1))||typeof reason!=="string"||!Number.isSafeInteger(now))throw Error("settlement denied");
      const int=v=>Number.isSafeInteger(v)&&v>=0?v:null;
      return transaction(()=>{
        const existing=db.prepare("SELECT * FROM model_usage WHERE run_name=? AND request_id=?").get(op.runId,op.requestId);
        if(existing!==undefined)return existing;
        const reservation=db.prepare("SELECT microdollars FROM spend_reservations WHERE run_name=? AND request_id=?").get(op.runId,op.requestId);
        if(reservation===undefined)throw Error("settlement denied");
        const reserved=reservation.microdollars;
        let charged=reserved,settlement="kept",why=reason.slice(0,24);
        if(actual!==null){
          const floor=Math.ceil(reserved*SETTLE_FLOOR_PERCENT/100);
          if(actual>reserved){charged=actual;settlement="overrun";why="overrun";}
          else if(actual<floor){charged=floor;settlement="settled";why="floor";}
          else{charged=actual;settlement="settled";why="";}
        }
        const refunded=charged<reserved?reserved-charged:0;
        if(refunded>0)db.prepare("UPDATE spend_limits SET remaining_microdollars=remaining_microdollars+? WHERE run_name=?").run(refunded,op.runId);
        if(settlement==="overrun"){
          const left=db.prepare("SELECT remaining_microdollars AS r FROM spend_limits WHERE run_name=?").get(op.runId)?.r??0;
          db.prepare("UPDATE spend_limits SET remaining_microdollars=? WHERE run_name=?").run(Math.max(0,left-(charged-reserved)),op.runId);
          db.prepare("UPDATE broker_grants SET revoked=1 WHERE run_name=?").run(op.runId);
        }
        const callNo=db.prepare("SELECT coalesce(max(call_no),0)+1 AS n FROM model_usage WHERE run_name=?").get(op.runId).n;
        const u=usage??{};
        db.prepare("INSERT INTO model_usage VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
          op.runId,op.requestId,callNo,now,String(meta.model??"").slice(0,128),int(meta.maxTokens)??0,int(meta.conversationBytes)??0,
          reserved,charged,refunded,settlement,why,int(u.prompt),int(u.completion),int(u.total),int(u.cached),int(u.reasoning),
          typeof meta.finishReason==="string"?meta.finishReason.slice(0,32):null,int(meta.latencyMs),
          JSON.stringify(Array.isArray(meta.toolCalls)?meta.toolCalls.slice(0,16):[]),JSON.stringify(meta.composition&&typeof meta.composition==="object"?meta.composition:{}));
        return db.prepare("SELECT * FROM model_usage WHERE run_name=? AND request_id=?").get(op.runId,op.requestId);
      });
    },
    // Every settled or kept call of a run, in order, and the run's totals. The viewer reads these, not the trace.
    usageForRun(runName) {
      if(typeof runName!=="string")return {calls:[],totals:null};
      const calls=db.prepare("SELECT * FROM model_usage WHERE run_name=? ORDER BY call_no").all(runName)
        .map(r=>({...r,tool_calls:JSON.parse(r.tool_calls),composition:JSON.parse(r.composition)}));
      const t=db.prepare(`SELECT count(*) AS calls, coalesce(sum(reserved_microdollars),0) AS reserved, coalesce(sum(charged_microdollars),0) AS charged,
          coalesce(sum(refunded_microdollars),0) AS refunded, coalesce(sum(prompt_tokens),0) AS prompt, coalesce(sum(completion_tokens),0) AS completion,
          coalesce(sum(total_tokens),0) AS total, coalesce(sum(cached_tokens),0) AS cached, coalesce(sum(reasoning_tokens),0) AS reasoning
        FROM model_usage WHERE run_name=?`).get(runName);
      const unsettled=db.prepare(`SELECT count(*) AS n, coalesce(sum(s.microdollars),0) AS held FROM spend_reservations s
        WHERE s.run_name=? AND NOT EXISTS (SELECT 1 FROM model_usage u WHERE u.run_name=s.run_name AND u.request_id=s.request_id)`).get(runName);
      const remaining=db.prepare("SELECT remaining_microdollars AS r FROM spend_limits WHERE run_name=?").get(runName)?.r??null;
      return {calls,totals:{...t,unsettledCalls:unsettled.n,heldMicrodollars:unsettled.held,remainingMicrodollars:remaining}};
    },
    revokeBroker(name) {
      return transaction(()=>db.prepare("UPDATE broker_grants SET revoked=1 WHERE run_name=?").run(name).changes===1);
    },
    // Single-use Charon admission statement ids (epoch seconds). true only for the first consumption.
    consumeAdmissionStatement({statementId,ticketId,revision,expiresAt},now=Math.floor(Date.now()/1000)) {
      if(typeof statementId!=="string"||!/^[0-9a-f]{32}$/.test(statementId)||!Number.isSafeInteger(ticketId)||ticketId<1||
         !Number.isSafeInteger(revision)||revision<1||!Number.isSafeInteger(expiresAt)||!Number.isSafeInteger(now))throw Error("invalid admission statement");
      return transaction(()=>{
        db.prepare("DELETE FROM admission_statements WHERE expires_at<?").run(now-86400);
        if(db.prepare("SELECT 1 FROM admission_statements WHERE statement_id=?").get(statementId))return false;
        db.prepare("INSERT INTO admission_statements VALUES(?,?,?,?,?)").run(statementId,ticketId,revision,expiresAt,now);
        return true;
      });
    },
    // Store one verified envelope per ticket revision. "stored", "duplicate" (identical bytes already
    // there) or "conflict" (anything else for that revision or statement id, including an id already consumed).
    putAdmissionEnvelope({ticketId,revision,textHash,statementId,expiresAt,envelope},now=Math.floor(Date.now()/1000)) {
      if(!Number.isSafeInteger(ticketId)||ticketId<1||!Number.isSafeInteger(revision)||revision<1||!/^sha256:[0-9a-f]{64}$/.test(textHash)||
         typeof statementId!=="string"||!/^[0-9a-f]{32}$/.test(statementId)||!Number.isSafeInteger(expiresAt)||!Number.isSafeInteger(now)||
         !Buffer.isBuffer(envelope)||!envelope.length)throw Error("invalid admission envelope");
      return transaction(()=>{
        db.prepare("DELETE FROM admission_inbox WHERE expires_at<?").run(now-86400);
        const same=db.prepare("SELECT * FROM admission_inbox WHERE ticket_id=? AND revision=?").get(ticketId,revision);
        if(same)return Buffer.from(same.envelope).equals(envelope)&&same.text_hash===textHash&&same.statement_id===statementId?"duplicate":"conflict";
        if(db.prepare("SELECT 1 FROM admission_inbox WHERE statement_id=?").get(statementId)||
           db.prepare("SELECT 1 FROM admission_statements WHERE statement_id=?").get(statementId))return "conflict";
        db.prepare("INSERT INTO admission_inbox VALUES(?,?,?,?,?,?,?)").run(ticketId,revision,textHash,statementId,envelope,expiresAt,now);
        return "stored";
      });
    },
    getAdmissionEnvelope({ticketId,revision,textHash}) {
      const row=db.prepare("SELECT envelope FROM admission_inbox WHERE ticket_id=? AND revision=? AND text_hash=?").get(ticketId,revision,textHash);
      return row?Buffer.from(row.envelope):undefined;
    },
    get,
    // Best effort and never a reason for a run to fail: the caller ignores a refusal. Past the caps one
    // `trace.truncated` event is kept and the rest is dropped.
    recordTrace(runName,kind,data,now=Date.now(),blobs) {
      if(typeof runName!=="string"||!/^sesh-[0-9a-f]{64}$/.test(runName)||typeof kind!=="string"||!/^[a-z][a-z.]{0,31}$/.test(kind))return false;
      return transaction(()=>{
        // The complete reasoning, when there is one and the run's blob budget has room: kept beside the event, which then says so.
        const full=typeof blobs?.reasoning==="string"&&blobs.reasoning.length>0?blobs.reasoning:undefined;
        const used=full===undefined?0:db.prepare("SELECT coalesce(sum(length(text)),0) AS n FROM run_blobs WHERE run_name=?").get(runName).n;
        const keepFull=full!==undefined&&used+full.length<=blobMaxBytes;
        const text=JSON.stringify(keepFull?{...(data??{}),reasoningFull:true}:(data??{}));
        const {n,bytes,last}=db.prepare("SELECT count(*) AS n, coalesce(sum(length(data)),0) AS bytes, coalesce(max(seq),0) AS last FROM run_events WHERE run_name=?").get(runName);
        // Once truncated a trace stays truncated: no later, smaller event may leave a gap in the middle of it.
        if(db.prepare("SELECT 1 AS found FROM run_events WHERE run_name=? AND kind='trace.truncated'").get(runName)!==undefined)return false;
        if(n>=TRACE_MAX_EVENTS||bytes+text.length>TRACE_MAX_BYTES){
          db.prepare("INSERT INTO run_events VALUES(?,?,?,?,?)").run(runName,last+1,now,"trace.truncated","{}");
          return false;
        }
        db.prepare("INSERT INTO run_events VALUES(?,?,?,?,?)").run(runName,last+1,now,kind,text);
        if(keepFull)db.prepare("INSERT INTO run_blobs VALUES(?,?,?,?,?)").run(runName,last+1,"reasoning",now,full);
        return true;
      });
    },
    // The same, for the run of a ticket revision (the dispatcher knows the ticket, not the run's name). Nothing is
    // recorded when that revision has no run.
    recordRunTrace(ticketId,revision,kind,data,now=Date.now()) {
      const run=db.prepare("SELECT name FROM runs WHERE ticket_id=? AND revision=?").get(ticketId,revision);
      return run===undefined?false:this.recordTrace(run.name,kind,data,now);
    },
    // One call's complete reasoning, by the event's number; undefined when it was not kept.
    traceReasoning(runName,seq) {
      if(typeof runName!=="string"||!Number.isSafeInteger(seq)||seq<1)return undefined;
      return db.prepare("SELECT text FROM run_blobs WHERE run_name=? AND seq=? AND kind='reasoning'").get(runName,seq)?.text;
    },
    traceEvents(runName,after=0,limit=200) {
      if(typeof runName!=="string"||!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>500)return [];
      return db.prepare("SELECT seq,at,kind,data FROM run_events WHERE run_name=? AND seq>? ORDER BY seq LIMIT ?").all(runName,after,limit)
        .map(r=>({seq:r.seq,at:r.at,kind:r.kind,data:JSON.parse(r.data)}));
    },
    releaseStatus(now=Date.now()) {return releaseStatus(db,deploymentId,now);},
    // The runs the viewer lists, newest first, with what the broker counted for each.
    listRuns(limit=30,viewer) {
      if(!Number.isSafeInteger(limit)||limit<1||limit>100 || (viewer !== undefined && !viewerIdentity(viewer)))return [];
      const scoped=viewer !== undefined && !viewer.admin;
      return db.prepare(`SELECT r.name,r.ticket_id,r.revision,r.state,r.updated_at,r.expires_at,
          (SELECT count(*) FROM broker_requests b WHERE b.run_name=r.name AND b.kind='model.infer') AS model_calls,
          (SELECT count(*) FROM broker_requests b WHERE b.run_name=r.name AND b.kind IN ('repo.read','repo.list','context.read')) AS reads,
          (SELECT coalesce(sum(b.reserved_units),0) FROM broker_requests b WHERE b.run_name=r.name) AS units,
          (SELECT g.remaining_calls FROM broker_grants g WHERE g.run_name=r.name) AS calls_left,
          (SELECT d.state FROM deliveries d WHERE d.run_name=r.name) AS delivery,
          (SELECT d.pr FROM delivery_links d WHERE d.run_name=r.name) AS pr,
          (SELECT json_extract(e.data,'$.outcome') FROM run_events e WHERE e.run_name=r.name AND e.kind='run.outcome' ORDER BY e.seq DESC LIMIT 1) AS outcome,
          (SELECT json_extract(e.data,'$.code') FROM run_events e WHERE e.run_name=r.name AND e.kind='run.outcome' ORDER BY e.seq DESC LIMIT 1) AS outcome_code,
          (SELECT json_extract(e.data,'$.detail') FROM run_events e WHERE e.run_name=r.name AND e.kind='run.outcome' ORDER BY e.seq DESC LIMIT 1) AS outcome_detail,
          (SELECT json_extract(e.data,'$.status') FROM run_events e WHERE e.run_name=r.name AND e.kind='run.outcome' ORDER BY e.seq DESC LIMIT 1) AS outcome_status,
          (SELECT CASE WHEN e.kind='checks.started' THEN 1
                       WHEN e.kind='checks.progress' AND coalesce(json_extract(e.data,'$.stage'),'') NOT IN ('complete','incomplete') THEN 1
                       ELSE 0 END
             FROM run_events e WHERE e.run_name=r.name AND e.kind IN ('checks.started','checks.progress','checks.finished','run.outcome')
             ORDER BY e.seq DESC LIMIT 1) AS checking,
          (SELECT s.remaining_microdollars FROM spend_limits s WHERE s.run_name=r.name) AS remaining_microdollars,
          (SELECT coalesce(sum(u.charged_microdollars),0) FROM model_usage u WHERE u.run_name=r.name) AS charged_microdollars
        FROM runs r ${scoped?"WHERE EXISTS (SELECT 1 FROM run_owners o WHERE o.run_name=r.name AND o.issuer=? AND o.subject=?)":""}
        ORDER BY r.updated_at DESC LIMIT ?`).all(...(scoped?[viewer.issuer,viewer.subject,limit]:[limit]));
    },
    canViewRun(name,viewer) {
      if(!viewerIdentity(viewer))return false;
      if(viewer.admin)return get(name)!==undefined;
      return db.prepare("SELECT 1 FROM run_owners WHERE run_name=? AND issuer=? AND subject=?").get(name,viewer.issuer,viewer.subject)!==undefined;
    },
    runOwner(name) {return db.prepare("SELECT issuer,subject FROM run_owners WHERE run_name=?").get(name);},
    unassignedRunCount() {return db.prepare("SELECT count(*) AS n FROM runs r WHERE NOT EXISTS (SELECT 1 FROM run_owners o WHERE o.run_name=r.name)").get().n;},
    getRun(name) {return get(name);},
    unresolved() {return db.prepare("SELECT * FROM runs WHERE state!='stopped' ORDER BY updated_at").all();},
    close(){db.close();}
  };
}
