# Railway bootstrap

Domain: https://symphony.montymi.com. Railway routes port 8080 (PORT defaults to 8080). GET /healthz returns only a static bootstrap status. All other requests are 404. The public listener does not run the Symphony scheduler, expose its Phoenix dashboard or accept credentials. Docker build compiles and runs the focused Sesh adapter tests before publishing the image.

Configure Railway with root directory /, Dockerfile /Dockerfile, healthcheck /healthz, one replica. No secrets are needed at this stage. The temporary token-based adapter is not exercised by the health listener. Do not attach a human token.

Next: owner admits the symphony machine principal via Hades using a public key; private key remains a sealed service secret. Grant only sesh.tickets and required Ariadne reads, and share the Sesh session as viewer initially. Use the Charon service-principals contract and JWT-profile renewal; then verify live read access. Do not grant writes or launch workers before atomic revision-bound claim and isolation are validated. The public health endpoint is not a Styx capability surface; app-facing endpoints must be guarded and registered separately before use.

Build verification: Railway build runs the focused adapter tests; full upstream tests and authenticated live integration remain separate gates.

## Admission statement intake (private, optional)

Hades (a separate Railway service, no shared volume) delivers Charon-signed `symphony.admission/1` statements here over the Railway private network when both services share a project, otherwise over HTTPS (below). Contract, HMAC form and test vector: `docs/contracts/admission-delivery.md`. It does not enable dispatch.

Variables on the Symphony service (set values in Railway; never commit them):

- `SYMPHONY_ADMISSION_INTAKE_SECRET`: 64 lowercase hex, generated for this purpose and shared only with Hades (`CHARON_ADMISSION_DELIVER_SECRET`). Unset: no intake listener. Do not set `SYMPHONY_ADMISSION_STATEMENT_DIR` together with it.
- `SYMPHONY_ADMISSION_KEYS` (or `_KEYS_FILE`) and `SYMPHONY_ADMISSION_OWNER_SUBJECT`: the pinned Hades admission public key (logged by Hades at start as `hades_admission_key`) and the owner's subject. Required.
- Optional `SYMPHONY_ADMISSION_INTAKE_PORT` (default 8084) and `SYMPHONY_ADMISSION_INTAKE_HOST` (default `::`).

Same Railway project: Hades sets `CHARON_ADMISSION_DELIVER_URL=http://<symphony service name>.railway.internal:8084/internal/v1/admission-statements`. Different project (Hades is in `charon`, Symphony in `symphony`, and a private network does not cross projects): Hades sets `CHARON_ADMISSION_DELIVER_URL=https://symphony.montymi.com/internal/v1/admission-statements`. The public listener on 8080 then forwards exactly that one path (POST only, `application/json`, at most 64 KiB, the timestamp and signature headers) to the intake on 127.0.0.1:8084, and answers what the intake answers. It authenticates nothing itself: the intake checks the HMAC and then the statement's own Ed25519 signature against the pinned keys. Add no TCP proxy for port 8084; the rest of the public domain stays `/healthz`, the identity document and the broker routes. Startup prints `SESH_ADMISSION_INTAKE disabled|enabled|refused <code>`.

## Why a dispatch failed

Read-only `Symphony-Report/1` tickets use the configured owner's Sesh ready approval,
without Hades admission. Set `SYMPHONY_REPORT_OWNER_SUBJECT`, or retain
`SYMPHONY_ADMISSION_OWNER_SUBJECT` as its fallback. Missing owner approval, changed
plans or a disabled report runtime refuse before claim. Reports read pinned source
without Ariadne graph tools; writing runs still require all admission and validation
seams. See [report runs](../docs/contracts/report-runs.md).

The worker's stderr is discarded on purpose, so a failed run says why by a fixed, secret-free code in the service log: `SESH_DISPATCH failed <code> lock_retained`.

| Code | Meaning |
|---|---|
| `worker_config_invalid` | the launch configuration was not one the worker accepts |
| `worker_envelope_invalid` | the launch envelope was oversized or not JSON |
| `worker_import_failed` | a Python package the worker needs did not load (the snapshot) |
| `worker_broker_refused` | the broker answered with a 4xx (credential, budget, scope or a rejected request) |
| `worker_broker_error` | the broker or the model provider answered with a 5xx |
| `worker_broker_unreachable` | the worker could not reach the broker, or it timed out |
| `worker_tool_refused` | the agent asked for a file outside its scope, or one it had not read |
| `worker_scope_needed` | the agent called `request_scope`: the task needs a file that was not approved. The paths and reason are on that call in the run's `model.response` event. Approve a new admission with those files to continue. The claim is given back as `worker_tool_refused` |
| `worker_patch_budget` | the proposed edits and new files outgrew the 1,000,000 byte result budget (counted as the serialized result, escaping included, because that is what crosses the sandbox wrapper; see docs/contracts/run-envelope.md), or there were more than 200 edits. Any refusal for the budget fails the run with this code even if the agent then ends its turn normally, so a partial proposal is never validated or delivered. Every tool reply reports the bytes used |
| `worker_agent_failed` | the agent stopped without a result (for example its step limit) |
| `worker_result_too_large` | the result outgrew the size limit |
| `worker_failed` | any other non-zero exit; `dispatch_failed` means the failure was before or after the worker |
| `validation_refused` | the trusted validator refused the candidate: any `validation_*` code, such as a failed check, a timeout or an output limit. The run's outcome keeps the exact code |

