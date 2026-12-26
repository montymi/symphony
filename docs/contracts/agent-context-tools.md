# Scoped Ariadne reads during an admitted run

The controller supplies the signed architecture evidence in the prompt. A worker can ask
questions only when the admission confirms that the initiating person and service have access.
A graph answer cannot change the files a worker may edit. Report runs remain read-only.

## Available tools

The existing evidence receipt names five queries. Four have interactive worker tools when
the operator permits them. The repository inventory remains private to the controller.

| Worker tool | Returns |
| --- | --- |
| `ariadne_query(name)` | Matching symbols and locations |
| `ariadne_neighbors(symbol)` | Indexed edges |
| `ariadne_connections(target)` | Connections within scope |
| `ariadne_decisions(target)` | Recorded decisions |

The following tools also require signed repository discovery, verified source at the exact base
commit, and a separate signed `ariadne.worker_queries` list. The list contains bare verbs in
ascending order with no duplicates. Each tool needs its versioned capability in both
`service.context_grants` and `service.worker_context_grants` in the shared policy.
An existing controller grant for predicted scope alone cannot enable worker queries.

| Additional tool | Returns |
| --- | --- |
| `ariadne_coverage()` | Index completeness, unread files and scan state |
| `ariadne_crypto(target="")` | Inventory of cryptographic dependencies |
| `ariadne_impact(target="")` | Possible downstream effects within this repository |
| `ariadne_outline(folder="")` | Directory contents and symbols |
| `ariadne_overlap(requirements)` | Shared and related files for two to four requirements |
| `ariadne_radar()` | Possible structural inconsistencies |
| `ariadne_scope(requirement)` | Predicted files for a requirement |
| `ariadne_xray()` | Indexed routes and their checks |

## Request and response boundaries

The broker accepts only run ID, unique request ID, kind `context.read`, verb and name.
The authenticated run supplies the repository and commit. The broker checks its durable
per-run grant and current policy. A worker cannot choose a repository, revision, sentence,
URL or token. Source discovery continues through the existing file broker. Comparisons
with other commits, private plans, person-only reads and mutations have no worker tools.

Names use ASCII letters, digits, underscores, dots, slashes and hyphens. The ordinary limit
is 120 characters. A scope requirement has up to 400 characters. Overlap accepts two to
four distinct names up to 120 characters each, joined internally with `~` within 400
characters. Repository-wide reads use an empty name. The controller sets `worker: true`
on the private bridge request for additional reads. A plain scope request remains reserved
for the controller's independent prediction.

The bridge constructs a pinned sentence with a trailing `!` for additional reads. Ariadne
intersects the caller's visibility with the one repository before computing the answer.
The bridge checks the single-repository snapshot and the exact revision and projects the
expected fields. Wrong or mixed pins are refused. Each attempt consumes one read and one
of 60 graph calls per run, including upstream failures. Answers are untrusted data bounded
to 16 KiB with clipping indicated. The trace records request metadata and outcomes without
the response body. Model conversation previews may contain tool results.

## Rollout and rollback

1. Deploy Ariadne with single-repository reads and deploy both compatible admission readers
   with the original policy. Rebuild the Python worker snapshot if the deployment bundles it.
2. Review the exact service grants and law in Hades. Keep existing grants and add only the
   selected versioned capabilities. Avoid wildcard grants. Verify the service identity and
   repository visibility through Charon.
3. Apply the same reviewed policy bytes to Symphony and Hades. Verify matching digests.
   New eligible approvals can then carry worker queries. Earlier approvals retain their limits.
4. Use an approved read-only run to check a permitted read, a rejected foreign selector and
   the recorded revision. For rollback remove the worker opt-in from both policies and withdraw
   the corresponding service permissions. Revoke live runs that should stop immediately.

Run `node --test *.test.mjs` and `python -m unittest test_agent_loop` in deploy/worker.
Run `mix test test/sesh_bridge_test.exs test/sesh_ariadne_test.exs test/sesh_policy_test.exs`
in elixir.
