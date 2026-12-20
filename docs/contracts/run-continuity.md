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

**Prefer a completed candidate checkpoint.** A new claim under a freshly verified admission may reuse a retained candidate when the newest earlier attempt is stopped, has no delivery attempt, matches the same ticket/text hash, repository, signed file scope and verified initiating principal, and has exactly the same base. Symphony reconstructs the candidate's replacements from its encrypted content and prepares the new Git objects again. It must compute the same candidate and base trees, then independently validate with the new claim and current check profile, before any GitHub write. The old validation receipt and broker credentials are not reused. No model call or worker sandbox is needed on this path. A known failed candidate check requires a repair attempt instead; an invalid, missing or incompatible checkpoint falls back to the proposal journal or a cold run.

**The proposal log is the fallback for interruptions.** Each locally accepted proposal (`propose_edit`, `propose_new_file`) is sent as `proposal.save` through the existing run-scoped broker and durably acknowledged in sequence. Retrying the same sequence with the same canonical payload returns the original acknowledgement; conflicts, gaps, stale/revoked grants and out-of-scope paths refuse. This is a journal of untrusted worker proposals, not proof of controller acceptance, test execution or approval. When streaming is enabled, the final result carries a journal sequence and head hash instead of a second copy of the edits; the trusted controller reconstructs the journal, reapplies its proposals to trusted source and runs the same validation and delivery gate. An interrupted worker never delivers.

**Resuming a partial journal.** The newest earlier run of the same ticket must have a matching approved text hash, repo, file scope, verified initiating principal and confirmed stop, revoked grant and no delivery attempt. The new claim is independently admitted; changing intent, owner or scope produces a cold start. The base may differ: the controller replays exact unique old-text matches on the new pinned base, skips conflicting edits and reports their count. No fuzzy merges; approved new files remain subject to the writer's new-path existence check. A new encrypted journal starts with the rebased state and parent run/head; the new worker reads only its own initial state via `proposal.resume`, re-applies it to fresh scoped reads, and continues from there. An empty earlier journal starts cold. No old conversation, hidden reasoning, in-flight tool call, prior broker operation or external write is replayed.

**Storage and activation.** Both paths use the private controller SQLite store and the separately managed checkpoint key `SYMPHONY_CANDIDATE_CHECKPOINT_KEY`; the journal derives a distinct AES-GCM key. The stream is encrypted at rest with per-run associated data, bounded to 400 entries, 8 MiB per run, 1,000,000 bytes serialized proposal state and 64 MiB aggregate journal content. Logical retention is 14 days, with expiry checks and pruning on controller startup and journal creation. These are sensitive approved source bytes, not secret-detected content. Production enablement still requires the key, source-secret handling and Lethe retention/deletion review from the candidate checkpoint contract; no production key is provisioned here. With the key present, resume is on by default; `SYMPHONY_RESUME=off` makes every run cold while still logging new proposals. Without the key both preservation and reuse remain disabled. No new public route, cross-run bearer access or delivery authority is introduced.

**Acceptance scope.** Candidate revalidation and partial-proposal recovery are implemented; production pilot must demonstrate a killed worker, power/process restart, fresh claim and independent validation. This is not full portable execution history, arbitrary checkpoint restore, or steering; those remain in #127/#128/#129.

## Not decided

- The Pro row's figures are first guesses; the provider's plan limit is the ceiling.
- Whether to keep the log after a successful delivery (it is pruned with the trace, after 14 days, either way).
