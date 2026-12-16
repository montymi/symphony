# Charon admission statement, `symphony.admission/1`

Status: the Symphony VERIFIER is implemented (`deploy/worker/admission-statement.mjs`,
`admission-adapter.mjs`). The PRODUCER does not exist. Charon/Hades does not sign these statements
yet, and Sesh does not yet trigger signing when the owner marks ticket #30 ready. Until both are
built and a key is pinned, the `admit` seam keeps refusing with `admission_not_configured`.
Nothing here enables dispatch.

## Trust model

At the moment the owner marks ticket #30 ready, Charon signs one statement. Symphony trusts only that
signature, checked against operator-pinned public keys. It trusts nothing asserted by the ticket
text, the worker, or the poller. Every bound field is compared with the controller's own live
re-read of the ticket and its own scope resolution. A statement is single use.

## Envelope (the file Charon writes)

A single UTF-8 JSON object, at most 65536 bytes, exactly these keys (anything else is refused, as are
duplicate keys, `null`, floats, negative numbers and nesting deeper than 6):

```json
{"alg":"Ed25519","kid":"<kid>","payload":"<base64url, no padding>","sig":"<base64url, no padding, 64 bytes>"}
```

`payload` decodes to the canonical JSON bytes of the statement (at most 32768 bytes).

## Signing input

```
signing_input = ASCII("symphony.admission/1") || 0x0A || payload_bytes
sig           = Ed25519(private_key, signing_input)      (RFC 8032, pure Ed25519, no prehash)
```

The domain prefix prevents reuse of a signature made for any other Charon purpose. The verifier checks
the signature over the exact decoded payload bytes BEFORE interpreting the payload, then requires that
re-canonicalizing the parsed payload reproduces those bytes exactly.

## Canonical JSON

Object keys sorted by UTF-16 code unit order, no insignificant whitespace, strings escaped by
only: `\"` `\\` `\b` `\t` `\n` `\f` `\r` and `\u00xx` (lowercase hex) for the other control characters
below 0x20; every other character is emitted raw as UTF-8 (including `/`, U+007F, U+2028). Lone
surrogates are refused. Numbers are non-negative integers up to 2^53-1 without sign, fraction or
exponent. Only strings, integers, booleans, arrays and objects are allowed.

## Payload fields (all required, none optional, no extras)

| field | rule |
| --- | --- |
| `type` | `"symphony.admission/1"` |
| `statement_id` | 32 lowercase hex, unique random nonce (128 bits) |
| `issuer` | `"charon"` |
| `audience` | `"symphony"` |
| `initiating_subject` | the owner who marked the ticket ready (Styx subject id), 1..200 chars; must equal the operator-pinned `SYMPHONY_ADMISSION_OWNER_SUBJECT` |
| `ticket` | `{id:30, ready_revision:int>=1, text_hash:"sha256:<64hex>"}` approved revision and text hash |
| `repo` | `"montymi/sesh"` |
| `base_commit` | exact 40 hex commit SHA |
| `file_scope_hash` | 64 hex, SHA-256 (hex, no prefix) of `JSON.stringify({files:[...sorted],newFiles:[...sorted]})`, max 16 safe paths in total, exactly as `dispatchOnce` computes it |
| `service` | `{id:"symphony", styx_subject:"404153149151043513", grants:["sesh.claim@1","sesh.submit@1","sesh.tickets@1"]}`, grants exactly this sorted list |
| `user_authorized` | `true` only if the initiating user is entitled to Sesh and `montymi/sesh` now |
| `service_authorized` | `true` only if Symphony's grants cover this exact repo, commit and file scope now |
| `ariadne` | decision object, below |
| `issued_at`, `expires_at` | epoch seconds; `0 < expires_at - issued_at <= 1800` |

`ariadne.decision` is one of:

- `entitled`: also requires `source_verified` (bool), `snapshot` (1..128 chars), `as_of` (40 hex),
  `queries` exactly `["connections","decisions","neighbors","query","repos"]` and `context`
  (1..12000 bytes, the verified graph context handed to the worker). Becomes Ariadne
  `status:"available"`. A stale `as_of` is accepted by the verifier only as input to
  `checkAdmission`, which requires `source_verified:true` in that case (unchanged strictness).
