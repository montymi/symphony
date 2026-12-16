// Private intake for Charon-signed admission statements (symphony.admission/1). Hades delivers the
// exact envelope bytes it signed over the Railway private network, authenticated by an HMAC with a
// shared secret. The HMAC only proves WHO delivered; trust comes solely from the statement's own
// Ed25519 signature, checked against the operator-pinned keys, before anything is stored. Nothing here
// signs a statement, enables dispatch, or is reachable from the public listener (port 8080).
// Contract: docs/contracts/admission-delivery.md. Vector: docs/contracts/admission-delivery-vector.json.
import {createServer} from "node:http";
import {createHmac,timingSafeEqual} from "node:crypto";
import {AdmissionError,DEFAULT_SKEW_SECONDS,MAX_ENVELOPE_BYTES,REPO,REQUIRED_GRANTS,SERVICE_ID,SERVICE_STYX_SUBJECT,verifyEnvelope} from "./admission-statement.mjs";
import {admissionConfigFromEnv} from "./admission-adapter.mjs";

export const INTAKE_PATH = "/internal/v1/admission-statements";
export const TIMESTAMP_HEADER = "x-symphony-admission-timestamp";
export const SIGNATURE_HEADER = "x-symphony-admission-signature";
export const SIGNATURE_VERSION = "v1";
export const MAX_SKEW_SECONDS = 300;
export const SECRET_RE = /^[0-9a-f]{64}$/;
const TIMESTAMP_RE = /^[1-9][0-9]{9,10}$/;
const SIGNATURE_RE = /^v1=([0-9a-f]{64})$/;

// signature = "v1=" + lowercase hex HMAC-SHA256(key = the 32 bytes the 64-hex secret encodes,
//                                               message = ASCII(timestamp) || "." || raw body bytes)
export function intakeSignature(secret, timestamp, body) {
  if (!SECRET_RE.test(secret) || !TIMESTAMP_RE.test(String(timestamp)) || !Buffer.isBuffer(body)) throw new AdmissionError("admission_config_invalid");
  return SIGNATURE_VERSION + "=" + createHmac("sha256",Buffer.from(secret,"hex"))
    .update(Buffer.concat([Buffer.from(String(timestamp)+".","ascii"),body])).digest("hex");
}

const reply = (status, body) => ({status, body});
const refuse = (status, code) => reply(status,{status:"refused",code});

// Pure decision over an already-read request. Order: route, media type, timestamp window, HMAC
// (constant time), then and only then the statement itself.
export function createIntake({secret, keys, ownerSubject, store, now = () => Math.floor(Date.now()/1000)}) {
  if (!SECRET_RE.test(secret ?? "") || !(keys instanceof Map) || !keys.size || typeof ownerSubject !== "string" || !ownerSubject ||
      typeof store?.putAdmissionEnvelope !== "function") throw new AdmissionError("admission_config_invalid");
  return function handle({method, url, headers, body}) {
    if (url !== INTAKE_PATH) return refuse(404,"not_found");
    if (method !== "POST") return refuse(405,"method_not_allowed");
    if (headers["content-type"] !== "application/json") return refuse(415,"unsupported_media");
    const ts = headers[TIMESTAMP_HEADER], sig = SIGNATURE_RE.exec(headers[SIGNATURE_HEADER] ?? "");
    const t = now();
    if (typeof ts !== "string" || !TIMESTAMP_RE.test(ts) || !sig || Math.abs(t - Number(ts)) > MAX_SKEW_SECONDS) return refuse(401,"unauthorized");
    const want = Buffer.from(intakeSignature(secret,ts,body).slice(3),"hex");
    if (!timingSafeEqual(want,Buffer.from(sig[1],"hex"))) return refuse(401,"unauthorized");
    let s;
    try {
      s = verifyEnvelope(body,keys);
      // Fixed facts only the real statement can satisfy; the adapter re-checks them against the live
      // ticket and controller scope at admission. Nothing the sender says is believed.
      if (s.ticket.id !== 30 || s.repo !== REPO || s.initiating_subject !== ownerSubject) throw new AdmissionError("admission_binding_mismatch");
      if (s.service.id !== SERVICE_ID || s.service.styx_subject !== SERVICE_STYX_SUBJECT ||
          s.service.grants.length !== REQUIRED_GRANTS.length || !s.service.grants.every((g,i) => g === REQUIRED_GRANTS[i]) ||
          s.service_authorized !== true) throw new AdmissionError("admission_service_denied");
      if (s.user_authorized !== true) throw new AdmissionError("admission_user_denied");
      if (t + DEFAULT_SKEW_SECONDS < s.issued_at) throw new AdmissionError("admission_not_yet_valid");
    } catch (e) {
      return refuse(422, e instanceof AdmissionError ? e.code : "admission_statement_invalid");
    }
    const entry = {ticketId:s.ticket.id,revision:s.ticket.ready_revision,textHash:s.ticket.text_hash,statementId:s.statement_id,expiresAt:s.expires_at,envelope:body};
    let outcome;
    try {
      // An identical re-delivery is acknowledged even after expiry; only new statements must be live.
      outcome = t >= s.expires_at ? (store.getAdmissionEnvelope(entry)?.equals(body) ? "duplicate" : "expired") : store.putAdmissionEnvelope(entry,t);
    } catch { return refuse(503,"store_unavailable"); }
    if (outcome === "stored") return reply(201,{status:"stored",statement_id:s.statement_id});
    if (outcome === "duplicate") return reply(200,{status:"duplicate",statement_id:s.statement_id});
    if (outcome === "expired") return refuse(422,"admission_expired");
    return refuse(409,"conflict");
  };
}