The lock stays held after an unresolved failure (`lock_retained`). If the claim cannot be given back, the owner
recovers it with `recover ticket #<id> revision <n>` once its lease expires. Recovering a Sesh claim alone does not
prove that its sandbox stopped or that a PR write did not happen; controller recovery checks those separately.

**Giving a claim back.** When the policy's `service.grants` lists `sesh.release@1` (docs/contracts/claim-release.md), a run that fails after its claim, with nothing outside the sandbox having happened (no run, or a stopped run and no PR write begun), gives the claim back to Sesh and frees the lock; the log then reads `SESH_DISPATCH failed <code> claim_released`, and the owner can approve a new revision at once instead of waiting out the lease. A release Sesh does not confirm, a recovered run, or a run that began a PR write keeps the lock as above. Without that grant in the policy nothing changes. The grant set is compared for equality by Hades and by Symphony, so adding it is a coordinated change on both sides (see the contract's rollout order).

### Reconciling a retained dispatch lock

On boot, the controller snapshots orphaned runs before accepting work and asks the provider to stop runs left
`starting`, `running` or `stopping`. Dispatch waits for this stop sweep. It then reconciles the exact retained
ticket/revision, including runs already marked `stopped`. A failed Sesh read during startup is retried on the next
valid dispatch notification. Finished failures can also be reconciled without restarting; an active dispatch,
including its validation and PR work after sandbox stop, cannot be recovered by its own controller.

The controller requires all of the following before freeing the slot:

- The durable preclaim matches the run's repository and commit. No run, or a `reserved` run before any provider
  request, proves no sandbox was started; any other run must be `stopped` after provider confirmation.
- No delivery row exists. A delivery is handled by the separate exact-receipt reconciliation below.
- A fresh authoritative Sesh read proves the old revision is fenced: the ticket is `open` at that revision or a
  later one, or its ready revision has advanced. A `ready` ticket at the same revision is insufficient: an
  interrupted claim request might still commit. Same-revision `review` or `done` also needs manual investigation.
- Alternatively, for a same-revision `doing` ticket with the same text hash, the configured `sesh.release@1` grant
  and the stored claim id/hash/nonce allow the controller to give back that exact claim. Only a confirmed reply
  permits lock release. A missing receipt, refused release or lost response keeps the slot for another attempt.

The final SQLite transaction rechecks the complete lock identity, run state and delivery ledger. It retires a
never-started `reserved` run and deletes only that lock. A late response cannot clear a replacement or unrelated
lock. Preclaims, claim ids, run history and delivery receipts remain intact. Recovery is idempotent and never
claims, submits, creates a worker or writes a PR. The next ticket still needs its own current approval and signed
admission. No public recovery endpoint or automatic approval is added.

Recovery logs `SESH_LOCK released|retained t<id> r<revision> <code>`. These fixed codes survive the service log filter;
ticket text, nonces, credentials and provider error messages are never logged.

| Retained code | Evidence still needed |
|---|---|
| `sandbox_stop_unconfirmed` | Provider-confirmed stop; repair provider access and restart to retry the stop sweep |
| `delivery_intent_missing`, `delivery_recovery_unconfigured` | Legacy delivery needs owner review, or runtime configuration |
| `preclaim_missing`, `run_binding_mismatch` | Investigate the missing or inconsistent durable claim binding |
| `sesh_unavailable`, `sesh_binding_mismatch` | A successful, correctly bound live Sesh read |
| `claim_unresolved`, `claim_receipt_missing` | Owner recovery of the old claim, or its exact durable receipt |
| `claim_release_not_granted` | Owner recovery, or the separately approved claim-release contract rollout |
| `claim_release_unconfirmed` | Confirmation of the exact claim release; retry is safe after a lost response |
| `local_evidence_changed` | A fresh reconciliation; the lock or local safety evidence changed during the read |

For an isolated recovery check, run `node deploy/worker/reconcile.test.mjs` and
`node deploy/worker/dispatch-bridge.test.mjs`. These use temporary SQLite stores and fake provider/Sesh adapters to
interrupt after claim and sandbox stop, reopen the store, and prove the next independently approved ticket can
run while uncertain writes and unrelated locks stay protected. They do not recover any production ticket.

### Recovering an interrupted PR delivery

After the worker has stopped and the trusted validator accepts its proposal, the controller saves a delivery
plan in the private SQLite store before any GitHub mutation. It binds the run, claim, ticket revision/hash,
repository, original admitted file scope, branch, default base, tree and exact expected head commit. Explicit
author/committer/date and Git object serialization make that head known in advance. The pending source payload
is limited to 4 MiB per run and discarded when the verified PR receipt is saved; identity metadata remains.

