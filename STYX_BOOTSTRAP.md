# Styx bootstrap: Sesh #30

Goal: run upstream Symphony with a native Sesh tracker through Connect, then deliver Sesh ticket editing as the first supervised PR. No Linear, no GitHub Issues mirror, no automatic merging.

## Integration
- Keep upstream Elixir scheduler, Codex app-server and workspace lifecycle. Register a `sesh` adapter at `elixir/lib/symphony_elixir/tracker.ex`; implement state and ID refresh callbacks from SPEC section 11.
- Connect REST `POST /rest/v1/capabilities/sesh.tickets/invoke` with a sentence; use the documented response envelope. Do not use direct Sesh DB/API or a human connector token. Verify the service credential flow against Charon/Connect before enabling dispatch. AuthKit and LangKit are Python packages; reuse their wire contract rather than port them into Elixir. If an app-facing Python facade is needed for registration, use the released kits and standard conformance flow.
- Candidate scope: Sesh session only, ticket 30 only, owner-approved ready revision only. Open is never dispatchable. Refresh full snapshots and compare ready_revision and text_hash before launch, continuation and PR association; fail closed on missing or changed authority. Establish atomic revision-bound claim with Sesh before enabling autonomous dispatch; existing move grammar alone does not prove this. Read ticket details including comments (requirements currently live there). Keep PR review non-dispatchable. Never mark done before owner-reviewed merge and matching revision.
- Service identity: provision Symphony through Charon, grant only required Sesh and Ariadne capabilities and session scope. Do not export privileged gateway credentials into Codex children; broker read-only evidence calls and scoped mutations on host. No broad GitHub token; restrict to Sesh repo/branch and PR creation. Do not leak secrets into logs or prompts.
- Ariadne: repos first, then query/neighbors/connections; pin sources to indexed commits, report stale graph and uncertainty. Read repository files as needed. Current Sesh baseline bce28de2; Ticket model, Actions.ticket and ticket event tests identified.
- Railway: private service, one replica and worker, explicit persistent workspace strategy, resource limits and stop switch. No public unauthenticated dashboard. Start with dispatch disabled until identity, claim, isolation and Codex credentials are verified; if no strong workspace isolation available use a disposable dedicated runner without production credentials. Record evidence and invocation receipts in Sesh/Observation through authorized paths.

## Acceptance
1. Unit test adapter normalization, scope, malformed responses, transport failures, stale revisions and denied authorization; exercise existing upstream test suite.
2. Validate service registration and identity in a sandbox; discover Sesh/Ariadne through Connect. Do not enable worker before claim and isolation tests pass.
3. Owner approves ticket #30. One worker reads authoritative requirements plus comments, inspects Sesh via Ariadne, implements authorized edit (title/description, expected revision/hash, immutable audit, idempotency, ready invalidation, stale worker rejection), runs tests and opens a PR. No merge automation.
4. After reviewed merge and deployment, use MCP to edit an existing ticket (e.g. #19) and verify readback, audit and negative cases. Structured repository tags follow separately (#31).

## Current status
Bootstrap contract only; implementation, credentials, tests, registration, Railway deployment and worker launch remain outstanding. Upstream prototype is evaluation-only; production hardening is separate.

## Runtime identity (Sesh #41)
The bootstrap service generates a 3072-bit RSA identity only when the dedicated Railway volume is mounted at /identity. The key lives at /identity/styx/private.pem (0600, directory 0700); it is never returned by HTTP or written to Git. A public PEM and SHA-256 SPKI fingerprint are available at /.well-known/symphony-identity.json and in bootstrap logs. Verify the fingerprint before approving Hades admission. The single replica and private volume are interim custody, not an HSM: Railway administrators, privileged runtime processes and volume backups remain in the trust boundary. Do not mount this volume into workers. Loss or compromise requires Hades key rotation/revocation and an explicit recovery procedure. Dispatch remains disabled. JWT renewal and authorized Sesh smoke test remain separate work under #41/#42.
