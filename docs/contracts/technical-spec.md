# Technical contracts and draft PR refinements

## Authoring

For each new production dispatch, put the contract in the ticket description. The title and complete description are bound to the owner-approved revision and the signed admission. Use one line per field. Write the product requirement first, then the interaction design, then the technical decision. Give each observable behavior a stable ID, a source path, a test path and a Given/When/Then scenario. Use new IDs for refinements. Keep the definition within Sesh's sentence limit.

```text
Symphony-Spec/1 <40-hex main SHA>
PRD Owners can correct mistakes without losing a concurrent edit.
Design Preserve the draft and offer an explicit reload when a conflict occurs.
Technical Compare the submitted revision with the locked row before saving.
B1 | app/edit.py | tests/test_edit.py | Given a stale draft When the owner saves Then refuse the write and preserve the newer text
```

The rows are the acceptance criteria. A row describes new behavior, or, when it ends in `Was <what happens today>`, a change to behavior that exists:

```text
B2 | app/edit.py | tests/test_edit.py | Given a stale draft When the owner saves Then refuse the write Was overwrite the newer text
```

- **New behavior** is proven in two steps. RED: its test fails on the old code. GREEN: the same test passes on the new code.
- **An edit** is proven in three. BEFORE: a test of today's behavior passes on the old code. RED: the same test, edited to the new outcome, fails there. GREEN: it passes on the new code.

Write `Was` whenever the row changes what the code already does. `Was` and `Then` must differ. Symphony cannot tell from the text that a row without `Was` changes existing behavior.

A source or test file in the approved scope that no row names cannot be changed. Approved documents (`.md`, `.mdx`, `.rst`, `.adoc`) need no row: they open once RED is recorded, and never count as the fix.

For a refinement, replace the first line with the following form. Use the **latest submitted run** on the draft, its PR number and its exact head.

```text
Symphony-Spec/1 <40-hex main SHA> sesh-<64 hex digits> <PR number> <40-hex PR head>
```

1. Consult Ariadne for the target repository. Review the current snapshot, focused file, neighbors, connections and decisions. Verify the file at the signed base. A missing or stale graph blocks execution. The focus must be an existing signed file. Only the signed write scope can supply behavior paths.
2. For a refinement, create a separate open ticket in the same session. Preserve the original ticket in review. Read the parent requirements and describe the changes and regressions. A comment cannot steer a worker.
3. Check the full draft, then obtain fresh owner approval and Charon admission for the new revision. Use exactly the previous scope, including new-file classifications and read mode. The controller verifies the same owner and issuer, session, submitted PR, base, scope, receipt and entire review lineage. It replays the encrypted proposal against main and compares the resulting tree with the recorded PR tree before claiming. Missing or expired journals (14 days) or a changed PR require review. So does a changed main, with one exception for a refinement of an unmerged draft: the base branch may move on when the signed base (the one the draft was built on) is still in its history, none of the signed scope's files changed since, and the comparison is complete (fewer than 100 files and 250 commits). The refinement then still builds on the draft's own tree; merging the newer main remains the reviewer's step. A new PR still needs the base branch exactly at the signed base.

### Refining after the base branch moved on

Ariadne's graph, and so the admission, is of the base branch's current head, so a refinement approved after `main` moved is signed on the new head, not the commit the draft was built on. Put the new head in the spec header's first line (the ticket text changes, so it needs a new approval). The controller then requires that the draft's base is an ancestor of the signed base and that no file in the signed scope changed between them. It replays the parent's proposal onto the new base and compares each file it touches with the draft's own contents (the rest of the trees differ by design). The one new commit has two parents, in this order: the draft's head, then the signed base. The branch moves forward by the same atomic update from the draft's head, and the PR diff stays the draft's own changes. GitHub may keep reporting the draft's old base until it next recomputes; either value is accepted. There is no fallback to an empty branch.
4. The controller uses one new claim and the standard sandbox and validation gates. New dispatches without a contract stop before consuming admission. Recovery of an existing delivery continues to use its original durable intent.

## The agent's plan, and asking for more scope

Before its first edit the agent calls `submit_plan` with every file it will change or add and its steps. The worker
checks the files against the approved scope. A plan inside it is recorded; one that needs more is refused with the
missing files named, and the agent then calls `request_scope`, which ends the run. Nothing widens the scope but a new
owner approval. The viewer shows the plan and any request beside Ariadne's predicted scope for the run, and gives a
scope request the one Sesh sentence (`edit ticket ... files ...`) that would grant it.

