import {validWorkerQueries} from "./ariadne-reads.mjs";
// Pure, side-effect-free verification of a Charon admission statement
// (symphony.admission/1). Contract: docs/contracts/admission-statement.md.
// This module can only VERIFY. It holds no private key and never signs.
import {createPublicKey,verify} from "node:crypto";
import {ScopePolicyError,checkScopePaths,fileScopeHash,DISCOVERY_MODE,REPORT_EFFECT} from "./scope-policy.mjs";
import {isRepo} from "./repo-policy.mjs";
import {policy} from "./policy.mjs";

export const STATEMENT_TYPE = "symphony.admission/1";
export const MAX_ENVELOPE_BYTES = 65536;
export const MAX_PAYLOAD_BYTES = 32768;
export const MAX_TTL_SECONDS = 1800;
export const DEFAULT_SKEW_SECONDS = 30;
export const REQUIRED_QUERIES = Object.freeze(["connections","decisions","neighbors","query","repos"]);
// Who this service is, and which grants it must hold, is policy (policy.mjs), not code.
export const serviceMatches = s => {
  const v = policy().service;
  return s.service.id === v.id && s.service.styx_subject === v.styxSubject &&
    s.service.grants.length === v.grants.length && s.service.grants.every((g,i) => g === v.grants[i]);
};
export const DECISIONS = Object.freeze(["entitled","not_entitled","repo_not_visible","repo_not_indexed","unknown"]);

export class AdmissionError extends Error {
  constructor(code){super(code);this.name="AdmissionError";this.code=code;}
}
const fail = code => { throw new AdmissionError(code); };

// ---- strict JSON: no duplicate keys, no null, no floats/negatives, bounded depth ----
export function parseStrict(input, maxDepth = 6) {
  let text;
  try { text = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(input); }
  catch { return fail("admission_statement_invalid"); }
  let i = 0;
  const bad = () => fail("admission_statement_invalid");
  const ws = () => { while (i<text.length && " \t\n\r".includes(text[i])) i++; };
  const str = () => {
    if (text[i] !== '"') bad();
    i++;
    let out = "";
    for (;;) {
      if (i >= text.length) bad();
      const c = text[i++];
      if (c === '"') break;
      if (c.charCodeAt(0) < 0x20) bad();
      if (c !== "\\") { out += c; continue; }
      const e = text[i++];
      const simple = {'"':'"',"\\":"\\","/":"/",b:"\b",f:"\f",n:"\n",r:"\r",t:"\t"};
      if (e in simple) out += simple[e];
      else if (e === "u" && /^[0-9a-fA-F]{4}$/.test(text.slice(i,i+4))) { out += String.fromCharCode(parseInt(text.slice(i,i+4),16)); i += 4; }
      else bad();
    }
    if (!out.isWellFormed()) bad();
    return out;
  };
  const value = depth => {
    if (depth > maxDepth) bad();
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const obj = Object.create(null); ws();
      if (text[i] === "}") { i++; return obj; }
      for (;;) {
        ws(); const k = str();
        if (Object.hasOwn(obj,k)) fail("admission_duplicate_key");
        ws(); if (text[i++] !== ":") bad();
        obj[k] = value(depth+1); ws();
        const d = text[i++];
        if (d === "}") return obj;
        if (d !== ",") bad();
      }
    }
    if (c === "[") {
      i++; const arr = []; ws();
      if (text[i] === "]") { i++; return arr; }
      for (;;) {
        arr.push(value(depth+1)); ws();
        const d = text[i++];
        if (d === "]") return arr;
        if (d !== ",") bad();
      }
    }
    if (c === '"') return str();
    if (text.startsWith("true",i)) { i += 4; return true; }
    if (text.startsWith("false",i)) { i += 5; return false; }
    const m = /^(0|[1-9][0-9]{0,15})(?![0-9.eE])/.exec(text.slice(i,i+17));
    if (!m) bad();
    i += m[0].length;
    const n = Number(m[0]);
    if (!Number.isSafeInteger(n)) bad();
    return n;
  };
  const result = value(0); ws();
  if (i !== text.length) bad();
  return result;
}