On boot and before a later dispatch, recovery handles this delivery before ordinary claim/lock release. The
sandbox must be confirmed stopped, the original preclaim must match, and a fresh Sesh read must still show the
same approved revision/hash in `doing` or `review`. A live dispatch cannot recover itself. Recovery uses the
original claim nonce; it never starts a worker, repeats validation, consumes another admission or claims again.

While that original claim is fresh and Sesh is `doing`, missing Git objects and the unique branch may be created
from the saved plan. An existing branch must point at the exact planned head; recovery never updates or force
pushes it. The head's tree and single parent must match. Recovery searches all PR states for this branch/base and
adopts only one open PR with the exact repository, branch, base SHA, head SHA and full controller marker/body.
Base/head drift, closed/foreign PRs or multiple results keep the lock for owner review.

Before the first PR POST, a SQLite compare-and-set records that creation was attempted. A lost response can be
recovered by reading the matching PR. If that attempt has no visible result, recovery retains the lock: an empty
read cannot prove the first request will not still commit, so it never sends a second PR creation request. New
PRs are drafts. No automatic merge or approval is added.

Once GitHub is verified, recovery saves the PR receipt and retries only the original Sesh `submit`. Sesh checks
the claiming service, current editor membership, revision/hash/nonce and PR, and an exact `review` replay is
idempotent even after expiry. A `doing` claim too close to expiry cannot advance. A `review` ticket allows only
verification of an existing PR, never creation. Only confirmed submission and a final SQLite check of the exact
lock identity, stopped runs and submitted receipt release the queue. A lost Sesh reply remains recoverable.

Logs use `SESH_DELIVERY released|retained t<id> r<revision> <code>` without source content, nonces or credentials.

A recovery that completes delivery records `delivery.recovered` with the PR in the run trace, so the timeline does not end on the failure that interrupted it. Pull requests are read with the write credential, so the read credential only needs `contents:read`; the write credential needs `contents:write` and `pull_requests:write`.
`delivery_pr_unknown`, `delivery_pr_ambiguous`, `delivery_*_mismatch` and `delivery_base_changed` need owner review.
After pushing to an existing draft, delivery waits a few seconds for GitHub to show the new head on the
pull request. A delivery that still fails is retried while its claim is fresh.
A ticket the owner has since marked `done`, at the same revision and text, frees the slot once its claim
has expired (`delivery_ticket_closed`): GitHub is not read or written and the delivery journal is kept.
`delivery_claim_expired` needs owner reconciliation; `delivery_github_unavailable` and `delivery_unconfirmed`
retain the journal for another verification attempt. Old delivery rows without a plan stay manual; their
identity is never guessed from a branch name. Do not delete a delivery/lock or reset the attempt marker to retry.

