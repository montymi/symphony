# Run 1 on Sesh #30 r12: baseline and hardening

Baseline data from the first run of the standard path on ticket #30 revision 12 (2026-12-20, run `sesh-7752d0a3…`).
It is a record, not a tuning target. Tracked in Sesh epic "Run-1 hardening" (tickets #91 to #100).

## What happened

- Admission, Ariadne evidence, claim and worker start all worked. The agent used 50 of 100 model calls and about 0.54 USD.
- About 20 minutes of the run's 30 went to model time, mostly in six calls of 68 to 218 seconds. Output tokens far exceeded
  what the calls returned (62k completion tokens for three small edits), so most of that was reasoning the trace did not show.
- Ten `propose_edit` calls were wasted on an argument-name mismatch (`old_string`/`new_string` against `old`/`new`).
- The agent hit the 60 KB result budget on its last file, ended its turn normally, and the worker returned the partial proposal
  as a success. The controller applied it and validation stopped at a setup stage: `run.outcome` was
  `failed / validation_failed / retained`. No PR, no delivery row, no receipt.
- The claim stayed in `doing` and the dispatch lock stayed held, because `sesh.release@1` is not in the signed grants and
  the Sesh verb is not deployed. Getting out needs the lease to end and the owner's `recover`, then a new revision and a new passkey admission.

## Changed in this branch

| Ticket | Change |
|---|---|
| #92 | A refusal for the result budget now marks the proposal incomplete; `run()` fails with `worker_patch_budget` instead of returning it. |
| #93 | `propose_edit` also accepts `old_string` / `new_string`. |
| #96 | Corrected scope. The budget is the serialized result because the sandbox wrapper limits that, so counting raw bytes would be wrong. Instead every tool reply reports bytes used, refusals say used and limit, and the prompt tells the agent about the budget. |
| #94 | Validation setup failures carry the stage as `detail`. |
| #98 | The run list carries `outcome`, `outcome_code`, `outcome_detail`; the viewer shows them. |
| #99 | `model.response` keeps reasoning text (8 KiB) and reasoning tokens when the provider sends them; the viewer shows them or says none came. |
| #100 | Newest events first; a time-based run timeline with a UTC/Local toggle. |

## Not changed here

- **#91 release on failure.** Symphony already calls `release` when the policy grants it (`dispatch-bridge.mjs`). Missing: the Sesh
  verb (`sesh.release@1`), the Hades grant and law line, and the matching policy on both sides, rolled out in the order in
  `docs/contracts/claim-release.md` with no admission pending. Until then every failure after claim parks the ticket.
- **#95 scope.** #30 is too large for one window and budget (14 files, a 17 KB new test file). Split into a backend slice and a UI slice as separate tickets.
- **#97 retry on the same admission.** Open design question, below.

## #97: one controller-side retry after a budget stop

Proposal: when a run fails with `worker_patch_budget` (or another code in which nothing external happened: no delivery row,
sandbox stopped), the controller may start one more worker for the same claim and admission, with the files already
proposed by the first attempt supplied as context and a reduced remaining scope.

For: a 0.54 USD failure would not cost a passkey cycle. Against (Lamport): admission is single-use by design and a retry
widens what one signature buys; it needs the statement to say "up to N attempts" and the run store to bind attempts to the
admission. Recommendation: do not build this until release-on-failure is live and a second baseline run shows how often
budget stops happen. If built, the statement should carry `attempts`, signed, never inferred.
