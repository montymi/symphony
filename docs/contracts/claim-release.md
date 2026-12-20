# Claim release: giving a claim back

Status: accepted after security review (2026-12-17); implemented and rolled out 2026-12-20 (Sesh PR 92 `c58d28d`, the
catalog re-pin, law version 10, Symphony's service grant, and the matching operator policy on both sides, digest
`53adc8b0e8f8`). No failed run has given a claim back in production yet. This is the contract the Sesh and Symphony
changes were built and reviewed against. The review's changes are folded in: an enumerated reason list, the
expired-lease and race rules, idempotent retry, the "fences, does not stop" statement, the durable record, and the
exact-grant-set rollout order.

## Why

A Sesh claim ends only by submission, or by the 30-minute lease running out and the owner recovering it
(`recover ticket #<id> revision <n>`). When a claiming service's run fails before it has done anything outside the
sandbox, the owner can do nothing but wait out the lease, and the ticket cannot be approved again meanwhile (an
owner cannot edit, reopen or recover a ticket that is claimed). Waiting is the right default for a worker that might
still be running. It is the wrong one for a service that knows its worker has stopped and that it wrote nothing.

## The verb

```
release ticket #<id> revision <n> hash <sha256:64 hex> nonce <32 hex> reason <code>
```

- Capability `sesh.release@1`, effect `write`, service principals only (a person gets 403).
- `reason` is one code from a **fixed list**, not any lowercase word: `worker_config_invalid`,
  `worker_envelope_invalid`, `worker_import_failed`, `worker_broker_refused`, `worker_broker_error`,
  `worker_broker_unreachable`, `worker_tool_refused`, `worker_patch_budget`, `worker_agent_failed`,
  `worker_result_too_large`, `worker_failed`, `validation_refused`, `proposal_invalid`, `dispatch_failed`. Anything
  else is refused (400). A free-form code would be a channel a compromised service could write 64 characters of its
  choosing into the audit trail and events; a list is not.

## What it requires

All of these, checked again inside the transaction that changes anything:

1. The caller is the service that holds the claim, with editor membership in the ticket's session, as for `claim`.
2. A claim receipt exists for exactly this ticket and revision, with this service, this nonce and this text hash.
3. The ticket is `doing`, its `ready_revision` and approved text hash are the ones named, and no PR is associated
   with it.
4. The receipt is not already released. A repeat of a successful release by the same service with the same nonce
   answers `already_released` (200), changing nothing, so a retry after a lost answer is safe. The same call with a
   different nonce or service is 409.

The receipt's lease need not have expired: that is the point. It may also have expired: release then does what
`recover` would, and the service does not have to wait for the owner. Release, submit and recover each take the ticket's
row lock and re-check inside it, so exactly one of them wins. After a release, `recover` answers 409 (the ticket is no
longer claimed), and after a submit, `release` does.

## What it does

In one transaction:

- The receipt is **kept** and marked released (`released_at`, `release_reason`). It is never deleted, so
  **one claim per ticket revision** still holds: a released revision can never be claimed again.
- The ticket becomes `open`, **not** `ready`. The owner must mark it ready again, which is a new revision, and
  approve that revision with their passkey in Hades. A release never makes work executable.
- The event `ticket.released` is emitted with the claim id, the revision, the reason code and the acting service.
  It carries no title, description or text hash beyond what `ticket.claimed` already carries.

## What it must never do

- Change the ticket's title, description or any other text. Services never edit.
- Apply to a ticket that has a PR associated, or to one that is not `doing`.
- Apply to a receipt that another service, another nonce, another revision or another text hash holds.
- Let a released claim be submitted: `submit` refuses a released receipt.
- Be taken as proof that the worker has stopped. Sesh cannot know that: a release **fences** the claim (the receipt
  can no longer be submitted against or re-claimed) and does not stop anything. The guarantee that no work is
  outstanding comes from the service's own precondition, below.
- Reduce the owner's options: `recover` still works on an expired claim, and is the only way out when the service
  cannot or will not release.

## Symphony's side

Symphony calls `release` only when its own run store proves the run did nothing external: the run is `stopped`
(set only after the provider confirms the sandbox stopped), there is no delivery row for it (no PR write was begun),
and it holds the claim's nonce. Then, and only then, it also
releases its dispatch lock, because both the claim and the run are resolved. In every other case it keeps the
lock, as today.

If the answer to a release is lost, Symphony keeps the lock and may repeat the same call during reconciliation; the
idempotent answer makes that safe.

The dispatch log line gains one outcome: `SESH_DISPATCH failed <code> claim_released`. A failure whose release was
refused or unconfirmed still logs `lock_retained`.

## Durable record and events

The receipt keeps `released_at`, `release_reason` and the releasing service on its row, so the fact survives the 30-day
event retention. `ticket.released` carries the claim id, the revision, the reason and the acting service, and nothing
about the ticket's text.

## Gateway, Hades and grants

- The Sesh catalog entry is re-pinned so `release` is a `write` verb (`propose_admit` for `sesh`, owner passkey).
- Symphony's service grant on Sesh is replaced to add `sesh.release@1` to `sesh.claim@1`, `sesh.submit@1` and
  `sesh.tickets@1` (`propose_service_grant`, owner passkey), and the operator policy's grants list changes with it.
- The law gains `ALLOW service symphony TO sesh.release`.

**The grant set is compared for exact equality, in three places, so it moves in lock-step.** Hades' `service_authorized`
requires the active Sesh grant's verbs to equal the operator policy's `service.grants`; the signed statement lists those
grants; and Symphony's `serviceMatches` requires the statement's list to equal its own policy's, in order. Adding
`sesh.release@1` therefore changes the policy file on both sides (`SYMPHONY_POLICY` and Hades' `symphony-policy.json`,
whose digests must match), the grant, and every statement signed afterwards. Roll it out in this order, in a window with
no admission pending and no run in flight:

1. Deploy the Sesh verb. With no grant, no service can call it.
2. Approve the grant and the law line.
3. Update the policy on both sides and redeploy both, checking the digests match in the boot logs.

Between 2 and 3 an admission would be refused (`service_not_authorized`), never signed wrongly: the mismatch fails
closed. The grants list is kept sorted: `sesh.claim@1`, `sesh.release@1`, `sesh.submit@1`, `sesh.tickets@1`.

## Threat notes

A compromised Symphony can release only claims it holds, which is no more than letting them expire; it cannot claim a
released revision again, cannot make anything ready, and cannot choose the words in the record. A forged release by
anyone else needs the claim's nonce, which only the controller and Sesh hold.

## Tests the change must carry

Sesh: release by the holder succeeds and leaves the receipt, a `released_at` and an `open` ticket; the same call twice;
a different service, nonce, revision or hash; a person; a ticket that is not `doing`; a ticket with a PR; a released
receipt cannot be submitted, claimed again or recovered a second time; the text and the ticket's identity and
comments are untouched; concurrent release and submit, and release and recover, leave exactly one outcome.
Symphony: a failed run with no delivery row releases the claim and the lock; a failed run with a delivery row, a
refused release and an unconfirmed release keep both; the reason is always a fixed code.