export function createIntakeServer(deps) {
  const handle = createIntake(deps);
  const send = (res,{status,body}) => { res.writeHead(status,{"content-type":"application/json","cache-control":"no-store"}); res.end(JSON.stringify(body)); };
  const server = createServer(async (req,res) => {
    try {
      const declared = req.headers["content-length"];
      if (declared !== undefined && Number(declared) > MAX_ENVELOPE_BYTES) return send(res,refuse(413,"too_large"));
      let size = 0; const chunks = [];
      for await (const chunk of req) { size += chunk.length; if (size > MAX_ENVELOPE_BYTES) return send(res,refuse(413,"too_large")); chunks.push(chunk); }
      send(res,handle({method:req.method,url:req.url,headers:req.headers,body:Buffer.concat(chunks)}));
    } catch { if (!res.headersSent) send(res,refuse(500,"refused")); }
  });
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.maxHeadersCount = 24;
  return server;
}

// Off unless SYMPHONY_ADMISSION_INTAKE_SECRET is set. Needs the same pinned keys and owner subject as
// the adapter. SYMPHONY_ADMISSION_INTAKE_PORT (default 8084) and _HOST (default "::", the Railway
// private network is IPv6). Never share a port with the public listener or other controller ports.
export function startAdmissionIntake({env=process.env, store, log=()=>{}, now}) {
  const secret = env.SYMPHONY_ADMISSION_INTAKE_SECRET;
  if (secret === undefined || secret === "") return {status:"disabled"};
  const port = /^[1-9][0-9]{3,4}$/.test(env.SYMPHONY_ADMISSION_INTAKE_PORT ?? "8084") ? Number(env.SYMPHONY_ADMISSION_INTAKE_PORT ?? "8084") : 0;
  const host = env.SYMPHONY_ADMISSION_INTAKE_HOST ?? "::";
  const reserved = new Set([8080,8081,8082,8083,Number(env.PORT)||0]);
  if (!SECRET_RE.test(secret) || port < 1024 || port > 65535 || reserved.has(port) || !["::","0.0.0.0","127.0.0.1","::1"].includes(host))
    return {status:"refused",code:"invalid_intake_config"};
  try {
    const {keys,ownerSubject} = admissionConfigFromEnv(env);
    const server = createIntakeServer({secret,keys,ownerSubject,store,...(now?{now}:{})});
    server.on("error",() => log("SESH_ADMISSION_INTAKE refused listen_failed"));
    server.listen(port,host);
    return {status:"enabled",server,port};
  } catch (e) {
    return {status:"refused",code:e instanceof AdmissionError ? e.code : "invalid_intake_config"};
  }
}
