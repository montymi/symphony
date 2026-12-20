# Run continuity: a long lease, and starting where the last run ended

Status: proposed 2026-12-20 on the owner's instruction ("remove the 30 minute run lease; start from where the previous run
ended"). Decisions made here are marked **Decision** so the owner can overrule them.

## Why

Run 2 on Sesh #30 spent 29.5 minutes and had proposed changes to all 14 approved files when the lease stopped it. The work was
lost: a failed run delivers nothing, and the next run started from nothing. Two limits caused that, and they are separate.

## 1. The lease

Three clocks all derive from the Sesh claim lease, which is a fixed 30 minutes (`_claim` in Sesh): the claim's `expires_at`,
the run's expiry (`planRun` reads it), and the sandbox's own timeout, which is the smaller of `MAX_SANDBOX_MS` (40 minutes) and
the lease minus 30 seconds. Delivery (validation and the pull request) must also finish before the lease minus 30 seconds.

**The sandbox provider sets the real ceiling.** Vercel Sandbox allows 45 minutes on the Hobby plan and 24 hours on Pro and
Enterprise (Vercel's sandbox documentation). The owner's account (checked 2026-12-20) is on **Hobby**, and both the worker
sandboxes and the validation sandboxes run under it. That is why the cap above is 40 minutes. A lease longer than the sandbox
limit changes nothing by itself: the worker is stopped when its sandbox ends.

**Decision: the lease, the sandbox cap and a delivery reserve become settings that follow the plan, bounded, not unbounded.**

- Sesh reads `SESH_CLAIM_LEASE_MINUTES` for new claims (default 30, at most 1,440).
- Symphony reads `SYMPHONY_RUNTIME_MAX_SANDBOX_MS` (default 2,400,000; 1 minute to 24 hours) and
  `SYMPHONY_DELIVERY_RESERVE_MS` (default 0; 0 to 1 hour). The worker's sandbox timeout becomes the smaller of the cap and
  the lease minus 30 seconds minus the reserve.
- **The reserve exists because delivery also has to fit.** Validation and the pull request must finish before the lease minus
  30 seconds, so a worker that uses its whole budget could never deliver. The reserve is what stays for delivery after the
  worker's deadline. Defaults keep today's behaviour exactly.

| Plan | Lease | Sandbox cap | Reserve | Worker gets | Left for delivery |
|---|---|---|---|---|---|
| today (Hobby) | 30 min | 40 min | 0 | 29.5 min | 0 |
| **Hobby, tuned** | 60 min | 44 min | 10 min | 44 min | 15.5 min |
| **Pro** (multi-hour) | 240 min | 180 min | 15 min | 180 min | 44.5 min |

On Hobby the tuned row is the most the provider allows (45 minutes): about 49% more worker time than run 2 had. Going past it
needs the Pro plan (the account shows a trial and a promotion as available), after which only these three settings change. The
second half of this contract, resuming, is what works on every plan.

Why not no lease at all: the lease is what lets the owner `recover` a claim whose controller and sandbox are both gone (a
`recover` needs the lease to have run out). Release on failure and the boot reconciliation cover every other case, so a long
lease costs time only in that one case. A heartbeat that renews a short lease while the run is alive would give the same freedom
and a faster recovery; it needs a new Sesh verb and a grant rollout, and is left for later (Sesh #108).

## 2. Starting where the last run ended

A run that ends without a result loses everything the agent proposed, because the proposals only travel in the worker's final
output. They are kept as they are made instead, and the next run for the same work can start from them.

**The proposal log.** Each proposal the agent makes and the worker accepts (`propose_edit`, `propose_new_file`) is also sent to
the broker as a new request kind, `proposal.save`, and stored for the run (at most 8 MiB per run, in order). The worker's final
result is unchanged and is still what is delivered; the log is only for resuming.

**When a later run may start from it.** The newest earlier run of the same ticket qualifies when all of these hold:
the ticket id is the same; the approved text hash is the same; the repository is the same; the approved file scope (existing and
new paths) is the same. The base commit may differ.

**How it is used.** The controller re-applies the logged proposals, in order, to the real files at the new run's base commit, with
the same limits as any proposal (`applyEdits`). A proposal that no longer applies is dropped and counted. What applies is sent to
the worker as the starting state; the worker applies it to its copy of the files before the agent begins and tells the agent which
files already carry edits, and how many proposals were dropped. The agent then continues. The new run's own result contains the
inherited edits together with its own.

**What does not change.** A run is still delivered only if it finishes and its validation passes. A failed run never delivers a
partial proposal; the inherited edits are an earlier attempt's work product, checked the same way, not an approval. Each attempt
is its own claim, its own revision and its own passkey admission. The approved text, hash and scope must match, so edited or
unapproved text can never be resumed. The run's record says which run it resumed from and how many proposals it inherited, and the
viewer shows it.

**Decision: resuming is on by default** once built (`SYMPHONY_RESUME=off` turns it off), because the owner asked for it. The owner
can force a fresh start by changing the ticket text (a new hash).

## Not decided

- The Pro row's figures are first guesses; the provider's plan limit is the ceiling.
- Whether to keep the log after a successful delivery (it is pruned with the trace, after 14 days, either way).
