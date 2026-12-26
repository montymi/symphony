# Report runs: read a repository, write only to Sesh

Status: implemented, off until granted. Four security reviews of the first draft (2026-12-25) found it unsafe to build;
their changes are folded in here, and "What the reviews changed" lists them.

A pattern scanner produces findings; someone has to read the code and say which are real. A report run does that reading. It
sees one repository at one commit, and its only effect outside the sandbox is one report on its own Sesh ticket. It cannot
edit, run checks, push or open a pull request.

**A verdict is a proposal, never a decision.** It closes, suppresses and accepts nothing. The controller proves that the
quoted code is really there; it cannot prove that the reasoning is right.

## Asking for one

The whole ticket description, in this shape:

```
Symphony-Report/1 <40 hex commit>
Question <one line>
F1 | <path> | <line> | <rule> | <finding key, or ->
F2 | ...
```

- Printable ASCII only, with no other line and no trailing newline, and it never names `Symphony-Spec`.
- 1 to 12 rows, ids `F1`, `F2`, ... in order. `path` follows `scope-policy.mjs`; `rule` is `[A-Za-z0-9._-]{1,200}`;
  the key is `[0-9a-f]{8,64}` or `-`.
- The ticket's `files` are exactly the distinct paths of the rows, and `new` is empty. The run starts from the commit in line 1, not from the branch's head.
- A finding whose path cannot be admitted (`.github`, dot-paths, `.env*`, `*.key`, `*.pem`) needs a person. Whoever writes
  the ticket says so; it is never quietly left out.
- Three parsers must agree on this shape: Symphony (`report-contract.mjs`), Sesh (`styx/report.py`) and Hades
  (`report_request.rs`). They share the cases in `report-request-vectors.json`, which also holds the word lists below.
- A description that starts with `Symphony-Report` and does not parse is refused. It never falls back to a normal run.

Before asking, whoever picks the rows:

1. settles a noisy rule in bulk, instead of paying for the same answer many times;
2. asks once for several findings on the same line, and takes High first;
3. keeps one unread report per repository, and gives an accepted fix priority over a new report;
4. writes `-` for a key that is not plain hex. Keys change when a rule or a place does, and stay when a guard elsewhere does.

## Signed as read-only

The admission statement's scope carries `"effect":"report"`, hashed into `file_scope_hash` as the last key:

`{"files":[...],"newFiles":[],"readMode":"repository","effect":"report"}`

Hades derives it from the ticket text, shows "May change: nothing" on the passkey card, and signs it. Symphony requires the
signed effect and the parsed ticket to agree **in both directions**: a report ticket with a writing statement is refused, and
so is a writing ticket with a report statement. A Symphony or Hades without this code refuses the unknown key.

## What the run can reach

1. The mode is known before anything is built. `runtime.buildReport` is given no write token: no GitHub writer exists in
   the run. Validation preflight, checks, proposals, checkpoints and refinement are not called; the run goes through
   `executeReport`, not `executeApproved` with flags.
2. The broker grant is marked `report` in the run store. Before anything else the broker refuses every operation on such a
   grant except `repo.read`, `repo.list`, `context.read` and `model.infer`. The store itself refuses to begin a delivery,
   journal or checkpoint for it.
3. The worker has read tools and `record_verdict`. The rows and the graph context reach the model as tool results, never as
   user messages.
4. The run viewer keeps sizes and paths for a report run, not source, reasoning or answers. Dispatch refuses a report run
   unless viewer visibility is `per-initiator`.

## A verdict

No free text. Every field is one word from a fixed list (`report-contract.mjs`):

| Field | Values |
| --- | --- |
| `verdict` and `basis` | `likely_real`: `no_guard`, `weak_guard`, `unsafe_default`, `exposed_secret`. `likely_false`: `guard`, `constant_input`, `operator_input`, `test_only`, `rule_misfit`. `duplicate`: another asked id. `unsure`: `needs_callers`, `needs_configuration`, `outside_repository`, `not_enough_evidence` |
| `reach` | `anyone`, `signed_in`, `service`, `operator`, `none_found`, `unknown` |
| `impact` | `code_run`, `data_read`, `data_change`, `sign_in`, `outage`, `secret`, `minor`, `none`, `unknown` |
| `unchecked` | `callers`, `configuration`, `deployment`, `other_repositories`, `framework`. Required: something always is |
| `cites` | up to 3 of `{role, path, line, quote}`, role `source`, `guard`, `sink` or `caller`, plus the flagged line's own quote |

There is no "unreachable" basis: the worker searches only files it has read, so it cannot show that nothing calls something.
That finding is `unsure needs_callers`.

The controller treats all of it as hostile and checks, with its own reads at the pinned commit:

- each quote is the trimmed text of that line, and each cited file was served to this run by the broker;
- no cite names the flagged line itself, which is already the quote, and `likely_false` has at least one cite;
- a basis that names a kind of line has a cite of that kind: `guard` and `weak_guard` a `guard`, `constant_input` and
  `operator_input` a `source`;
- `duplicate` names another asked id whose own verdict stands and is not `duplicate`.