- `not_entitled`, `repo_not_visible`, `repo_not_indexed`: only `decision` and `source_verified`. These
  are the only decisions that may fall back to source inspection, and only with `source_verified:true`
  (scoped verification of the source at `base_commit` by Charon). They map to
  `user_not_entitled`, `repo_not_visible`, `repo_not_indexed`. With `source_verified:false` the run stops.
- `unknown`: only `decision` and `source_verified`. Always STOPS (`admission_ariadne_unknown`).
  Charon must emit `unknown` (or not sign at all) for any Ariadne or service-integration failure; it must
  never downgrade a failure into one of the negative decisions.

## Verifier checks, in order

size, strict envelope, `alg`, pinned `kid`, signature, canonical bytes, schema and exact keys, then:
ticket id/revision/text hash against the live re-read ticket; `repo` and `base_commit` against the
controller scope; `file_scope_hash` against a hash recomputed from the controller-resolved paths;
`initiating_subject`; service id, Styx subject and exact grants; `service_authorized`,
`user_authorized`; `issued_at <= now + 30s` and `now < expires_at`; Ariadne mapping; and last,
persisted single-use consumption of `statement_id` in the run store (`admission_statements`, SQLite).
Only a fully verified statement burns its id. Refusals return stable `admission_*` codes with no detail.
Because the id is consumed at admission, a restart recovery that re-admits needs a fresh statement.

## Key handling

Pinned only from operator configuration: `SYMPHONY_ADMISSION_KEYS_FILE` (absolute path) or
`SYMPHONY_ADMISSION_KEYS` (inline), one document `{"keys":[{"kid":"<[a-z0-9._-]{1,64}>","public_key":"<base64url raw 32-byte Ed25519>"}]}`,
1..4 keys, no extra fields. Also required: `SYMPHONY_ADMISSION_OWNER_SUBJECT` and
`SYMPHONY_ADMISSION_STATEMENT_DIR` (absolute). Any missing or malformed value leaves the seam
unconfigured. Keys never come from a statement and are never fetched from the network; no signed
key document is defined or accepted. Rotation: pin the new kid next to the old one, switch Charon's
signing kid, then remove the old kid after at least 30 minutes (the maximum statement TTL). The
private key lives only with Charon/Hades.

## Statement source

`fetchStatement({ticketId,revision,textHash})` is a private function interface. The implemented source
reads `<STATEMENT_DIR>/admission-30-<revision>-<64hex of text_hash>.json`, opened with
`O_NOFOLLOW`, regular file, single link, not group/other writable, in a directory not group/other
writable, at most 65536 bytes. The name is derived only from the live re-verified binding. There is
no public endpoint. The private, HMAC-authenticated intake is the other `fetchStatement`
implementation (statements stored in the run store): `docs/contracts/admission-delivery.md`. Charon should write via atomic rename and mode 0600.

## What the producer side must implement (not built)

Hades/Charon: hold the Ed25519 signing key; on the owner's ready action (and only then) resolve the
user's Sesh and repo entitlement, Symphony's service grants, and the Ariadne decision, read
`ready_revision`/`text_hash` from Sesh, receive the exact `base_commit` and file scope hash from the
operator-owned scope resolution (which is itself an unbuilt seam), then sign and deliver the file.
Sesh: expose the approved `ready_revision` and `text_hash` and call Charon on the ready transition.
Statement lifetime must be at most 30 minutes, so the scope and entitlement are fresh.

## Test vectors

`docs/contracts/admission-vectors.json` is generated by `node deploy/worker/admission-test-vectors.mjs`
(`--check` verifies it is current). It uses deterministic TEST keys derived from public labels
(never pin them), signs deterministically, and lists envelopes with the expected outcome
(`allow` or a refusal code) for the pinned keys, `now`, binding, scope and owner subject it states.
The Hades side can reproduce the valid envelope byte for byte with the same canonical bytes and key
seed derivation, `seed = SHA-256("symphony-admission-test-key:" + kid)`. Replay is stateful and not
in the vectors.
