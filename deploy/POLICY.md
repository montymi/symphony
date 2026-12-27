# Operator policy

Symphony's code names no owner, repository, language, tool, account, grant, origin or model. One
versioned document, owned by the operator, says who Symphony is and what it may act on. Code keeps
only structural rules: hash and commit shapes, path traversal, bounds. If the policy is unset or
invalid, every run refuses; the boot log says which (`SESH_POLICY not_configured`, `refused
invalid_policy`, or `loaded v1 <digest>`).

Set `SYMPHONY_POLICY_FILE` (absolute path) or `SYMPHONY_POLICY` (inline JSON), not both.

```json
{
  "version": 1,
  "service":  {"id": "symphony", "issuer": "charon", "styx_subject": "<account>",
               "grants": ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"],
               "read_only_grants": ["sesh.tickets@1"],
               "context_grants": ["ariadne.query@1", "ariadne.repos@1"]},
  "connect":  {"origin": "https://<connect host>", "issuer": "https://<identity provider>"},
  "broker":   {"origin": "https://<broker host>"},
  "inference": {"base_url": "https://<provider>/v1", "model": "<id>"},
  "branches": {"prefix": "<handle>"},
  "repos":    {"<owner>/*": "default", "<owner>/<name>": "<profile>"},
  "profiles": {
    "default": {"hosts": ["github.com"], "checks": [{"name": "test", "cwd": ".", "cmd": "make", "args": ["test"], "timeoutMs": 600000}]},
    "<profile>": {"image": "<sandbox image>", "hosts": ["..."], "checks": [ ... ]}
  }
}
```

- **Service and grants.** `grants` are one app's verbs (the tracker) and must equal what Hades signs into
  each statement. `read_only_grants` is an optional subset of them (a bootstrap, read-only grant is
  accepted). `context_grants` is an optional read-only set for exactly one other app. Anything else the
  identity provider reports is refused. `connect` says where capabilities are invoked and who issues the
  tokens. The Elixir bridge reads the same document: its machine identity (`STYX_SERVICE_USER_ID`) must
  equal `service.styx_subject`, and both sides report the same digest, the SHA-256 of the raw text.
- **Additional worker reads (optional).** `service.worker_context_grants` is a nonempty, unique
  subset of `service.context_grants` restricted to the eight [supported Ariadne reads](../docs/contracts/agent-context-tools.md).
  Omit the field to disable these tools. A run also needs a verified matching commit, signed repository
  discovery, and the relevant names in the signed `ariadne.worker_queries` list.
- **Predicted scope (optional).** Add `ariadne.scope@1` to `context_grants`, with the matching service grant
  in Hades, and the controller asks Ariadne which files each run's requirement brings up before the worker
  starts. It records the answer (`scope.predicted`) and, once the candidate is known, marks each changed file
  inside or outside it (`scope.compared`). This is an observation only: the admitted file scope still comes
  from the signed statement, the worker never receives this prediction, and no answer or failure changes a run.
  Without the grant nothing is asked and nothing is recorded.
- **Repositories.** A run may act on a repository only if `repos` names it, exactly or by `<owner>/*`
  (exact wins). Which repository, commit and files a given run touches is still decided by the
  Charon-signed admission statement the owner approved; the policy bounds what that can name.
- **Any language.** A profile is data. `checks` are argument vectors run without a shell in the
  repository's own sandbox `image`, reaching only `hosts`. Their authority is the operator's: they never
  come from a ticket, a worker, a proposal or a file in the repository. A repository whose profile is
  missing is refused, never passed.
- **Branches.** Work lands on `<prefix>/<session>/<ticket>/<slug>`: the session and title come from the
  live, hash-verified ticket. The pull request targets the repository's default branch.

## Migrating from environment variables

The policy replaces these. A leftover copy refuses startup (when dispatch is enabled) so it can never
disagree with the policy: `SYMPHONY_VALIDATION_CHECKS`, `SYMPHONY_VALIDATION_ALLOWED_HOSTS`,
`SYMPHONY_RUNTIME_BROKER_URL`. Credentials and limits stay in the environment.
