# Run envelope: how big a run may be

Status: accepted 2026-12-20, from the owner's rule that a ticket keeps its size and the run is sized to it. Evidence:
run 1 on Sesh #30 revision 12 (docs/design/run-1-hardening.md).

## Why

Run 1 failed because the agent's proposal (about 97 KB for a 14-file ticket) did not fit a result limit of 64 KiB, and
nothing said how big a run should be for how big a ticket. The reason for using a long-context model (DeepSeek V4.1 Flash
through Subconscious, 5M+ token context) is that the whole approved scope can sit in context, so tickets are not split to
fit the run. The run is sized to the ticket instead. This contract states the numbers, where each one lives, and what
never moves.

## The result bound: one number

The worker's result (`{run, repo, commit, edits, newFiles}`) crosses the sandbox boundary as the wrapper's standard output.

| Name | Value | Where it is enforced |
|---|---|---|
| `RESULT_MAX_BYTES` | 1,048,576 | the wrapper's file-size limit and read check (`workerWrapper`), and the launcher's read of the output |
| `RESULT_BUDGET` | 1,000,000 | the worker's own budget, counted as the serialized result; about 5% headroom for JSON framing |
| new file cap | 262,144 | one new file's complete text; equals the per-file cap after edits |
| edit side cap | 16,384 | one side (`old` or `new`) of one edit; unchanged |
| edits | 200 | unchanged |
| envelope in | 65,536 | the launch envelope into the sandbox; unchanged |

The controller already accepted 256 KiB per file and 1 MiB in all after applying the edits (`edits.mjs`); the result bound now
matches that instead of being 16 times tighter. `RESULT_MAX_BYTES` is defined once (`envelope.mjs`). The wrapper and the
launcher use it; the Python worker repeats it, and a test fails when the three files disagree, so a result can never pass the
worker's budget and die at the wrapper. A result over the bound still fails the run as `worker_patch_budget` or
`worker_result_too_large`, whole, and is never validated or delivered.

The 1 MiB bound has not yet been exercised through the sandbox's standard-output capture in production; the first large run
is the check.

## The minimum run size

The broker grant for a run starts from the operator's variables (`SYMPHONY_RUNTIME_CALLS`, `_READS`, and the others). The
signed admission scope names the exact files, so a floor can be computed from it with nothing new to trust. With `n` the
number of paths in the scope (existing plus new, at most 16):

- calls: at least `40 + 20n`
- reads: at least `20 + 10n`

The grant is the larger of the operator's value and the floor. The scope only raises a limit, never lowers it.

| Paths | Calls | Reads |
|---|---|---|
| 1 | 60 | 30 |
| 6 | 160 | 80 |
| 14 | 320 | 160 |
| 16 | 360 | 180 |

Spend, tokens, and time are not scaled by this: the money cap (`SYMPHONY_RUNTIME_SPEND_MICRODOLLARS`) and the lease stay the
operator's and Sesh's to set.

## What does not move

Claim-bound execution; one claim per ticket revision; no execution on unapproved or edited text; the exact signed file
scope; a bounded money cap; and a run that reached any limit fails whole and never delivers a partial proposal.

## Time is the other limit, and is not changed here

The Sesh claim lease is a fixed 30 minutes, and the run's sandbox is stopped before it ends. In run 1 the model's replies took
20 of 21 minutes. A ticket that needs more than the lease cannot finish at any result size. Two things address that and neither
is in this contract: measuring how long a run takes with the provider's reasoning switched on (`SYMPHONY_MODEL_THINKING`), and
a bounded, recorded lease renewal verb in Sesh, which is a Sesh contract change.