A test runner that dies before reporting a failure is recorded as `check.crashed` with a fixed cause, and the agent is
told the runner crashed, not that its test did not fail.

## Evidence and acceptance

- Each test carries its row. Inside the test for `B1`, comments state the row's own words in order, with the code that acts under `When` and the code that asserts under `Then`. During BEFORE, `Then` takes the words after `Was`. A test without its steps is refused, naming the row, before any check runs.

  ```python
  def test_SPEC_B1_stale_draft(self):
      # Given a stale draft
      draft = self.stale_draft()
      # When the owner saves
      reply = self.save(draft)
      # Then refuse the write and preserve the newer text
      self.assertEqual(reply.status_code, 409)
  ```

  This ties a test to its criterion for the reviewer. It cannot show that the code under a step does what the step says.
- The pull request lists each row with its files and how it was proven, and says how often the tests were corrected after RED. It holds ids and paths, not the ticket's wording.
- Write only mapped regressions first. Use names such as `test_SPEC_B1` for Django or a Jest title containing `SPEC_B1`. Each mapped assertion failure must be visible in the bounded output of a candidate test suite after a passing baseline. A matching failure in a test-only round allows another configured suite to run. The failed receipt remains ineligible for delivery.
- Once all failures are observed, preserve the exact tests and implement the fixes in mapped sources. Both the proposal journal and final file comparison enforce the phase boundaries. All configured checks must pass on the pinned base and exact candidate and the sandbox must stop. The viewer links source and test paths, failure observations, graph and contract digests, receipts and parent identity without copying ticket prose.
- The new commit has the old PR head as its sole parent. Only the original same-repository open draft can advance. Git receive-pack compares the previous object ID atomically, including against rewinds. After an uncertain push the controller checks the exact ref, commit and PR before updating the receipt. It preserves the old PR body and appends new evidence. A lost attempt with an unconfirmed head retains the lock for reconciliation. No force push, automatic merge or reviewer approval.
- A reviewer must still inspect the actual assertions, check for skipped tests, compare the head with each requirement and assess any additional environment coverage. A suite receipt cannot certify product behavior. A change to the approved text requires another approval. A changed head requires fresh validation and review.

## Resuming an interrupted refinement

Obtain fresh approval for the unchanged refinement ticket. Symphony verifies the submitted PR and the current Ariadne snapshot on every claim. It then considers only the newest earlier attempt of that ticket. The attempt must have stopped with its grant revoked and no delivery started. The approved text, technical spec, owner and issuer, repository, base, scope, submitted run, PR number and head must match. The controller replays the full encrypted journal against the pinned sources. If that journal is expired, damaged or ineligible, work starts from the verified submitted PR. Symphony never searches past a newer attempt for older edits. Setting `SYMPHONY_RESUME=off` also starts from the submitted PR.

- **RED** resumes partially written tests. Only mapped tests can change until every required assertion fails against the submitted implementation.
- **GREEN** resumes implementation with the exact tests locked. When RED is accepted, the controller seals the test digest, behavior IDs, failed checks, originating round and receipt digest with the admission, contract and Ariadne context. The evidence shares the journal's 14-day lifetime. A mapped test may still be corrected after RED: the next check round runs the corrected tests with the sources as they were before the run, and they replace the sealed ones only if every required assertion fails there. The same round then tries the implementation against them. Until then the run cannot be delivered, and a resume from that state starts in RED again. A retry verifies that evidence, the original receipt and the replayed tests before allowing source edits.
- If a journal has implementation edits but no saved RED evidence, or the Ariadne context changed, the controller spends one of the new run's check rounds on just the saved tests against the submitted code. A successful reproduction restores the implementation. Otherwise the worker receives only the submitted code and saved tests for repair. An invalid authenticated record disqualifies the attempt.

The viewer identifies the attempt supplying the edits and the run and round that established RED. These can differ across several retries. A prior GREEN result never authorizes delivery. The new claim must validate its exact candidate and recheck the original PR head before advancing the draft.

## Local verification

Run `node --test contract*.test.mjs refinement.test.mjs delivery-recovery.test.mjs validation-seam.test.mjs` and `python -m unittest test_agent_loop` in `deploy/worker` with the pinned dependencies. The tests use synthetic provider responses, a private SQLite journal and a real local Git receiver. Verify production GitHub transport and service permissions on an approved draft before relying on them.
