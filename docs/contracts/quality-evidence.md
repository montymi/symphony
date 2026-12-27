# Read-only quality evidence

The existing authorized run detail GET returns `quality` alongside `validation`
and `rounds`. The panel describes the whole run, even during playback. It has
no action endpoint. Neither the controller nor the delivery guard consumes a
review, a matrix or a viewer result as authority.

## What is recorded

On a new reservation the controller checks the exact Sesh digest of the JSON
array of title and description against the preclaim, run identity, owner,
repository, revision, base commit and signed file scope. SQLite retains the
digest, approved paths and source coordinates. T denotes the title. L1, L2,
etc. denote one-based description lines including blank lines in the numbering.
Empty lines are omitted. The panel reports truncation after 64 rows.
Topic labels come from a fixed keyword list. An exact path mention only
associates that file with the row. Neither the topic nor the mention defines
acceptance. Consult the approved Sesh text for wording.
A line tagged `[machine]` or `[person]` is recorded as that kind of gate; see `acceptance-gates.md`.

The controller walks the prepared Git tree to check each replacement blob.
The final receipt digest binds those paths to the exact candidate and check
configuration, including when checks failed. A test-like filename does not
establish test-only scope, discovery or execution. A newly added file can
contain a regression test. Editing an existing test file can add new tests.
This interface makes no claim about individual cases. Older runs without
source coordinates retain historical receipts. The viewer never rebuilds
their intent from a later ticket or agent transcript.

## GitHub observations

After viewer authorization, only a recorded PR with a matching delivery
intent and a valid passing receipt under current policy is eligible. The
controller uses the existing runtime GitHub read token for two fixed GETs
under the approved repository, reviews then PR. Each read has a 2.5 second
timeout and a 256 KiB limit. Redirects are refused. Observations, including
failures, are shared for up to 60 seconds across authorized viewers of that
run. A timestamp describes a point-in-time observation. Delivery still
performs its own verification.

| Status | Meaning |
| --- | --- |
| matched | Open PR, repository, refs, base and head match the recorded objects and current policy |
| stale or closed | PR identity changed or PR closed. No current findings shown |
| policy_changed | Check configuration differs. Historical results only |
| delivery_unconfirmed | The delivery journal is in writing state. A passing receipt does not prove PR creation |
| no_pr or unverified | No recorded PR, no final receipt or no configured reader |
| unavailable | Inconsistent evidence or failed PR read. `github_refused` means GitHub answered 401, 403 or 404: the read token (`SYMPHONY_RUNTIME_GITHUB_READ_TOKEN`) needs Pull requests: read on that repository. `github_failed` is any other failed read |

Only submitted GitHub User reviews on the matching head by a member, owner
or collaborator distinct from the PR author are displayed. Review and user
numbers identify the submission. A missing review list indicates unavailable
or partial history. An empty list means no qualifying submissions. Conflicting
submissions stay visible. GitHub user identity alone cannot establish a
separate model reviewer or the Sesh owner's decision. Both remain unverified.
No review body, private notes, raw validation output or credentials are copied
to this projection.

## Acceptance criteria

The rows of a technical contract are the ticket's acceptance criteria. The viewer counts a row as **proven** when
the controller recorded that row's own test failing on the old code, and the passing final receipt belongs to this
candidate. No review is needed for that. The title and the PRD, Design and Technical lines are context: they are
listed for a person to read and are not counted as unmet. A ticket without a contract keeps the count of rows that
a reviewer linked to tests.

Proven does not mean the test sets up a realistic case, or that the rows cover every case. A person judges both.

In the list of rounds, a test-only round that recorded RED reads as tests failing as they must, and a later round
that ran only the change reads as passed on the change. The final receipt always covers both sides.

## Optional structured reviewer links

A qualifying review can include exact lines of the form below. Replace the
digest placeholder with the full 64-character final receipt ID. An ordinary
review without these lines still contributes its submission state.

```text
Symphony-QA/1 <digest> L3 backend/edit.py backend/test_edit.py backend-tests high open
Symphony-QA/1 <digest> edge-empty backend/edit.py - - medium planned
```

Fields are separated by one space. The criterion must resolve to an approved
row or use `edge-` or `inferred-` followed by boundary, empty, concurrency,
permissions, compatibility, recovery, performance or accessibility. These
additional suggestions require human approval for any change of intent.
The candidate path must have a verified blob. The test path must be a
test-like path in scope. The check must match a candidate check name.
Use a dash for an absent test or check. Severity can be info, low, medium,
high or critical. State can be open, resolved, linked, planned, skipped or
blocked. Those states are reviewer observations. Only the validation receipt
provides suite outcomes. No reviewer can mark a criterion passed here.

The reader ignores malformed lines, unknown references, extra fields and
wrong receipts. It accepts up to 16 links per review of at most 16,384
characters. Paginated or full 100-entry responses are treated as incomplete.
Review records are fetched on demand and only the bounded projection is cached.
