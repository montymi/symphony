# Sesh worker boundary

The identity-bearing orchestrator must never launch a Sesh job using the inherited local or SSH runner. The fail-closed gate remains in force until a separate runtime is integrated and tested. A workspace is not a security boundary.

The next runtime must be one disposable sandbox per claim (ticket id, revision, hash, nonce), with a pinned base commit and scoped checkout. No shared identity volume, host mounts, container socket, orchestrator environment, or Styx JWT. No ambient GitHub credentials. Use an external broker for scoped repository operations, model requests, and authorized result submission. Deny outbound network by default; enforce allowlisted destinations outside the sandbox. Bound CPU, memory, disk, wall time and output. Kill and remove the runtime before owner recovery or reapproval; never automatically retry an ambiguous claim. The orchestrator alone claims and submits via Charon. Require runtime-negative tests for identity file access, metadata/egress, cross-run access, unauthorized repository writes and cancellation. No worker is provisioned or attested by this PR.

## First backend candidate: Vercel Sandbox

The fixed control-plane probe in deploy/worker requests a nonpersistent deny-all microVM with 1 vCPU, no mounts, no ports and a 60-second timeout. It checks absence of common orchestration credentials and identity/socket mounts, attempts denied network connections, and always stops the VM. Run the provider-contract tests with `node --test deploy/worker/probe.test.mjs`. To run the live probe, install a reviewed and pinned @vercel/sandbox SDK in the trusted control plane and configure its scoped VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID there only. Run `node deploy/worker/live-probe.mjs`. No production credentials or repository source are passed to the VM. This is only a negative smoke, not evidence of complete isolation; positive/negative network controls, cross-run checks, cleanup verification and the repository/model broker are still required. The production scheduler remains disabled. Provider choice remains replaceable.

## Claim-bound lifecycle and broker policy

The trusted controller must authenticate the Sesh claim receipt (ticket, claim ID, ready revision, hash, expiry) through Charon and bind its own service identity and nonce, then resolve an owner-approved repository and immutable commit through Ariadne. Persist a unique run reservation and use atomic compare-and-set transitions before provisioning. The lifecycle helper names the VM using an opaque digest of the full claim and repository binding, reserves 30 seconds before expiry, caps VM lifetime at 10 minutes, requests deny-all egress and no mounts/ports, and requires atomic expected-state transitions and records starting before creation. Ambiguous create or stop failures must be reconciled by the controller; never retry automatically. The helper is not a durable store, scheduler or transport. A stopped state is not proof of deletion or safe recovery.

The broker policy is a pure authorization function for an authenticated run record. Repository access is limited to the bound repository and exact commit, model inference to an approved model and output ceiling. Reject arbitrary URLs, writes, merge, deploy and claim/submit. A production broker still needs authenticated run-bound requests, cumulative input/output and monetary budgets, path/symlink resolution, request-size limits, provider credentials, audit, revocation, and a trusted patch-to-PR flow. No network allowlist or provider credential is installed by this change. The worker must not receive a Sesh nonce, Styx JWT or cloud control-plane token. The existing dispatch fence remains active.

Tests: `node --test deploy/worker/*.test.mjs`. Do not enable autonomous execution merely because these unit tests pass.

## Durable run reservations

`openRunStore` uses SQLite WAL, FULL synchronous writes and BEGIN IMMEDIATE transactions with unique ticket/revision and claim IDs. It verifies the canonical plan binding, rejects stale transitions, and persists unresolved startup/stop states across restarts. Requires Node 22.13+ and a dedicated private persistent local directory on the trusted controller. Do not mount the identity volume into workers. This is not yet deployed or connected to the production scheduler; provider reconciliation and durable broker budgets remain outstanding. A stopped state is not a deletion attestation.

## Broker authorization ledger

The trusted controller issues a random run-specific bearer only after the run enters running state. Only its SHA-256 digest is stored. Each accepted operation atomically checks current state, expiry margin, scope, and remaining work units/read count/inference count and records a unique request ID. No refund or retry for ambiguous provider failures. Work units are input bytes plus requested maximum output tokens; they are not actual token counts or a monetary spend cap. TLS handler accepts one bounded JSON operation endpoint with trusted injected provider callbacks. The deployment must supply a private TLS endpoint and narrowly scoped provider adapters, enforce provider deadlines and real monetary budgets, and reconcile in-flight work before recovering a run. Do not expose provider credentials to the worker. No live broker or worker dispatch is activated by these modules.

## Provider adapters

The GitHub reader walks immutable Git commit/tree/blob objects, refuses symlinks and submodules, and bounds text file and response sizes. The inference adapter uses fixed OpenRouter HTTPS endpoint, explicit model allowlist, no fallback, provider price ceilings and an integer microdollar reservation before network access. Credentials belong only to the trusted controller. Tariffs and overhead bounds must be independently verified against the selected provider and model before enabling inference; the reservation ledger limits reserved spend, not independently verified provider billing. No live upstream credentials, Charon-approved provider capability, private ingress, cancellation reconciliation or production execution is enabled by this change. Tests use mocked provider responses.

## Trusted dispatch bridge (off by default)

`SYMPHONY_SESH_DISPATCH=enabled` plus `SYMPHONY_BRIDGE_SECRET` (64 lowercase hex) is the only way to start it; never set by this change. `SymphonyElixir.Sesh.Bridge.Poller` reads `ready` tickets through the Sesh adapter and wakes the controller (127.0.0.1:8082, separate from the broker and never proxied by `bootstrap_health.exs`) with only `{id, ready_revision, text_hash}`. The controller re-reads the live ticket via `SymphonyElixir.Sesh.Bridge.Plug` (127.0.0.1:8083, bearer secret, loopback peer), re-verifies the text hash, and claims/submits through `SymphonyElixir.Sesh.Execution` using the durable preclaim nonce from `run-store.mjs`. The adapter still reports `dispatchable: false` and `WorkerBoundary` still refuses the inherited runner.

Safety: one durable dispatch slot (`dispatch_lock`) plus a unique ticket/revision run row. A lock is released only when nothing external happened (not ready, stale, admission refused, claim provably refused) or after a confirmed submit. Any ambiguous claim, run, validation, PR or submit failure retains the lock and stops. After a restart the same ticket revision may be recovered only when no run row exists, by replaying the claim with the SAME nonce (exact receipt required); a ticket already `doing` under any other claim, an unresolved run or a different revision needs operator reconciliation (no admin route exists).

Fail-closed seams (`dispatch-seams.mjs`, codes `admission_not_configured`, `scope_not_configured`, `validation_not_configured`, `runtime_not_configured`) refuse BEFORE any lock, nonce or claim. No real adapter exists yet:

- Admission (Charon): at call time resolve the initiating user's entitlement (Sesh and montymi/sesh), Symphony's service grant for the exact repo/commit/file scope, and permit only their intersection with the run scope; echo the binding exactly; include Ariadne evidence only when Ariadne is available to the initiating user, otherwise a verified-source fallback with reason; unknown entitlement must throw.
- Scope: operator-owned pinned commit and admitted paths; ticket text never chooses them.
- Validation (Vercel): a trusted sandbox outside the worker running reviewed checks on the proposal against the pinned commit, resolving exactly `true`.
- Runtime: vercelWorker create/launch, githubWriter bound to the admitted scope, broker URL, broker limits and spend limit.

Tests: `node --test deploy/worker/*.test.mjs` and `mix test test/sesh_bridge_test.exs`.
