# Approval and execution evidence

The existing authorized run-detail response includes an `authority` object. It
connects the historical Sesh work snapshot, its recorded approval method, the
claim and run, the approved file scope, and the durable delivery state. Writing
runs retain admission context and candidate validation; read-only reports have
their own approval and report-delivery evidence. This is a read-only projection of existing records.
It creates no permission, signed certificate, new approval or execution.

## Read surface

`GET /ui/api/runs/<run>` builds the projection only after the existing controller
bearer and run-visibility checks. The browser gateway and the existing DQL
`run <run>` sentence return that same authorized detail response. There is no new
route, language verb, role, service grant or public export endpoint.

The existing shared/per-initiator mode still determines who can read the run.
An unavailable projection does not hide the run's other operational evidence.
Neither requesting the projection nor copying its JSON restarts a run, refreshes
an admission, changes an approval or calls a remote service.

## Version 1 shape

Every response has `version: 1`, `basis: "historical_records"`, an overall
`status`, and these six sections:

| Section | Recorded fields | Source and meaning |
| --- | --- | --- |
| `approval` | `ticketId`, `revision`, `textHash`, `recordedAt`, `method`, optional `evidenceDigest` | The Sesh snapshot accepted before claim. A persisted `authorization: "sesh_owner_ready"` marker identifies that method only with report effect and repository read mode. Its context digest belongs to approval, not Hades admission. Legacy methods remain `unrecorded`; no approver identity is returned. |
| `admission` | `evidenceDigest`, `signatureProfile`, or `reason` | Legacy `preclaims.admission_digest` records mapped admission context and scope, with signature profile `unrecorded`. Sesh owner-ready reports instead return `status: "not_required", reason: "sesh_owner_ready_report"`. |
| `claim` | `id`, `run`, `repo`, `base`, `expiresAt` | The persisted run's claim identity, repository, base commit and original lease. `id` is an integer. The lease is historical and is not renewed by a read. |
| `scope` | `hash`, `readMode`, optional integer `files` and `newFiles` | The preclaim's file-scope digest, compared with the digest recomputed from the delivery intent. Counts appear only when the intent is available. Paths are never returned. |
| `validation` | `id`, `base`, `baseTree`, `head`, `tree` | The bounded existing validation projection, matched to the run and, when present, the delivery intent's exact candidate identities. |
| `delivery` | optional `pr` or `kind: "report"`, `updatedAt` | PR delivery is `writing`, `pr_recorded` or `submitted`. Report delivery is `pending`, `accepted` or `refused`, read from metadata-only `run_reports` columns. No report words are read or returned. This is separate from older trace outcomes. |

Approval uses `status: "recorded"`; admission is `recorded` for legacy evidence
and `not_required` for Sesh owner-ready reports. The claim section also uses
`recorded`. Scope uses `recorded` when only one scope record exists and
`matched` when the preclaim and delivery-intent digests agree. `readMode` is
`scoped` when repository discovery was not requested, or `repository` when it
was. It describes the recorded mode; the file counts always describe the
explicit file scope and do not limit repository discovery.

Validation preserves the existing `passed`, `failed`, `incomplete`,
`unrecorded` and `unavailable` vocabulary. Report runs instead return
`status: "not_required", reason: "read_only_report"`: no code candidate is
created or validated. Other absent sections contain only
`{ "status": "unrecorded" }`.

The overall status has these meanings:

- `matched`: all six records are present, the recorded identity and scope
  bindings agree, the historical candidate validation passed and delivery was
  submitted. This is a match between stored operational records, not a claim
  that every fact in the authorization chain is independently provable.
- `reported`: the report preclaim and run bindings agree and the durable report
  row records Sesh acceptance. Read-only validation is not required. The scope
  digest is retained, not independently reconstructed from a PR intent, so the
  viewer says "Report delivery recorded", not "Recorded scope matches". A
  legacy Hades-backed report retains its recorded admission and signature gap.
- `partial`: available records agree, but at least one required record or final
  stage is missing. Available bounded facts remain visible.
- `inconsistent`: a record is malformed or recorded bindings disagree. All six
  sections are `unavailable`, so questionable identifiers cannot appear as a
  continuous chain.
- `unavailable`: a read failed or the existing validation projection could not
  supply usable evidence. All six sections are `unavailable`; exception text is
  never returned.

## What the match establishes

The projection compares the ticket and revision, repository and base commit,
claim ID, approved-text hash, original expiry, and the canonical file-scope hash
where those bindings exist. Candidate validation must name the same base tree,
head and candidate tree as the delivery intent. A submitted PR address must
belong to that recorded repository. A delivery intent must belong to a delivery
row, and delivery requires a stopped run. These are functional consistency
checks of historical records, not another execution-time policy evaluator.

A report row must belong to the same stopped run and have a valid delivery
state and timestamp. Report approval cannot coexist with PR intent, PR delivery
or candidate-validation records. A Sesh owner-ready marker on a writing or
non-repository scope is inconsistent. A report without its preclaim can still
show delivery metadata, but the overall evidence remains partial and the
approval/admission facts stay unrecorded.

The projection deliberately avoids current repository and validator policy. A
policy change does not rewrite the meaning of a historical record. A previous
trace outcome can report a failed delivery attempt while the durable delivery
row now records a successful submission; the two have distinct meanings.

## Retained gaps and disclosure limits

`admission_digest` is **not** a signature, signed-envelope digest, admission
certificate or CryptoKit receipt. Preclaims do not retain a trustworthy
signature-profile field, signatory ownership assertion, passkey ceremony or
authentication assurance level. The projection reports these facts as
unrecorded and does not infer them from a successful run. A future signing
receipt correlation needs its own persisted, versioned contract before this
view can report it. On Sesh owner-ready reports this legacy database column
contains approval context, not a Hades admission. Recognizing that recorded
method does not establish a passkey ceremony or current permission.

The projector reads no admission envelope, private run-owner identity, model
trace, report text or remote service. Its allowlisted output includes no nonce, bearer,
subject, issuer, approved text, instructions, prompt, source, path, raw context,
payload, commit message or PR body. It retains only bounded identifiers,
digests, counts and statuses already linked to a visible run.

A match asserts neither current access nor the PR's current remote head,
review, merge or deployment state. It does not establish that a person approved
with a passkey, that the agent owns a signing key, or that the run used hybrid
or post-quantum authentication.

## Functional verification

The local integration fixture in `authority-evidence.test.mjs` invokes the real
`dispatchOnce`, `executeApproved` and SQLite store lifecycle, including the
preclaim, scoped broker read, validation receipt, delivery intent and confirmed
submission. Remote Sesh/admission, sandbox/agent, validation and GitHub edges
are deterministic fixtures. It is not a live cross-service or agent acceptance
run.

The report fixture invokes the real `dispatchReport`, `executeReport` and
SQLite lifecycle, including the owner-ready preclaim, read-only broker grant,
worker cleanup, pending report, and accepted or refused delivery. It verifies
that the projection uses the metadata-only report accessor and never reads the
report's words. Remote service and model edges remain deterministic fixtures.

Other fixture cases cover missing records, inconsistent identities, explicit
repository discovery, policy-independent historical reads, bounded disclosure,
and durable delivery after an older failure event. The API tests preserve the
existing visibility boundary and show that a failed projection leaves the run
and validation response available.
