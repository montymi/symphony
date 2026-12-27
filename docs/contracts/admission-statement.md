# Charon admission statement, `symphony.admission/1`

The Symphony verifier implements this contract. Hades owns proposal approval, signing and private delivery. Repository discovery is an explicit opt-in signed extension; both producer and verifier must support it before use. Nothing here independently enables dispatch.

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
| `scope` | `{files:[sorted paths], newFiles:[sorted paths]}`, with optional `readMode:"repository"` and, with it, `effect:"report"`: the per-ticket file scope the owner approved. `files` (existing paths to modify) has at least one path; `newFiles` (paths to create) may be empty; each list is sorted ascending by UTF-16 code unit order. Symphony takes its run scope from here, not from its environment. See "Scope rules" |
| `file_scope_hash` | 64 hex, SHA-256 (hex, no prefix) of `JSON.stringify({files:[...sorted],newFiles:[...sorted]})` (plus `readMode:"repository"` as the next key only when explicitly approved, then `effect:"report"` for a run that may only report), computed from `scope`, exactly as `dispatchOnce` computes it; must equal the hash recomputed from `scope` |
| `service` | `{id:"symphony", styx_subject:"404153149151043513", grants:["sesh.claim@1","sesh.release@1","sesh.submit@1","sesh.tickets@1"]}`, grants exactly this sorted list (`sesh.release@1` was added 2026-12-20, with its catalog pin, law line and policy digest `53adc8b0e8f8`; see claim-release.md) |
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
  For a verified repository discovery run at the exact base commit, Hades may also sign
  `worker_queries`, a nonempty sorted array of distinct names from the
  [worker read protocol](agent-context-tools.md). The receiving controller intersects that
  list with its live worker grants. Omitting the field authorizes no additional reads.
- `not_entitled`, `repo_not_visible`, `repo_not_indexed`: only `decision` and `source_verified`. These
  are the only decisions that may fall back to source inspection, and only with `source_verified:true`
  (scoped verification of the source at `base_commit` by Charon). They map to
  `user_not_entitled`, `repo_not_visible`, `repo_not_indexed`. With `source_verified:false` the run stops.
- `unknown`: only `decision` and `source_verified`. Always STOPS (`admission_ariadne_unknown`).
  Charon must emit `unknown` (or not sign at all) for any Ariadne or service-integration failure; it must
  never downgrade a failure into one of the negative decisions.

## Scope rules

Per-ticket scope is part of the signed statement; Symphony's environment carries no per-ticket value
(any `SYMPHONY_SCOPE_*` variable refuses startup with `invalid_scope_config`). The invariants are the
same in Symphony (`deploy/worker/scope-policy.mjs`) and Hades (the signer refuses to sign a scope that
breaks them):

- `repo` is exactly `montymi/sesh`; `base_commit` is the exact 40 hex SHA the scope was resolved at.
- At most 16 paths in total (`files` plus `newFiles`), at least one in `files`.
- Each path: relative, at most 512 bytes, `/`-separated segments, each segment matching
  `[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*` and not ending in `.` (so no dotfiles, `.`/`..`, wildcards, spaces, `\`, `%`,
  control or non-ASCII characters).
- No duplicates, including case-insensitive collisions; no path that is also a directory of another path.
- DENY list (checked first): any path segment equal (case-insensitively) to `.git`, `.github`, `.claude` or
  `.ssh`; a basename starting with `.env`, or equal to `.npmrc` or `.netrc`; a basename ending in `.pem` or
  `.key`. Lockfiles are not denied.
- `scope` has exactly the keys `files` and `newFiles`, both arrays of strings, both sorted, and optionally `readMode` whose only accepted value is `"repository"`. Absence preserves the legacy file-scoped read behavior and hash. `effect`, whose only accepted value is `"report"`, is allowed only with `readMode` and an empty `newFiles`; such a statement lets a run change nothing (`report-runs.md`).

Refusal codes: a missing `scope`, extra keys, wrong types or unsorted lists are `admission_statement_invalid`;
a scope that breaks a rule above, or whose recomputed hash differs from `file_scope_hash`, is
`admission_scope_invalid`.

## Three levels of context and authority

1. Hades first checks Ariadne visibility, then, when entitled, obtains real structural context via the separately authorized `ariadne.context` capability at the exact repository and commit. Its answer includes actual bounded results of the five graph reads, not just their names. The context service restricts the graph view to the intersection of the initiating user, trusted service and target repository. Required integration failure refuses admission; explicit unavailable cases retain the source-verification requirement.
2. When the owner explicitly approves repository discovery (`repository_discovery: true` on the Hades proposal), the signed scope carries `readMode:"repository"`. It permits bounded, metered directory enumeration and regular source reads from the exact repository and immutable base commit using the separate read credential. Denied paths, symlinks, submodules and repository escapes cannot be read. This mode is carried in the controller's durable broker grant; worker arguments and environment variables cannot enable it.
3. Edits and proposed new files remain confined to the exact signed `files` and `newFiles` lists. Discovery never widens those lists, and existing approval, claim, submission and merge boundaries remain in force.

Deploy the compatible Symphony verifier and pin the matching reviewed worker snapshot before issuing a discovery-enabled statement. Ariadne's structural capability must be deployed, registered and explicitly granted to the trusted reader before an entitled admission can be signed. Merging code does not create this live grant or authorize a ticket run.

The extension is backward compatible: legacy signed payloads and their canonical hashes are unchanged. For the extended scope the hashed bytes are exactly `JSON.stringify({files:[...sorted],newFiles:[...sorted],readMode:"repository"})`.

## Verifier checks, in order

size, strict envelope, `alg`, pinned `kid`, signature, canonical bytes, schema and exact keys, then:
scope rules and the `file_scope_hash` recomputation (above); ticket id/revision/text hash against the live
re-read ticket; `repo` and `base_commit` against the controller scope, which is itself taken from this
verified statement by the scope seam (read without consuming it: same checks except the replay burn);
`file_scope_hash` against a hash recomputed from the controller-resolved paths;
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

## Producer requirements

Hades/Charon: hold the Ed25519 signing key; on the owner's ready action (and only then) resolve the
user's Sesh and repo entitlement, Symphony's service grants, and the Ariadne decision, read
`ready_revision`/`text_hash` from Sesh, take the exact `base_commit` and file scope from the owner-approved
proposal (the owner approved these fields; they are signed into `scope`), check the scope rules above, then sign and deliver the file.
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
