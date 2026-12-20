# Scoped Ariadne reads during an admitted run

The controller keeps the signed architecture evidence in the prompt. Only an available, verified admission can add live tools. The granted verbs are the intersection of the admission's queries, the current operator policy's versioned context grants and these four reads.

| Tool | Result |
| --- | --- |
| `ariadne_query(name)` | Matching symbols and locations |
| `ariadne_neighbors(symbol)` | Indexed edges |
| `ariadne_connections(target)` | Connections within the admitted scope |
| `ariadne_decisions(target)` | Recorded decisions |

The broker accepts `context.read` with a run ID, unique request ID, verb and name. The name follows Ariadne's language limit of 120 ASCII letters, digits, underscores, dots, slashes or hyphens. The worker cannot supply a repository, ref, sentence, URL or token. The broker retrieves the repository and commit from the authenticated run, using Charon's mapping from owner/name to name. The private bridge checks policy and constructs the pinned sentence for Connect. It uses the existing service identity. Sesh, access, context, plans and mutation verbs are unavailable to the worker.

Each authorized attempt consumes one read, with at most 60 graph calls per run including failed upstream calls. The ledger persists both limits and replay protection across restarts. Existing grants have no graph verbs. The controller waits up to ten seconds. Tool answers are untrusted data capped at 16 KiB including the commit, stale-source warning and clipping notice. Mixed-repository answers are refused, even for connections. Graph visibility never grants a source read or edit. The run trace records the requested name, verb, request ID, outcome and returned byte count. The graph event omits answer bodies. Existing model conversation previews may contain tool results.

For an isolated check, run `mix test test/sesh_bridge_test.exs` in elixir and `node --test broker-ledger.test.mjs controller.test.mjs dispatch-wiring.test.mjs` plus `python -m unittest test_agent_loop` in deploy/worker with its locked dependencies. Live verification requires an admitted run, scoped service reads and trace evidence. No new grants or changes to the policy digest are needed for existing permitted verbs.
