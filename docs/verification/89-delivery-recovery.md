# Sesh #89: delivery recovery verification

Verified 2026-12-19 against Symphony main `66301d11d324e796e46b420659ee384557b5e8fc` and
Sesh `b91824d1b4d055db32c7995e2d67cee2751f2a01`.

## Live interruption checks

The actual GitHub writer created disposable branches and draft PRs in `montymi/symphony` using the authenticated
operator GitHub CLI as its HTTP transport. Each scenario used a fresh private controller SQLite database and
the real Sesh Django `Actions` implementation in a separate fixture database, with disposable owner/service
identities. Each fixture ticket was explicitly readied by its fixture owner and claimed once by the service.
No production Sesh ticket, grant, admission setting, dispatch setting or deployment was changed.

For each boundary the controller was killed with SIGKILL (exit 137) immediately after the external operation
committed, before returning the response to the controller. A new process reopened the same SQLite file and ran
`reconcileDelivery`. All scenarios passed:

| Interrupted after | Disposable draft PR | Expected and actual head | Result |
|---|---|---|---|
| GitHub branch creation | [#79](https://github.com/montymi/symphony/pull/79) | `06bff53a7ccc3c7e37378fa85d16706bbec420bd` | One branch, one PR, one review transition |
| GitHub PR creation | [#80](https://github.com/montymi/symphony/pull/80) | `cacd0a3bbf715c5d4591e47c4f2da583663ea3b7` | Adopted existing PR; no second PR POST |
| Sesh submission | [#81](https://github.com/montymi/symphony/pull/81) | `e396133ee3d80bf9013846c2d675f33d0077ac9e` | Exact submit replay; one review transition |

All three used base `66301d11d324e796e46b420659ee384557b5e8fc`. GitHub confirmed the locally planned tree and
commit IDs. Each recovered controller retained the original run/claim/revision, saved `submitted`, discarded
the source payload, and released only its exact dispatch lock. No worker, second claim, force push or merge
occurred. The disposable PRs were closed and their branches removed after verification.

This exercises delivery recovery directly after a seeded stopped run. It does not claim end-to-end production
Hades admission, production promotion, a real worker validation run, separate live read/write GitHub credentials,
or the Elixir/Connect network hop. Those boundaries remain independently configured and tested by CI; fixture
admission metadata is not an operator release receipt. Sesh submission used its actual transaction, membership,
nonce, hash and revision checks. Production admission enforcement was not relaxed.

## Regression checks

`node --test deploy/worker/*.test.mjs`: 309 passed. Additional assertions cover:

- Journal and exact head persisted before the first GitHub mutation, immutable scope binding and one PR attempt.
- Restart after lost branch/PR/Sesh responses; retained payload until verified PR, then identity-only metadata.
- Base/head drift, foreign repository, changed body, closed/duplicate PR, commit mismatch, absent legacy intent,
  stale/expired Sesh state, live owner, unresolved sandbox and replacement lock all fail closed.
- Recovery polling shares one promise; the runtime never loads the sandbox SDK during delivery recovery.
- Nested replacements/additions preserve unrelated tree entries, executable, symlink and submodule modes.
- Git CLI independently confirms blob/tree/commit interoperability, including UTF-8 and Git tree sorting.

## Ariadne assessment

Ariadne snapshot `497cd191de76` indexes Symphony main at the exact base above (not this unmerged branch).
`neighbors symphony:reconcileDispatchLock` extracts the dispatcher-to-reconciliation/store edges for merged #77.
`neighbors symphony:executeApproved` extracts delivery ledger and Sesh submission calls. Inferred name matches
to test methods are not evidence of live call paths. Source inspection and interruption tests establish the
behavior of the proposed journal/recovery changes; the main-only graph cannot certify this branch or a deployed
release.

The attack surfaces are **partly closed**, not all closed. Merged #77 addresses abandoned dispatch locks.
This proposal addresses exact PR delivery and submission recovery, with ambiguous PR attempts deliberately
retained for owner review. #87 is a separate draft for resumable model calls; #90 still needs durable check
receipts. #72 independently governs release certification/admission and retains its staging-before-production
approval requirement. #71's owner-accepted closure is not reopened. Production rollout remains separate.
