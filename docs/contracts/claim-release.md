# Claim release: giving a claim back

Status: proposed. Nothing here is implemented; this is the contract the Sesh and Symphony changes are built and
reviewed against.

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
- `reason` is one fixed code of lowercase letters and underscores, at most 64 (for example `worker_patch_budget`,
  `worker_broker_refused`, `validation_refused`). It is never free text and is not interpreted.

## What it requires

All of these, checked again inside the transaction that changes anything:

1. The caller is the service that holds the claim, with editor membership in the ticket's session, as for `claim`.
2. A claim receipt exists for exactly this ticket and revision, with this service, this nonce and this text hash.
3. The ticket is `doing`, its `ready_revision` and approved text hash are the ones named, and no PR is associated
   with it.
4. The receipt is not already released. (A repeat of a successful release with the same nonce answers
   `already_released`, changing nothing, so a retry after a network failure is safe.)

The receipt's lease need not have expired: that is the point. It must not have been submitted against.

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
- Reduce the owner's options: `recover` still works on an expired claim, and is the only way out when the service
  cannot or will not release.

## Symphony's side

Symphony calls `release` only when its own run store proves the run did nothing external: the run is `stopped`,
there is no delivery row for it (no PR write was begun), and it holds the claim's nonce. Then, and only then, it also
releases its dispatch lock, because both the claim and the run are resolved. In every other case it keeps the
lock, as today.

The dispatch log line gains one outcome: `SESH_DISPATCH failed <code> claim_released`. A failure whose release was
refused or unconfirmed still logs `lock_retained`.

## Gateway, Hades and grants

- The Sesh catalog entry is re-pinned so `release` is a `write` verb (`propose_admit` for `sesh`, owner passkey).
- Symphony's service grant on Sesh is replaced to add `sesh.release@1` to `sesh.claim@1`, `sesh.submit@1` and
  `sesh.tickets@1` (`propose_service_grant`, owner passkey), and the operator policy's grants list changes with it.
- The law gains `ALLOW service symphony TO sesh.release`. Hades signs nothing differently: admission statements are
  unchanged.

## Tests the change must carry

Sesh: release by the holder succeeds and leaves the receipt, a `released_at` and an `open` ticket; the same call twice;
a different service, nonce, revision or hash; a person; a ticket that is not `doing`; a ticket with a PR; a released
receipt cannot be submitted, claimed again or recovered a second time; the text and the ticket's identity and
comments are untouched; concurrent release and submit, and release and recover, leave exactly one outcome.
Symphony: a failed run with no delivery row releases the claim and the lock; a failed run with a delivery row, a
refused release and an unconfirmed release keep both; the reason is always a fixed code.