// ---- canonical JSON: sorted keys (UTF-16 code unit order), no whitespace, ints only ----
const escapeString = s => {
  if (typeof s !== "string" || !s.isWellFormed()) fail("admission_statement_invalid");
  let out = '"';
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (cp === 8) out += "\\b"; else if (cp === 9) out += "\\t"; else if (cp === 10) out += "\\n";
    else if (cp === 12) out += "\\f"; else if (cp === 13) out += "\\r";
    else if (cp < 0x20) out += "\\u" + cp.toString(16).padStart(4,"0");
    else out += ch;
  }
  return out + '"';
};
export function canonicalize(v) {
  if (typeof v === "string") return escapeString(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") { if (!Number.isSafeInteger(v) || v < 0) fail("admission_statement_invalid"); return String(v); }
  if (Array.isArray(v)) return "[" + v.map(canonicalize).join(",") + "]";
  if (v && typeof v === "object") {
    return "{" + Object.keys(v).sort().map(k => escapeString(k) + ":" + canonicalize(v[k])).join(",") + "}";
  }
  return fail("admission_statement_invalid");
}

export const b64uEncode = buf => Buffer.from(buf).toString("base64url");
export function b64uDecode(s, maxBytes) {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]*$/.test(s)) fail("admission_statement_invalid");
  if (s.length > Math.ceil(maxBytes*4/3)+4) fail("admission_statement_too_large");
  const buf = Buffer.from(s,"base64url");
  if (buf.toString("base64url") !== s) fail("admission_statement_invalid");
  return buf;
}
// Exact bytes the signature covers: ASCII "symphony.admission/1" || 0x0A || canonical payload bytes.
export const signingInput = payloadBytes => Buffer.concat([Buffer.from(STATEMENT_TYPE+"\n","ascii"),payloadBytes]);

// ---- pinned keys (operator configuration only) ----
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100","hex");
const KID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export function pinKeys(list) {
  if (!Array.isArray(list) || !list.length || list.length > 4) fail("admission_keys_invalid");
  const keys = new Map();
  for (const k of list) {
    if (!k || typeof k !== "object" || Object.keys(k).sort().join() !== "kid,public_key" || !KID.test(k.kid) || keys.has(k.kid)) fail("admission_keys_invalid");
    let raw;
    try { raw = b64uDecode(k.public_key,32); } catch { return fail("admission_keys_invalid"); }
    if (raw.length !== 32) fail("admission_keys_invalid");
    keys.set(k.kid, createPublicKey({key:Buffer.concat([SPKI_ED25519_PREFIX,raw]),format:"der",type:"spki"}));
  }
  return keys;
}

// ---- schema ----
const HEX64 = /^[0-9a-f]{64}$/, SHA = /^[0-9a-f]{40}$/, HASH = /^sha256:[0-9a-f]{64}$/, ID = /^[0-9a-f]{32}$/;
const keysOf = (o, names) => o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).sort().join() === [...names].sort().join();
const isInt = n => Number.isSafeInteger(n) && n >= 0;
const same = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x,i) => x === b[i]);

// `scope` is the signed per-ticket file scope. Shape/sortedness problems are a malformed statement;
// policy (deny list, path rules, duplicates, count) and hash disagreement are a refused scope.
function validateScope(s) {
  const sc = s.scope;
  if (!(keysOf(sc,["files","newFiles"]) || (keysOf(sc,["files","newFiles","readMode"]) && sc.readMode === DISCOVERY_MODE) ||
        (keysOf(sc,["files","newFiles","readMode","effect"]) && sc.readMode === DISCOVERY_MODE && sc.effect === REPORT_EFFECT && Array.isArray(sc.newFiles) && !sc.newFiles.length)) || !Array.isArray(sc.files) || !Array.isArray(sc.newFiles) || sc.files.length < 1 ||
      ![...sc.files,...sc.newFiles].every(p => typeof p === "string")) fail("admission_statement_invalid");
  const sorted = a => a.every((p,i) => i === 0 || a[i-1] < p || a[i-1] === p);
  if (!sorted(sc.files) || !sorted(sc.newFiles)) fail("admission_statement_invalid");
  try { checkScopePaths(sc.files,sc.newFiles); }
  catch (e) { if (e instanceof ScopePolicyError) fail("admission_scope_invalid"); throw e; }
  if (fileScopeHash(sc) !== s.file_scope_hash) fail("admission_scope_invalid");
}

