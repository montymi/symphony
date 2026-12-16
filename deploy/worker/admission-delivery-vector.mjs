// TEST ONLY. Deterministic vector for the HMAC that authenticates admission statement delivery
// (docs/contracts/admission-delivery.md). The secret is derived from a public label and is worthless:
// never configure it. The Hades side keeps a byte-identical copy (checked by scripts/check_vector_copies.py).
//   node deploy/worker/admission-delivery-vector.mjs           # rewrite
//   node deploy/worker/admission-delivery-vector.mjs --check   # fail if the committed file differs
import {readFileSync,writeFileSync} from "node:fs";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {envelope,payload,hex,NOW} from "./admission-test-vectors.mjs";
import {intakeSignature,INTAKE_PATH,TIMESTAMP_HEADER,SIGNATURE_HEADER,MAX_SKEW_SECONDS} from "./admission-intake.mjs";

export const DELIVERY_SECRET = hex("symphony-admission-delivery-test-secret");
export function generate() {
  const body = envelope(payload());
  const sig = (ts,b=body) => intakeSignature(DELIVERY_SECRET,ts,Buffer.from(b,"utf8"));
  const c = (name,timestamp,signature,expect,b=body) => ({name,timestamp:String(timestamp),signature,body:b,expect});
  const tampered = body.replace('"alg":"Ed25519"','"alg":"Ed25519" ');
  return {
    description:"HMAC-SHA256 delivery authentication vector for symphony.admission/1 statements. TEST SECRET ONLY.",
    method:"POST", path:INTAKE_PATH, content_type:"application/json",
    timestamp_header:TIMESTAMP_HEADER, signature_header:SIGNATURE_HEADER,
    canonical:"signature = 'v1=' + lowercase_hex(HMAC_SHA256(key = the 32 bytes the 64-hex secret encodes, message = ASCII(timestamp) || '.' || raw body bytes)); timestamp = epoch seconds, decimal, no sign or leading zero",
    max_skew_seconds:MAX_SKEW_SECONDS, now:NOW, secret_hex:DELIVERY_SECRET,
    cases:[
      c("valid",NOW,sig(NOW),"authentic"),
      c("oldest_accepted",NOW-MAX_SKEW_SECONDS,sig(NOW-MAX_SKEW_SECONDS),"authentic"),
      c("newest_accepted",NOW+MAX_SKEW_SECONDS,sig(NOW+MAX_SKEW_SECONDS),"authentic"),
      c("too_old",NOW-MAX_SKEW_SECONDS-1,sig(NOW-MAX_SKEW_SECONDS-1),"unauthorized"),
      c("too_new",NOW+MAX_SKEW_SECONDS+1,sig(NOW+MAX_SKEW_SECONDS+1),"unauthorized"),
      c("body_changed_after_signing",NOW,sig(NOW),"unauthorized",tampered),
      c("timestamp_not_signed",NOW,sig(NOW-1),"unauthorized"),
      c("uppercase_hex_refused",NOW,sig(NOW).toUpperCase().replace("V1=","v1="),"unauthorized"),
      c("unversioned_refused",NOW,sig(NOW).slice(3),"unauthorized")
    ]
  };
}
export const DELIVERY_VECTOR_PATH = resolve(dirname(fileURLToPath(import.meta.url)),"../../docs/contracts/admission-delivery-vector.json");
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = JSON.stringify(generate(),null,2)+"\n";
  if (process.argv.includes("--check")) {
    if (readFileSync(DELIVERY_VECTOR_PATH,"utf8") !== out) { console.error("admission delivery vector out of date"); process.exit(1); }
  } else writeFileSync(DELIVERY_VECTOR_PATH,out);
}
