// TEST ONLY. Deterministic generator for admission statement vectors. The keys below are
// derived from public labels and are worthless: never pin them in a real deployment.
// Production code must never import this file. Usage:
//   node deploy/worker/admission-test-vectors.mjs            # rewrite committed vectors
//   node deploy/worker/admission-test-vectors.mjs --check    # fail if committed vectors differ
import {createHash,createPrivateKey,createPublicKey,sign} from "node:crypto";
import {readFileSync,writeFileSync,mkdirSync} from "node:fs";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {TEST_POLICY_DOC} from "./test-policy.mjs";
import {STATEMENT_TYPE,REQUIRED_QUERIES,b64uEncode,canonicalize,signingInput} from "./admission-statement.mjs";
const SERVICE_STYX_SUBJECT=TEST_POLICY_DOC.service.styx_subject,REQUIRED_GRANTS=TEST_POLICY_DOC.service.grants;

const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420","hex");
export const testKey = label => {
  const seed = createHash("sha256").update("symphony-admission-test-key:"+label).digest();
  const priv = createPrivateKey({key:Buffer.concat([PKCS8_PREFIX,seed]),format:"der",type:"pkcs8"});
  const raw = createPublicKey(priv).export({format:"der",type:"spki"}).subarray(-32);
  return {kid:label,priv,publicKey:b64uEncode(raw)};
};
export const hex = s => createHash("sha256").update(s).digest("hex");
export const NOW = 1800000000;
export const BASE = Object.freeze({
  textHash:"sha256:"+hex("title+description"), commit:"a".repeat(40),
  files:["lib/a.ex","lib/b.ex"], newFiles:["lib/new.ex"], owner:"owner-subject-1", revision:7
});
export const scopeHash = (files,newFiles) => hex(JSON.stringify({files:[...files].sort(),newFiles:[...newFiles].sort()}));

export function payload(over = {}) {
  return {
    type:STATEMENT_TYPE, statement_id:"0123456789abcdef0123456789abcdef", issuer:"charon", audience:"symphony",
    initiating_subject:BASE.owner, ticket:{id:30,ready_revision:BASE.revision,text_hash:BASE.textHash},
    repo:"montymi/sesh", base_commit:BASE.commit, file_scope_hash:scopeHash(BASE.files,BASE.newFiles),
    scope:{files:[...BASE.files].sort(),newFiles:[...BASE.newFiles].sort()},
    service:{id:"symphony",styx_subject:SERVICE_STYX_SUBJECT,grants:[...REQUIRED_GRANTS]},
    user_authorized:true, service_authorized:true,
    ariadne:{decision:"entitled",source_verified:false,snapshot:"snap-1",as_of:BASE.commit,queries:[...REQUIRED_QUERIES],context:"architecture context"},
    issued_at:NOW-60, expires_at:NOW+840, ...over
  };
}
// canonicalOverride lets tests emit deliberately non-canonical or malformed payload bytes.
export function envelope(p,key=testKey("test-1"),{kid=key.kid,raw,mutateSig}={}) {
  const bytes = raw ?? Buffer.from(canonicalize(p),"utf8");
  let sig = sign(null,signingInput(bytes),key.priv);
  if (mutateSig) sig = mutateSig(sig);
  return JSON.stringify({alg:"Ed25519",kid,payload:b64uEncode(bytes),sig:b64uEncode(sig)});
}

// Payload whose file_scope_hash is consistent with the (possibly invalid) scope given, so only the scope rules are exercised.
export const scoped = (files,newFiles) =>
  payload({scope:{files,newFiles},file_scope_hash:scopeHash(files,newFiles)});
// A scope for a run that may only report (docs/contracts/report-runs.md), hashed over `hashed`, or itself when that is left out.
export const reportScope = {files:["lib/a.ex"],newFiles:[],readMode:"repository",effect:"report"};
export const reporting = (scope = reportScope,hashed = scope) => payload({scope,file_scope_hash:hex(JSON.stringify(hashed))});
export const withoutKey = (p,k) => { const {[k]:_,...rest} = p; return rest; };

