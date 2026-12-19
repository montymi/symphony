# Sesh #90: exact-commit validation receipts

Verified 2026-12-19. This change depends on #89 / Symphony PR #82. #87 / PR #78 remains separate.

## Real check execution and review handoff

The actual validation seam ran `python3 manage.py test styx` in a disposable local Git checkout of Sesh, using
the pinned Python environment and a staging-only policy with that complete suite as its configured check.
The production Vercel SDK was replaced by a local process adapter; this is not a production admission or
provider-isolation attestation. No production settings, grants, tickets or deployments were changed.

| Target | Exact commit | Tree | Result |
|---|---|---|---|
| Base | `b91824d1b4d055db32c7995e2d67cee2751f2a01` | `37a97d55c413008be2456d488a9c30205a01adda` | 110 tests, OK, 3 skipped; 21,265 ms |
| Candidate | `75fa274429cd12a5a3bbbda11a6e0843b83431cf` | `59e36a2fbb334bd7fc7e343904a01a24802c9e6e` | 110 tests, OK, 3 skipped; 20,723 ms |

The candidate was a harmless README staging note. Git constructed and checked out the exact planned candidate
commit before its tests; GitHub subsequently confirmed that same head/tree. Generated base artifacts were
cleared before candidate checks. Each check verified the expected HEAD/tree and unchanged tracked source.
The full Styx suite retained its three existing skips; this does not prove the skipped cases or certify
production ticket #30 or a different PR head.

Receipt `164b44c5d1b7c05a8f57becbbb8f640a1a215f919f42b7dfd691485a2a53e3e7` was persisted in the private
controller SQLite store before GitHub writes and linked in the body of disposable
[Sesh PR #91](https://github.com/montymi/sesh/pull/91#validation-receipt). The real Sesh Django `Actions` code,
in a separate fixture database with disposable owner/service identities, accepted the original claim-bound
submission. SIGKILL (exit 137) interrupted the controller after Sesh committed, before its reply was recorded.
A new process verified the saved receipt and live PR, replayed that exact submission, and released the exact
lock. There was one claim, one PR and one `ticket.submitted` event.

A receipt with a required check removed was rejected before any GitHub mutation. After the successful recovery,
the disposable branch was fast-forwarded without force to `a4f012f866dcb535f1d67c686d649f3168b2ef87` (same tree,
different head). Live verification rejected `delivery_branch_mismatch` using only GETs, with no write or Sesh
submission. PR #91 was then closed and its branch removed. Its final changed head deliberately does not match
the earlier passing receipt; that is the negative test, not evidence for the later head.

## Automated and combined checks

- #90 worker suite: 312 tests passed, including completeness, profile binding, output redaction, timeout/failure,
  exact Git interoperability, final head verification, delivery recovery and missing/legacy receipt refusal.
- Temporary integration checkout: #90 plus #87 commit `49b1141ea0ed1d46a1ff5f6413a84087b16562b5`, with only
  documentation overlap resolved. All 324 worker tests and 47 pinned Python tests passed. The real Python
  agent's TLS test drops an acknowledgement and checks one upstream dispatch/settlement per invocation.
- The combined handoff check passed three scenarios: model-call socket loss followed by interruption after
  branch creation, PR creation or Sesh submission. Each run had one scripted upstream dispatch, one settlement,
  one PR, one review transition and no retained dispatch lock. These are controlled upstream/GitHub/Sesh
  adapters; the live provider and database boundaries above were tested separately.

Reproduce the combined handoff check after assembling #87, #88, #89 and #90:

```sh
node --test deploy/worker/release-checks/batch.test.mjs
```

It fails explicitly if resumable calls are absent. Normal per-PR controller tests remain
`node --test deploy/worker/*.test.mjs`. Controller Docker CI now runs for stacked PRs too.

## Closure limits

Ariadne main snapshot `497cd191de76` is still Symphony `66301d11d324e796e46b420659ee384557b5e8fc`; its extracted
edges confirm merged #77's lock recovery, not these unmerged branches or a deployed release. This proposal
closes the missing operational receipt path when integrated. It does not turn application test results into
the independently owned release certification required by Sesh #72. Production rollout and governed admission
remain separate; #71's owner-accepted closure is preserved.
