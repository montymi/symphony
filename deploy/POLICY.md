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
  "service":  {"id": "symphony", "issuer": "charon", "styx_subject": "<account>", "grants": ["sesh.claim@1", "sesh.submit@1", "sesh.tickets@1"]},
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
