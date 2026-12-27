# In-run repair checks

A failing check should send the agent back to fix its work, not end the run. The agent can ask the controller to run the
repository's trusted checks on its current proposal (`run_checks`), read what failed, change its edits and ask again.

## Flow

1. The controller registers a closure for the run before the worker starts (controller memory only). The launch envelope
   carries `repairRounds` (the rounds left in the current phase, 3 for a new run), so the worker offers the tool and says so in its prompt.
2. `run_checks` sends the worker's current edits as `checks.start` on the existing `/v1/operation` route. The controller applies
   them to the pinned files with the same rules as a final proposal, prepares the candidate, and runs the same validation in the
   same trusted sandbox that delivery requires.
3. The worker polls `checks.poll` (the call takes minutes; the broker answers each request quickly) and reads the report.
4. After the worker stops, delivery prepares the final candidate. If the latest round passed on exactly that commit, its receipt
   is the validation; otherwise delivery validates it, as before. Each round also leaves its content-free receipt (the same
   shape and rules as a final one, bound to that round's exact candidate) in a separate `validation_rounds` table, kept as long
   as the run's trace, and trace events (`checks.started`, `checks.progress`, `checks.finished`). The run viewer shows the rounds in its evidence
   section. A round's receipt is evidence of what ran on that candidate; it is never the receipt delivery requires.

Every new round clears the prior cached pass before evaluation. Missing checks, inconsistent Git bindings, a mismatched
check configuration or unconfirmed cleanup prevent a pass. A later failure on the same commit forces fresh delivery
validation. An invalid proposal records an incomplete round without running repository commands.

## Live feedback

The run viewer shows the latest round below the timeline. It follows sandbox startup, checkout, baseline checks,
candidate preparation, candidate checks and cleanup. Each check shows its position in the plan, elapsed time and outcome.
The viewer polls while checks run, including fresh delivery validation after worker shutdown. Replay follows the selected
time. Earlier runs retain only the events they recorded.

For a technical spec, a row that edits behavior starts with a BEFORE round: its test, stating today's behavior, passes on
the code as it is. The RED round tests the proposed regressions. The controller identifies matched and missing
behavior IDs when the round finishes. Only **RED recorded** unlocks implementation. A test failure by itself cannot
unlock implementation. GREEN checks validate the implementation with the locked tests. Final validation uses round
zero and runs only if the controller needs a fresh receipt.

The controller samples numeric counters from recognized Django, unittest, Jest, pip and npm output. A quiet command
still shows elapsed time. Each check can publish up to 16 intermediate samples at least four seconds apart and a
final snapshot. Parsing stops after 1 MiB of output and skips lines longer than 2,048 characters. Failed scenario
labels are limited to behavior IDs in the approved contract. Progress events omit command output, paths and exception
messages. Only known stage codes can appear as failure reasons.

All counters are provisional. The QA section uses independent receipts for the round and for final delivery.
An interrupted trace or a missing viewer cannot change a result, grant access or authorize delivery.

## Bounds

- At most 3 rounds in each phase (BEFORE, RED, GREEN, and corrections of the tests after RED), 16 in all, and one at a time.
  Without a technical spec there is one phase. A proposal the rules refuse before anything runs costs no round of its phase.
- A round that corrects the tests after RED runs the checks twice: the corrected tests with the old sources, then, if they fail
  there, the whole proposal. Each run keeps its own receipt and number.
- When the last correction is proven, the test files are locked. A last correction that proves nothing leaves them open and
  tells the agent to put back the tests RED was recorded with.
- A round starts only if it can finish before the worker's sandbox ends, estimated as the previous round's duration plus a quarter and half a minute (15 minutes before the first). A refused round tells the agent to finish; the controller then validates the final proposal after the worker stops, inside the rest of the lease.
- A run needs a live broker grant for this exact run; a revoked grant gets 403.
- The worker receives the last 12 KiB of scrubbed output from the first failing check. During RED the controller
  gives priority to a failure with no matching assertions and names the missing behaviors. Mapped candidate
  assertions allow the remaining suites to run. The controller matches each assertion within its own test failure
  on a single output stream before clipping the diagnostic. It keeps only the matched IDs for the contract.
- While a contract phase locks a file, the worker refuses each attempted change to that file. A batch of identical
  phase refusals counts once toward the consecutive refusal limit so the model can respond. Each rejected edit
  still counts toward the overall refusal cap.

## What the agent reads

The report names the failing check, its stage (`base` or `candidate`) and outcome, and the scrubbed output, labelled as data
from the test run. Scrubbing removes escape sequences and control characters, credentials in URLs, authorization values,
token-shaped strings, private keys and `NAME=value` secrets. The output never enters a validation receipt, a PR body or the
run record as a result. It is held in memory for the reply; like any tool result it also appears, clipped, in the model request previews of the run trace.

## What it does not do

It grants no authority. It does not replace validation at delivery, does not widen scope, does not touch the claim or the
admission, and keeps advisory events in the existing bounded run trace. A candidate that still fails ends the run as
`validation_check_failed` (detail `base_checks` or `candidate_checks`) and the claim is given back, as before.
Without the pinned-source reader or the checks, the run is exactly as it was.
