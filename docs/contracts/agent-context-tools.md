# Agent context tools: reading Ariadne and Sesh during a run

Status: proposed 2026-12-20, for the owner's decision. Nothing here is built.

## Why

Auditing run 2 on #30: the agent made 27 model calls (about 450 seconds) before its first edit, much of it searching for
structure it could have asked Ariadne for. Ariadne's evidence today is a single 12 KB block that Hades fetches at
admission (the five graph reads, for one focus file, at the base commit) and signs into the statement. The agent cannot ask
a second question. Symphony already holds read grants on Ariadne (`ariadne.query`, `neighbors`, `connections`, `decisions`,
`repos`) and on Sesh (`sesh.tickets`), and its operator policy has a `context_grants` list reserved for this; no code uses it.

## The tools

Read-only, offered to the worker only when allowed (below):

| Tool | Asks | Answer |
|---|---|---|
| `ariadne_query(name)` | where a function, class, file or doc section is defined | matching symbols with file and line |
| `ariadne_neighbors(symbol)` | what it calls, imports and is called by | edges, with how sure Ariadne is |
| `ariadne_connections(target)` | where it meets other repositories | packages, routes, copied files |
| `ariadne_decisions(target)` | why it is the way it is | decision-log entries that name it |
| `sesh_ticket(id)` | one ticket of the same session | title, description and comments, labelled as data |

`ariadne.context` and `ariadne.access` stay Hades-only. No tool writes anything: no Ariadne plan verbs, no Sesh comment,
claim, ready or edit. Those remain the controller's.

## The path

worker tool -> the broker (a new request kind, `context.read`, under the run's grant) -> the controller -> the Elixir
bridge -> Connect (`/rest/v1/capabilities/<app>.<verb>/invoke`) with Symphony's service token -> a bounded answer. The
worker still has one network destination, the broker.

## What must hold

1. **Only when entitled.** The Ariadne tools exist for a run only if its verified admission says Ariadne is `available`
   (the initiating user is entitled and the repository is visible to them). Otherwise they are not offered and the agent's
   prompt says so. Service access alone never opens them.
2. **Only these verbs.** The verbs offered are the intersection of the policy's `context_grants` and the four read verbs
   above. A verb not in both is refused by the controller, whatever the worker sends.
3. **The controller writes the sentence.** The worker sends a verb and a name. The controller builds the sentence itself,
   with the repository fixed to the admitted one (the policy's `repos` map) and the commit fixed to the admission's base
   commit. A name is plain text of at most 200 characters from a fixed alphabet. The worker cannot name another repository,
   another commit or another app.
4. **Bounded.** An answer is at most 16 KiB (clipped with a note saying so). A run has its own budget of context calls
   (60) and each also counts as a read. Each call times out at 10 seconds.
5. **Data, not instructions.** Answers enter the conversation as tool results marked as data. They never widen the write
   scope: seeing a file in the graph grants no access to it, as the admission already says.
6. **Freshness is said.** Each answer carries Ariadne's `as_of` commit. If it is not the base commit the tool says the
   answer may be stale and to check the source.
7. **Audited.** Every call appears in the run's trace (the verb, the name, the size of the answer), never a credential.
8. **Sesh reads stay inside the session.** `sesh_ticket` returns only a ticket Symphony's share already lets it read; a
   comment is data, not executable text (only the approved description is executable), and the answer says so.

## Not decided

- Whether `sesh_ticket` is worth including. Its comments can carry earlier run notes that confuse the agent; the ticket's own
  text is already in the prompt. Recommendation: Ariadne first, Sesh read later if a run shows a need.
- Whether the preloaded 12 KB evidence stays. Recommendation: yes; it is signed and gives the agent a start.
- The limits in item 4, which are first guesses.

## Rollout

Contract first (this file), then in order: the bridge operation (Elixir), the broker kind and grant fields (node), the worker
tools, and tests at each step. The Ariadne grants and `context_grants` are already live on both sides, so no Hades approval or
policy digest change is needed unless a verb is added.