export function generate() {
  const k1 = testKey("test-1"), k2 = testKey("test-2"), other = testKey("unpinned-3");
  const ar = (decision,source_verified) => ({decision,source_verified});
  const c = (name,expect,env) => ({name,expect,envelope:env});
  const cases = [
    c("valid_entitled","allow",envelope(payload())),
    c("valid_rotated_second_kid","allow",envelope(payload(),k2)),
    c("fallback_not_entitled","allow",envelope(payload({ariadne:ar("not_entitled",true)}))),
    c("fallback_repo_not_visible","allow",envelope(payload({ariadne:ar("repo_not_visible",true)}))),
    c("fallback_repo_not_indexed","allow",envelope(payload({ariadne:ar("repo_not_indexed",true)}))),
    c("negative_without_source_verification","admission_ariadne_source_unverified",envelope(payload({ariadne:ar("not_entitled",false)}))),
    c("unknown_decision_stops","admission_ariadne_unknown",envelope(payload({ariadne:ar("unknown",false)}))),
    c("wrong_key","admission_signature_invalid",envelope(payload(),{...k1,priv:other.priv})),
    c("unknown_kid","admission_unknown_kid",envelope(payload(),other)),
    c("expired","admission_expired",envelope(payload({issued_at:NOW-1000,expires_at:NOW-1}))),
    c("not_yet_valid","admission_not_yet_valid",envelope(payload({issued_at:NOW+500,expires_at:NOW+900}))),
    c("ttl_too_long","admission_statement_invalid",envelope(payload({expires_at:NOW+3000}))),
    c("stale_revision","admission_binding_mismatch",envelope(payload({ticket:{id:30,ready_revision:BASE.revision-1,text_hash:BASE.textHash}}))),
    c("service_denied","admission_service_denied",envelope(payload({service_authorized:false}))),
    c("scope_missing","admission_statement_invalid",envelope(withoutKey(payload(),"scope"))),
    c("scope_hash_mismatch","admission_scope_invalid",envelope(payload({scope:{files:["lib/a.ex","lib/c.ex"],newFiles:["lib/new.ex"]}}))),
    c("scope_denied_path","admission_scope_invalid",envelope(scoped([".github/workflows/ci.yml","lib/a.ex"],[]))),
    c("scope_denied_secret_file","admission_scope_invalid",envelope(scoped(["lib/a.ex"],["deploy/server.pem"]))),
    c("scope_duplicate_paths","admission_scope_invalid",envelope(scoped(["lib/a.ex","lib/a.ex"],[]))),
    c("scope_too_many_paths","admission_scope_invalid",envelope(scoped(Array.from({length:17},(_,i)=>"lib/f"+String(i).padStart(2,"0")+".ex"),[]))),
    c("scope_unsorted_files","admission_statement_invalid",envelope(payload({scope:{files:["lib/b.ex","lib/a.ex"],newFiles:["lib/new.ex"]}}))),
    c("scope_unsorted_new_files","admission_statement_invalid",envelope(scoped(["lib/a.ex"],["lib/z.ex","lib/y.ex"]))),
    c("scope_extra_key","admission_statement_invalid",envelope(payload({scope:{files:[...BASE.files],newFiles:[...BASE.newFiles],extra:[]}}))),
    c("scope_no_files","admission_statement_invalid",envelope(scoped([],["lib/new.ex"]))),
    c("report_is_another_scope","admission_binding_mismatch",envelope(reporting())),
    c("report_with_new_files","admission_statement_invalid",envelope(reporting({...reportScope,newFiles:["lib/new.ex"]}))),
    c("report_without_read_mode","admission_statement_invalid",envelope(reporting(withoutKey(reportScope,"readMode")))),
    c("report_unknown_effect","admission_statement_invalid",envelope(reporting({...reportScope,effect:"write"}))),
    c("report_hash_without_effect","admission_scope_invalid",envelope(reporting(reportScope,withoutKey(reportScope,"effect")))),
    c("repo_not_sesh","admission_binding_mismatch",envelope(payload({repo:"montymi/other"}))),
    c("extra_field","admission_statement_invalid",envelope(payload({extra:"x"}))),
    c("duplicate_key","admission_duplicate_key",envelope(null,k1,{raw:Buffer.from(canonicalize(payload()).replace('"issuer":"charon"','"issuer":"charon","issuer":"charon"'),"utf8")})),
    c("non_canonical_whitespace","admission_statement_not_canonical",envelope(null,k1,{raw:Buffer.from(canonicalize(payload()).replace(',"audience"',', "audience"'),"utf8")}))
  ];
  return {
    description:"symphony.admission/1 test vectors. TEST KEYS ONLY. Verify each envelope with the pinned keys at `now`; stateful replay is not covered here.",
    signing_input:"ASCII 'symphony.admission/1' + 0x0A + canonical payload bytes",
    now:NOW, skew_seconds:30, owner_subject:BASE.owner,
    pinned_keys:[{kid:k1.kid,public_key:k1.publicKey},{kid:k2.kid,public_key:k2.publicKey}],
    binding:{ticketId:30,revision:BASE.revision,textHash:BASE.textHash},
    repo:{name:"montymi/sesh",commit:BASE.commit},
    scope:{files:BASE.files,newFiles:BASE.newFiles,fileScopeHash:scopeHash(BASE.files,BASE.newFiles)},
    cases
  };
}
export const VECTOR_PATH = resolve(dirname(fileURLToPath(import.meta.url)),"../../docs/contracts/admission-vectors.json");
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = JSON.stringify(generate(),null,2)+"\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(VECTOR_PATH,"utf8") !== out) { console.error("admission vectors out of date"); process.exit(1); }
  } else { mkdirSync(dirname(VECTOR_PATH),{recursive:true}); writeFileSync(VECTOR_PATH,out); }
}