A row that fails becomes `unsure evidence_failed`; one that was not answered becomes `unsure not_answered`. Rows are never
dropped, so every asked id is in the report. Quotes are used for the check and then thrown away: source text and secrets do not
reach Sesh.

## Reporting to Sesh

```
report ticket #<id> revision <n> hash <sha256:64 hex> nonce <32 hex> "<rows>"
```

A row is `F1 likely_false guard reach=signed_in impact=none unchecked=callers source@a/b.py:12 guard@a/c.py:40`, at most 290
characters, with ` more=<n>` for citations that did not fit; rows are joined by `; `. Sesh parses them with the same word lists and requires exactly the ids the ticket asks for,
so not even a compromised Symphony can write a sentence into a ticket. File names are the one thing it can choose, from
a small character set; that is accepted.

`sesh.report@1`, write, services only. Under the ticket's row lock, in this order:

1. The receipt matches the service, nonce, hash and revision; else 409.
2. Already reported: the same rows answer 200 `already_reported`, whatever the ticket's state or the lease; other rows are 409.
3. The claim is unreleased and unexpired, the ticket is `doing` with no pull request, and its approved text is a report request.

It stores the rows on the claim (`reported_at`, `report`), adds one comment of counts written by Sesh, moves the ticket to
`review` and emits `ticket.reported` with no text. `submit` refuses a report ticket. Only the owner can then `done` or `reopen` it.

## Failure and recovery

- The rows are saved in `run_reports` before the first call. While a row is `pending` the claim cannot be given back and the
  dispatch lock stays. Recovery resends exactly the stored rows and then frees the lock.
- Each attempt has a new idempotency key, because the gateway replays a stored refusal for the old one; the verb is idempotent.
- A definite refusal is not enough to give a report up. While the claim is live the report is kept and sent again, since a grant
  or a deployment may be under way. It is marked `refused` only when the claim has expired or the ticket has moved on; then the
  claim may be given back and the lock freed.
- Only a 4xx other than 408, 425, 429 and the gateway's "still running" 409 is a refusal. Anything else is uncertain. This also
  fixes `claim`, `submit` and `release`, which recorded a 502 as "no effect".
- 120 seconds of the lease are kept for checking and reporting.
- A worker that is cut short returns what it had recorded; the rest is `unsure not_answered`. With nothing recorded the run fails
  and the claim is given back.

## Turning it on

The grant list is compared for equality in four places: Hades' service grant, the signed statement, Symphony's `serviceMatches`
and `ServiceAuth.token`. Between granting and redeploying, Symphony can read nothing at all. So, in order:

1. Merge and deploy Sesh. No service holds the grant, so nobody can call the verb.
2. Re-pin Sesh's catalog entry (owner passkey).
3. Merge and deploy Symphony, then Hades. Symphony refuses report tickets (`report_not_granted`) before claiming. The
   worker's source is sent at every launch, so the snapshot needs no rebuild.
4. Set `SYMPHONY_RUN_VISIBILITY=per-initiator`. Optionally set `SYMPHONY_RUNTIME_REPORT_SPEND_MICRODOLLARS`, a report run's own
   cap, never above the run cap; unset it is half of that.
5. Drain: no run, no lock, no pending admission.
6. Approve the service grant and the law line for `sesh.report` (owner passkey).
7. Add `sesh.report@1` between `sesh.release@1` and `sesh.submit@1` in both policy files, deploy both, compare digests.
8. Run the calibration ticket below before any real one.

Rollback is the reverse, from step 7.

## Before trusting it

Run it on about 20 rows a person has already judged, with at least 5 planted real bugs. If any planted bug comes back
`likely_false`, a person confirms every `likely_false`. After that a person still confirms every High `likely_false` and a tenth
of the rest. Counting correct answers would hide this: most findings are false, so always saying "false" scores well.

## From a real finding to a fix

1. The owner reads the report and accepts a verdict. No run accepts its own.
2. Someone writes a `Symphony-Spec/1` ticket naming the finding and a failing test. The report is evidence, not instructions.
3. The owner marks it ready and approves it, as for any run. RED proves the bug before the fix.
4. The finding is resolved by a complete scan of the merged commit and the owner's review, not by its key disappearing: a key
   does not change when the code that made it safe does.

## Accepted

- A hostile repository can steer the model to a wrong verdict. The checks catch missing and invented evidence, not bad reasoning.
- A compromised worker can send any readable file to the configured model provider, as in any run.
- Verdict words, line numbers and file names could carry a few dozen bytes out per report.

## What the first trial changed

One `unsure` row cited the flagged line itself as a `guard`. A cite of the flagged line is now refused, and a basis that
names a guard or a source needs a cite with that role. The word lists and the report's shape are unchanged, so Sesh and
Hades need no change.

## What the reviews changed

Free-text reasons removed. Effect signed, not only parsed. Write token never loaded. Report stored before sending, and recovered.
A way for the ticket to finish. Quotes and served files checked by the controller. `unreachable` removed. 24 rows cut to 12.
Viewer content withheld. Uncertain answers no longer recorded as refusals.
