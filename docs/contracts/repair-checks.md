# In-run repair checks

A failing check should send the agent back to fix its work, not end the run. The agent can ask the controller to run the
repository's trusted checks on its current proposal (`run_checks`), read what failed, change its edits and ask again.

## Flow

1. The controller registers a closure for the run before the worker starts (controller memory only). The launch envelope
   carries `repairRounds` (3), so the worker offers the tool and says so in its prompt.
2. `run_checks` sends the worker's current edits as `checks.start` on the existing `/v1/operation` route. The controller applies
   them to the pinned files with the same rules as a final proposal, prepares the candidate, and runs the same validation in the
   same trusted sandbox that delivery requires.
3. The worker polls `checks.poll` (the call takes minutes; the broker answers each request quickly) and reads the report.
4. After the worker stops, delivery prepares the final candidate. If the latest round passed on exactly that commit, its receipt
   is the validation; otherwise delivery validates it, as before. Each round also leaves its content-free receipt (the same
   shape and rules as a final one, bound to that round's exact candidate) in a separate `validation_rounds` table, kept as long
   as the run's trace, and trace events (`checks.started`, `checks.finished`). The run viewer shows the rounds in its evidence
   section. A round's receipt is evidence of what ran on that candidate; it is never the receipt delivery requires.

Every new round clears the prior cached pass before evaluation. Missing checks, inconsistent Git bindings, a mismatched
check configuration or unconfirmed cleanup prevent a pass. A later failure on the same commit forces fresh delivery
validation. An invalid proposal records an incomplete round without running repository commands.

The viewer can report a pending round from a start event while the run is active. A completion event alone cannot establish
a pass. The viewer distinguishes the round receipt from final delivery evidence and preserves expanded rounds across polls.

## Bounds

- At most 3 rounds, one at a time, and none unless 15 minutes of the claim's lease remain.
- A run needs a live broker grant for this exact run; a revoked grant gets 403.
- Only the first failing check is reported, with its output's last 12 KiB.

## What the agent reads

The report names the failing check, its stage (`base` or `candidate`) and outcome, and the scrubbed output, labelled as data
from the test run. Scrubbing removes escape sequences and control characters, credentials in URLs, authorization values,
token-shaped strings, private keys and `NAME=value` secrets. The output never enters a validation receipt, a PR body or the
run record as a result. It is held in memory for the reply; like any tool result it also appears, clipped, in the model request previews of the run trace.

## What it does not do

It grants no authority. It does not replace validation at delivery, does not widen scope, does not touch the claim or the
admission, and does not persist anything the receipt did not already hold. A candidate that still fails ends the run as
`validation_check_failed` (detail `base_checks` or `candidate_checks`) and the claim is given back, as before.
Without the pinned-source reader or the checks, the run is exactly as it was.