export function validateStatement(s) {
  const bad = () => fail("admission_statement_invalid");
  if (!keysOf(s,["type","statement_id","issuer","audience","initiating_subject","ticket","repo","base_commit","file_scope_hash","scope",
                 "service","user_authorized","service_authorized","ariadne","issued_at","expires_at"])) bad();
  if (s.type !== STATEMENT_TYPE) fail("admission_unsupported_type");
  if (!ID.test(s.statement_id) || s.issuer !== policy().service.issuer || s.audience !== policy().service.id) bad();
  if (typeof s.initiating_subject !== "string" || !s.initiating_subject || s.initiating_subject.length > 200) bad();
  if (!keysOf(s.ticket,["id","ready_revision","text_hash"]) || !isInt(s.ticket.id) || !isInt(s.ticket.ready_revision) ||
      s.ticket.ready_revision < 1 || !HASH.test(s.ticket.text_hash)) bad();
  if (!isRepo(s.repo) || !SHA.test(s.base_commit) || !HEX64.test(s.file_scope_hash)) bad();
  validateScope(s);
  if (!keysOf(s.service,["id","styx_subject","grants"]) || typeof s.service.id !== "string" || typeof s.service.styx_subject !== "string" ||
      !Array.isArray(s.service.grants) || s.service.grants.some(g => typeof g !== "string")) bad();
  if (typeof s.user_authorized !== "boolean" || typeof s.service_authorized !== "boolean") bad();
  if (!isInt(s.issued_at) || !isInt(s.expires_at) || s.expires_at <= s.issued_at || s.expires_at - s.issued_at > MAX_TTL_SECONDS) bad();
  const a = s.ariadne;
  if (!a || typeof a.decision !== "string" || !DECISIONS.includes(a.decision)) bad();
  if (a.decision === "entitled") {
    const names=["decision","source_verified","snapshot","as_of","queries","context"];
    if (Object.hasOwn(a,"worker_queries")) {
      if (!validWorkerQueries(a.worker_queries,s.scope.readMode,a.source_verified,a.as_of,s.base_commit)) bad();
      names.push("worker_queries");
    }
    if (!keysOf(a,names) || typeof a.source_verified !== "boolean" ||
        typeof a.snapshot !== "string" || !a.snapshot || a.snapshot.length > 128 || !SHA.test(a.as_of) || !same(a.queries,REQUIRED_QUERIES) ||
        typeof a.context !== "string" || !a.context || Buffer.byteLength(a.context) > 12000) bad();
  } else if (!keysOf(a,["decision","source_verified"]) || typeof a.source_verified !== "boolean") bad();
  return s;
}

// Verifies envelope bytes and returns the validated statement. Order: size, strict envelope,
// kid pinned, signature over exact bytes, canonical-form check, schema. Nothing from the
// payload is interpreted before the signature has verified.
export function verifyEnvelope(raw, keys) {
  const bytes = typeof raw === "string" ? Buffer.from(raw,"utf8") : raw;
  if (!Buffer.isBuffer(bytes) && !(bytes instanceof Uint8Array)) fail("admission_statement_invalid");
  if (bytes.length === 0 || bytes.length > MAX_ENVELOPE_BYTES) fail("admission_statement_too_large");
  const env = parseStrict(bytes);
  if (!keysOf(env,["alg","kid","payload","sig"]) || env.alg !== "Ed25519" || typeof env.kid !== "string") fail("admission_statement_invalid");
  const key = keys.get(env.kid);
  if (!key) fail("admission_unknown_kid");
  const payload = b64uDecode(env.payload,MAX_PAYLOAD_BYTES);
  if (!payload.length || payload.length > MAX_PAYLOAD_BYTES) fail("admission_statement_too_large");
  const sig = b64uDecode(env.sig,64);
  if (sig.length !== 64 || verify(null,signingInput(payload),key,sig) !== true) fail("admission_signature_invalid");
  const statement = parseStrict(payload);
  if (canonicalize(statement) !== payload.toString("utf8")) fail("admission_statement_not_canonical");
  return validateStatement(statement);
}