These delivery records prove operational identity only. The check receipts below add test evidence; neither is
independent release certification or Hades admission authority (#72). They do not enable production promotion.
Tests: `node --test deploy/worker/delivery-recovery.test.mjs deploy/worker/git-objects.test.mjs`.
## Resuming a model call

The worker assigns each model invocation a random 32-hex `symphony_call_id`. Its first authenticated POST to
the existing run-bound chat endpoint includes that id with the normal chat request. The broker commits the
normalized request fingerprint, queued call and call/unit reservation together, then promptly answers 202 with
the id, state and the run's deadline (the existing 30-second lease reserve applies). No upstream credential,
new public endpoint or new grant is involved.

The worker reconnects with the same id after a lost acknowledgement. Once acknowledged, it polls that same
POST endpoint with only `{"symphony_call_id":"<id>","symphony_poll":true}`. Polling cannot create a call or
consume more budget. A duplicate submission with the same normalized request returns the existing state or
completion; reuse with another request returns `call_conflict` (409). Results are committed before being returned
to any poll. A compare-and-set dispatch intent and the existing spend/settlement ledger ensure one upstream
dispatch and one settlement for that call, even when several connections submit or poll it.

The worker transport owns reconnects; model SDK retries are disabled so they cannot invent a fresh call id.
It retries lost connections and proxy failures using the existing id, with a local time ceiling and the broker's
run deadline. Hard refusals, revoked grants, fenced/stopped runs and expired deadlines stop access. Existing
clients that omit the call id retain the synchronous API; their calls are not resumable. Empty model replies that
are explicitly asked again remain separate, metered invocations with different conversations and ids.

On broker startup, calls left after dispatch intent become `unknown`; they are never automatically resent.
Queued calls can be dispatched on a valid reconnect because they have no prior dispatch intent. Completed
results survive a broker-store reopen while the same run remains authorized. The full controller's orphan-stop
sweep still fences old workers on restart; it does not resume an agent or override claim/approval policy.

An upstream transport error, lost result during a controller crash, or ambiguous provider response returns
`upstream_outcome_unknown` (409). Its outstanding reservation is held conservatively. The current provider has
no verified request-status/idempotency contract, so Symphony cannot promise to recover an upstream result that
the controller itself lost; the safe outcome is no resend and explicit uncertainty. An explicit upstream 4xx or
local spend refusal is stored as a terminal refusal (422). No inference request changes the repository write scope.

Call payloads and results use the private controller store, capped at 16 MiB per run and 1 MiB per result.
Requests are removed on completion, refusal or uncertainty. Stopping/fencing a run purges prompt/result
contents; store open and new registrations also purge expired payloads. The fingerprint and terminal identity remain, preventing a stale retry from becoming
another dispatch. This does not expose call content through the run viewer.

Checks: `node --test deploy/worker/model-calls.test.mjs` covers socket loss, duplicate/conflicting submissions,
restart, budget settlement, refusal, deadline, scope and storage limits. In the pinned worker environment,
`python -m unittest test_resumable_transport test_https_loop` also exercises the real Python agent over TLS,
deliberately drops a call acknowledgement, and checks exactly three upstream calls and three settlements for
three distinct model invocations. These checks use scripted upstream responses and never re-run production #30.

### Validation receipts for review

PR delivery now requires an immutable validation receipt in SQLite. The runtime first prepares the exact Git
tree/head using read-only GitHub operations. The trusted validator checks the base commit/tree, runs every
operator-profile check on that base, clears generated base artifacts, applies the proposal, and verifies the
candidate tree. It constructs and checks the exact planned commit locally, checks it out, and repeats every
configured check on that candidate head. Tracked source must remain unchanged before/after each check. Candidate
checks cannot reuse generated base artifacts; dependency installation, where configured, runs on both commits.

The receipt binds run, repository, ticket revision, base SHA/tree, candidate tree/head, the exact configured
profile digest, and bounded timestamps. Each check records its operator name, base/candidate target, actual
commit/tree, outcome and duration. Failed/unrun checks are persisted for diagnosis and block delivery. Test
stdout/stderr, command arguments, exception text, environment and credentials are excluded; unknown fields and
oversized receipts are refused. Successful evidence also requires confirmed validator sandbox cleanup.

The PR body contains the full receipt and its content digest under **Validation receipt**. Sesh's stored PR URL
links the review to that evidence; the local receipt also records `<PR URL>#validation-receipt`. The receipt is
persisted before GitHub writes. Immediately before Sesh submission the runtime verifies the exact live branch,
base, head, PR and receipt body again. Recovery requires that same receipt and today's identical check profile;
it never invents results for legacy runs or silently skips missing checks. Profile changes need owner review.
An expired `review` submit may confirm an existing exact receipt, never rerun or create work under an old claim.

All tickets, including #30, require every configured check on both exact commits. To prove the full Styx suite,
the operator profile must include the complete `python3 manage.py test styx` check; a different command or a
different SHA cannot stand in for it. A receipt for a disposable staging change does not certify #30's PR.
These are operational test records, not the independent operator-owned release evidence governed by #72.

## What the worker returns: edits, not files

The worker never returns a whole existing file. It reads files in its approved scope, then proposes **edits** (`path`, exact `old` text, `new` text) and, for approved new paths only, the complete text of a new file. Its result is `{run, repo, commit, edits, newFiles}`, at most 1,000,000 bytes (the sandbox wrapper refuses more than 1 MiB, the same bound the controller accepts after applying the edits; one new file is at most 256 KiB). The grant of model calls and reads for a run is the larger of the operator's setting and a floor computed from the signed scope (calls `40 + 20n`, reads `20 + 10n` for `n` paths), so a larger ticket gets a larger run; spend and the 30-minute lease are not scaled. See `docs/contracts/run-envelope.md`.

The trusted controller applies the edits to the pinned commit's real files, which it reads itself with the read token (`readSource` in `runtime-seam.mjs`, admitted existing files only). Each edit must name an admitted existing file and replace text that occurs exactly once in what the file currently is; anything else, or an edit to a path outside the scope, refuses the whole proposal before validation or any GitHub write. The result is the same complete-text map the validation step and the GitHub writer already take, bounded at 256 KiB per file and 1 MiB in all (`edits.mjs`). The older whole-file `replacements` result is still accepted, with its old 64 KiB limit.

A refused tool call (text that is absent or ambiguous, a file not yet read, a path outside the scope, a path the broker cannot read at the pinned commit, the result budget or a refused check start) is answered to the model as `Refused: <why>` so it can correct itself. Framework-level invalid tool names and arguments retain their own corrective messages and consume the same refusal budget. Before asking the model again, the worker stops if one refusal reason appeared in seven consecutive replies without new progress. Several calls refused for one reason count once per reply. A reply without that reason, a newly answered finding, a previously unseen net proposal state or a verified RED phase transition breaks its streak; successful reads and repeated or oscillating states do not. The result is still independently validated. The 101st refused tool call stops the worker immediately, even in a productive reply, and queued sibling calls may not execute after that stop. In report mode already recorded findings are retained when a run is cut short; a change run stops with `worker_tool_refused`.

Sizes on the model path, sized for a run that reads whole source files into the conversation and resends them with every call: a conversation up to 8 MiB (about 2M tokens; the model's window is over 5M) and 512 messages (`chat-contract.mjs`), a request body up to 10 MiB and a reply up to 1 MiB (broker and public proxy), a source file up to 256 KiB, 280 s for the model upstream and 295 s at the proxy, 290 s in the worker, and 220 agent steps. A sandbox lives as long as the claim lease allows, up to 40 minutes (`MAX_SANDBOX_MS`).

Operator limits: `SYMPHONY_RUNTIME_MAX_OUTPUT_TOKENS` is both what the broker grants and what the controller passes to the worker as its reply limit (1024 to 131072; a reply must be able to hold an edit or a new file, so use at least 8192). `SYMPHONY_RUNTIME_TOTAL_UNITS` must cover several calls, since each reserves its input bytes plus that output limit. `SYMPHONY_RUNTIME_SPEND_MICRODOLLARS` is the most one run can spend, whatever the other limits allow. `SYMPHONY_RUNTIME_REPORT_SPEND_MICRODOLLARS` (optional) is the same for a report run (`docs/contracts/report-runs.md`), never above it; unset it is half.

## Run trace

The broker records what each run's agent did, so a run can be read after (and, with the viewer, during) its work: per model call the model, how many messages and bytes were sent, only the messages added since the last call, and the reply (its text, its tool calls, finish reason, usage, latency); each file read; each provider failure; and the run's outcome. Proposed edits are kept as their old and new text. Every preview is clipped to 4 KiB, a run's trace holds at most 3000 events and 6 MiB (then one `trace.truncated` notice and nothing more), and events are pruned after 14 days when the store opens.

It lives in the run store on the volume and is as sensitive as the run: it holds clipped source and ticket text, never a credential. Recording is best effort and can never fail a call. Nothing reads it over the network yet; `traceEvents` and `listRuns` in `run-store.mjs` are what a viewer reads.

## What a run costs: reservation, settlement, and the usage ledger

Before each model call the broker **reserves** its worst-case cost against the run's spend limit (`SYMPHONY_RUNTIME_SPEND_MICRODOLLARS`): the whole conversation counted as input tokens plus the overhead, plus the full output limit. That is an upper bound, not a charge. When the provider answers, the call is **settled** to what its reported `usage` cost at the operator's tariff, each side rounded up and never below one microdollar, and the unused part of the reservation is credited back, **before** the answer goes to the worker, so its next call sees the credit.

For every run: *granted = remaining + the charge of each settled call + the full reservation of each call not settled*. A settled call is never charged more than it reserved. If the provider reports more than was reserved (an **overrun**) the excess is debited as far as the budget goes, the row says `overrun`, and the run's broker grant is revoked. A call settled to less than 10% of its reservation is charged 10%: a guard against this code misreading a report, not against a provider that misreports, which a ledger can only mirror.

A call with no usage report, an odd one (negative or fractional counts, a total that is not the sum, cached tokens beyond the prompt), or with settling off, keeps its whole reservation. So does a call that crashed between reserving and settling: nothing sweeps it, and it shows as held. Settling is on unless `SYMPHONY_SPEND_SETTLE=off`. `SYMPHONY_MARATHON_CACHED_INPUT_MICRODOLLARS_PER_MILLION` optionally prices cached prompt tokens (never above the input rate); without it they cost the full input rate.

`model_usage` holds one row per call, written in the transaction that settles it: model, `max_tokens`, conversation bytes, reserved, charged and refunded microdollars, how it settled and why, prompt, completion, total, cached and reasoning tokens as reported, finish reason, latency, the tool calls the reply made, and the conversation's bytes by role (how much of it was source files). It is the source of truth for money and tokens; the run trace holds content previews only, and a viewer joins the two by request id. `usageForRun` returns the rows and the run's totals, and the run list carries each run's charged and remaining spend.

## Releasing

[Zeus](../ops/zeus/README.md) can queue this operation for a separate operator on a trusted host. Installing Symphony does not start Zeus or authorize a release.

Railway follows `release`. Merging to `main` leaves the controller running. A restart during a run can cost the remaining 30-minute claim lease.

### See why a release is waiting

An admin can ask Symphony for `runs` through Styx or read the same authenticated `GET /ui/api/runs` response. The `release` object contains four booleans from one SQLite snapshot across all runs, independent of history pagination and visibility.

| Field | Meaning |
| --- | --- |
| `open_run` | A run is reserved, starting, running or stopping. |
| `dispatch_locked` | The controller owns the dispatch slot, including delivery or recovery after a run stops. |
| `draining` | This deployment has an unexpired release hold. |
| `idle` | All three blockers are absent. |

An absent `release` means unknown. The result is read-only and cannot reserve a release window. Players receive no global release status. Keep using the command to promote the commit.

### Promote one revision

From a checkout with GitHub CLI access and Railway SSH configured, run `make release` to attempt the current main once. To wait up to 20 minutes for a busy controller while pinning the reviewed revision, use

```sh
make release ARGS="--sha <full-40-character-main-sha> --wait 1200"
```

1. The command verifies branch ancestry, the exact GitHub checks including the three required build and test jobs, and Railway's current deployed SHA. On each retry it rechecks these and refuses if either branch moved. A failed read never means idle.
2. On the outgoing deployment the helper checks both tables and claims a hold in one SQLite write transaction. Dispatch and reservation use that same transaction boundary. A competing hold, any active run or any dispatch lock blocks the release. No ticket or dispatch lock is cleared.
3. The command rechecks the branches, fast-forwards `release` and waits up to 15 minutes for Railway to report `SUCCESS` on the pinned commit. Rerunning with an unchanged branch verifies the rollout again. Check the changed behavior on the live service separately.

**First rollout.** While the running commit predates `hold-release.mjs`, the command uses the previous read-only SQLite check over SSH. Keep the ready queue empty during this one rollout. A helper error on a newer version stops the command.

**Interrupted rollout.** A new deployment has its own ID and can take work immediately. The outgoing deployment's hold expires after 30 minutes, even if the push or build failed. If the command times out, inspect Railway before retrying. Cancel a stuck build before the hold expires to avoid a late restart interrupting a new run. Reserve `make release ARGS=--force-busy` for explicit operator recovery of a run already lost. It bypasses both the check and hold.

A manual Railway redeploy or a crash still ends a run in flight. Recovery then takes the lease (30 minutes), then `recover`, then a new `ready` and a new admission.

The viewer is part of the same image, so a UI change ships with the next release too. Splitting the viewer into its own service would put the controller's read API on Railway's private network instead of loopback, so it waits for a threat review of that edge.

## The run viewer

`https://symphony.montymi.com/ui` shows each run as it happens: the model calls and what they carried, the edits the agent proposed, and what each call cost (the usage ledger above). It is read-only: nothing it serves can start, stop, claim, edit or release anything.

The [quality evidence contract](../docs/contracts/quality-evidence.md) explains
approved source rows, exact candidate files, GitHub head checks and structured
review links. These read-only observations never authorize delivery.

Three parts, so that no browser ever holds a credential that reads runs:

| Part | Does |
|---|---|
| `deploy/viewer_gateway` (Python, authkit) | Signs viewers in through Styx (`BrowserSessions`, PKCE, no secret), requires this app's player or admin role, serves the page, and projects the verified subject, issuer and app admin role to the controller with the internal token. It also answers for the app to Charon: the card, `kits.json` and a four-verb read-only grammar (`runs`, `run <id>`, `events <id>`, `usage <id>`). `POST /styx/run` verifies the gateway access token (the trusted gateway clients are listed explicitly in `GATEWAY_CLIENTS`) and projects that identity to the same controller API. Nothing can change a run through Connect. |
| `deploy/worker/ui-server.mjs` (Node) | The controller's `/ui/api/*`, GET only, each request needing `SYMPHONY_UI_TOKEN`. The gateway also sends the matching visibility mode and authenticated principal; private mode requires both. Applies the visibility policy before listing or opening run data. A 404 when the token is unset. |
| `deploy/bootstrap_health.exs` (Elixir) | Passes the gateway's own routes through from the public port, nothing else. |

Connect previews use `POST /styx/check` with `Content-Type: application/json` and one
text field `q` of at most 200 characters. The public relay accepts up to 4096 bytes,
omits credentials and rejects query parameters. The parser returns a non-cacheable
reading and never contacts the controller. Existing GET clients remain compatible.

**Registration freshness.** AuthKit rechecks the viewer's player role after
60 seconds, including on GET requests. The registration is valid for at most
60 seconds from the start of discovery or until its signed expiry, whichever
comes first. A failed refresh stops browser and Connect reads immediately.
The next attempt is allowed after one minute. A changed registration requires
a new browser sign-in. When `AUTH_NETWORK_KEY` is set, the signed registration
takes precedence over manual IDs.

**Run visibility.** `SYMPHONY_RUN_VISIBILITY` is `shared` (the default, preserving
the existing policy) or `per-initiator`. Any other value, including an empty value,
is a startup error. The gateway and controller use the same setting; a mismatch
refuses reads. The shelf states the current mode, and `/health` reports it as
`run_visibility`.

**Approval and execution evidence.** A run's historical panel distinguishes Sesh
owner-ready reports from Hades-backed work. Sesh-only reports show Hades admission
and code-candidate validation as not required, and their saved report as pending,
accepted or refused by Sesh. Accepted reports say "Report delivery recorded";
legacy PR evidence keeps its scope-match wording. The projection reads no report
text, changes no authority and does not resolve findings. See the
[evidence contract](../docs/contracts/authority-evidence.md).

In `shared` mode, all viewers with this app's player or admin role see the same
run history. In `per-initiator` mode, a player sees only runs whose recorded
initiating subject and identity issuer match their verified identity. This applies
to lists, run details, events and usage through both the browser and Connect.
A foreign run and an unknown run return the same 404. Symphony app admins can
review all runs, including legacy runs without assigned owners. Admin review
comes from the verified `admin` app role; it never comes from a configured
personal account ID, a browser header, or a project's organization ID.

New admitted runs record their verified admission subject with the identity
issuer from the controller's operator policy, even while visibility is shared.
The gateway's signed registration must use that same issuer for private reads.
The admission contract does not carry the initiating organization; the app role's
organization is not treated as ownership.

**Existing history and a private cutover.** No existing run is deleted, reassigned,
or automatically attributed when the store opens. An unassigned run remains
visible in shared mode and to app admins in per-initiator mode. Before switching
an existing service to `per-initiator`, verify an app admin can sign in, back up
the controller database, and inventory unassigned runs from an offline copy.
After the cutover, the admin shelf reports that count and marks an unassigned run
when opened. Switching the setting alone does not grant admin access or migrate data.

If legacy runs need attribution, use a separately reviewed migration with an
explicit manifest binding each run name, ticket revision, repository and commit
to its verified archived admission evidence and issuer/subject. Existing
`preclaims.evidence` can help investigate, but it omits the original signed proof
and does not establish a historical issuer by itself. Leave unknown cases
unassigned for admin review. Never assign history from the current
`SYMPHONY_ADMISSION_OWNER_SUBJECT` or guess from ticket text. No automatic legacy
backfill is included.

**Enabling Connect reads.** Set `GATEWAY_CLIENTS` to this deployment's comma-separated
gateway client IDs. There is no default. A missing or invalid list (including the
viewer's own client ID) leaves the viewer and previews available, omits
`language.run` from the card, and disables gateway reads. Only `POST /styx/run`
forwards a single bearer and up to 4096 bytes of JSON to the loopback viewer.
It drops cookies and rejects query parameters. AuthKit verifies the token and
the player role before LangKit binds the checked sentence to a read.

After a normal idle release, verify the private card and four unchanged read
verbs. Use the owner's Charon `/admit` page to update the existing private catalog
entry. Review that only `language.run` is added, keeping the project and grants
unchanged. The daily verb check skips URL-only changes. After Connect loads the
new catalog, verify `ask runs` with an already authorized account.

Run the isolated relay tests from `elixir/` with
`MIX_ENV=test mix run --no-start ../deploy/viewer_relay_test.exs`.

The page writes every value with `textContent`, under a CSP of `default-src 'none'; script-src 'self'`.

**Turning it on, by hand.** Make the app in Styx as a PKCE public client with no secret (redirect `https://symphony.montymi.com/api/auth/callback`), give the viewer's account the `player` role on its project, then set `AUTH_ISSUER`, `AUTH_CLIENT_ID`, `AUTH_PROJECT_ID` and (for the players organization) `AUTH_ORG_ID`: ids, not secrets, all or none. With those the gateway needs no catalog entry and no `AUTH_NETWORK_KEY`.

**Turning it on, through Charon.** Admit the app (a private catalog entry, so Charon creates its Styx project and PKCE client, and the owner gets `admin` on it), then set `SYMPHONY_UI_TOKEN` (64 hex, shared by the gateway and the controller), `AUTH_STATE_SECRET` (64 hex) and `AUTH_NETWORK_KEY` (Charon's public network key). Until these are set the gateway does not start (`SESH_VIEWER off` in the log). Once admitted, the gateway reads its client and project ids from Charon, signed against the pinned key, and opens by itself; until then it refuses everyone.

The gateway's packages are in `deploy/viewer_gateway/requirements.lock`, with hashes, installed into `/opt/viewer` in the image. Regenerate it from `requirements.in` with `pip-compile --generate-hashes --allow-unsafe --strip-extras`; run its tests with `pytest deploy/viewer_gateway`.

**The approved scope is read before the first model call.** The worker reads every file in the admitted scope through the broker (the same reads the agent would have asked for, one model call each) and puts them in the first messages as data, up to 768 KiB, each whole or not at all. A file that does not fit, or cannot be read, is left for the agent to meet through `read_source`. Reads count against the run's read limit; the saved model calls and their latency are the point, and at the cached rate the extra prompt costs cents.

## Reading a run that did not deliver

- **How it ended.** The run list carries `outcome`, `outcome_code` and `outcome_detail` (from the `run.outcome` trace event), so a failed run shows its code without log access. For `validation_failed` and the other validation refusals the detail is the stage it stopped at (`create`, `verify_base` (the first look at the cloned base, which names the git command that refused: `verify_head`, `verify_tree` or `verify_diff`), `base_checks`, `clean`, `write_files`, `git_add`, `tree`, `commit`, `checkout`, `candidate_checks`): `create` is the sandbox; every later command and write runs in the clone's own directory (`/vercel/<repo>` in the universal image, `/vercel/sandbox` in an older one), because the sandbox's default directory is not the repository (and says why when the provider answered: `create_auth` for a 401 or 403, `create_limit` for a 429, `create_rejected` for another 4xx such as a timeout over the plan's ceiling, `create_upstream` for a 5xx), `base_checks` the unchanged base, `candidate_checks` the change. A failing check itself returns a receipt, not this code; the run then ends as `validation_check_failed` with the detail `base_checks` or `candidate_checks`, and the receipt says which check.
- **The model's reasoning.** Each `model.response` event keeps a preview of the reasoning text when the provider sends it (`reasoning_content` or `reasoning`, first 8 KiB, with its full length and a `reasoningFull` flag) and the reasoning token count when the provider reports it. The complete text (up to 1 MiB per call, 64 MiB per run, pruned with the events after 14 days) is kept in its own table so it does not use up the trace cap, and is fetched when the viewer opens it (`GET /ui/api/runs/<run>/events/<n>/reasoning`). The viewer renders it, and the model's replies, as Markdown: headings, bold, italic, code, lists and quotes; raw HTML is shown as text and links are never made clickable. When output tokens far exceed the visible reply and the provider sent no reasoning text, the viewer says so instead of showing nothing.
- **Provider reasoning.** `SYMPHONY_MODEL_THINKING=on|off` (controller environment; unset leaves the provider's default) sends Subconscious's `chat_template_kwargs.enable_thinking` on every model call. Per Subconscious's docs the reasoning then comes back as `reasoning_content` on the message (one docs page says `<think>` tags at the start of the content; the trace reads both) and is counted in `completion_tokens_details.reasoning_tokens`. The worker cannot set this: the controller builds the upstream request. Run 1 ran with the setting unset and the provider returned no reasoning text.
- **Checks inside the run.** When the controller has the checks and the pinned source, the agent also has `run_checks`: it runs the repository's trusted checks on the agent's current edits and replies with the failing check and its scrubbed output (data, not instructions), so a failed check sends the agent back to fix its work. Up to 3 rounds, or 3 in each phase of a technical spec (16 in all), one at a time, none that could not finish before the worker's sandbox ends; delivery reuses a passing round for the exact same commit and otherwise validates again. The trace records `checks.started` and `checks.finished`, and each round's content-free receipt is kept and shown in the viewer's evidence section as "Checks run during the run". See docs/contracts/repair-checks.md.
- **The agent's tools.** The agent framework's own file tools (`ls`, `glob`, `grep`, `read_file`, `write_file`, `edit_file`, `delete`, `execute`, `task`, `write_todos`) are withheld from the agent: they work on an empty in-memory filesystem, and in runs 1 and 2 about a quarter of the agent's tool calls went to them and found nothing. The agent has `read_source`, `grep_source` (a regular-expression search over every file it has read, as its edits left them, bounded to 80 lines), `propose_edit`, `propose_new_file` and, with discovery approved, `list_source`. Its prompt tells it that the approved files are already in context, to edit as soon as the plan is clear and to batch edits in one reply.
- **Run limits.** `SYMPHONY_RUNTIME_MAX_SANDBOX_MS` (the longest a worker sandbox may live; default 2,400,000 ms) and `SYMPHONY_DELIVERY_RESERVE_MS` (time kept after the worker's deadline for validation and the pull request; default 0) follow the claim lease Sesh grants (`SESH_CLAIM_LEASE_MINUTES`, default 30) and the sandbox provider's plan limit (Hobby 45 minutes, Pro 24 hours). The worker's sandbox lives for the smaller of the cap and the lease minus 30 seconds minus the reserve. See `docs/contracts/run-continuity.md`.
- **Front door.** `/` redirects (303) to `/ui` where the viewer is up, and is a 404 where it is off. The relay passes `/ui/theme.js` and `/ui/palettes.js` as well as `ui.js` and `ui.css`; before, the theme panel's scripts were refused by the relay.
- **Layout.** The run page leads with the verdict in words (the code beside it, small) and a row of numbers, then the timeline and the events side by side on a wide screen, each scrolling on its own. The timeline has a labelled time axis, four named lanes (Model, Files read, Edits, Problems), a dashed outline where no model call ran for over 5 seconds, a "now" line while live, and range presets. Selecting a mark (or an event) shows it in an inspector under the timeline; the page does not scroll. Marks are keyboard-reachable: Tab to one, Left/Right to step, Esc to close. "Show file reads", "Show requests" and "Problems only" filter the feed.
- **Timeline.** The viewer draws the run in time (a bar per model call sized by how long it took, a tick per read, a marker per proposed edit, red for refusals) with a UTC / Local toggle that also sets every event time. New events appear at the top of the list.

### Technical contract required for new production runs

Follow [the technical contract and refinement workflow](../docs/contracts/technical-spec.md) before readying a ticket. The controller requires current Ariadne evidence, a PRD, design, technical decision and mapped behavior tests. A refinement is a separately approved child ticket for the same draft PR. Keep its original ticket in review.
