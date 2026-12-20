# Zeus · Symphony production

Zeus runs outside the controller it restarts. Its first write is `zeus.release`.
The only target is the GitHub repository `montymi/symphony`, branch `release`,
on Symphony's existing Railway production service. A merge never queues a release.

## Ask through Styx

1. Choose the full, lowercase commit at the tip of reviewed `main`.
2. Send `release symphony <sha>` to app `zeus` with Styx `act` and a fresh idempotency key. Charon previews the exact operation. When Hades requests the owner's passkey, approve that operation and repeat the same sentence and key.
3. Save the returned `request_id`. Ask `status <request_id>` with Styx `ask`. A repeated write can return the original queued receipt. Status reads the current outcome.
4. Only `succeeded` records a matching GitHub release ref, Railway deployment ID, branch, revision and success state plus the expected HTTPS bootstrap health reply. Test the actual change separately. The receipt is operational history and cannot authorize admission or replace an independent promotion attestation.

## Authority and deployment

This is a private operator app. The normal Symphony image excludes this directory.
The HTTP process checks the Zeus project, exact issuer, gateway client, admin role
and configured owner subject through AuthKit. Browser cookies cannot queue work.
The release sentence cannot select a provider, service, environment, command, flag,
URL, credential or branch. `status` is scoped to the same issuer and subject.

Use a dedicated single Linux host with two isolated processes and a **trusted local
queue**. Keep a fixed reviewed checkout for the runner. Never check out or run a
candidate branch on that host. The web process gets no GitHub, Railway or SSH
credentials, no access to the runner's checkout or home and no SSH agent socket.
Share only the private spool using isolated service mounts, with matching file
ownership. Use an absolute `ZEUS_DB` outside both checkouts, directory mode 0700
and file mode 0600. Do not use a network filesystem or share Symphony's identity
volume. The runner trusts writes to that spool. Protect it as production authority.

### Prepare and admit

- For the API, use Python 3.13 and the pinned packages in
  `deploy/viewer_gateway/requirements.lock`. Run from the repository root.
  The app reuses the viewer's in-memory browser session store. Use one API process.
- Set `ZEUS_DB` and the HTTPS origin `PUBLIC_URL` (default `https://zeus.montymi.com`).
  Before registration leave all identity settings unset. Start behind HTTPS, with
  access logs off so sign-in codes stay private.

```sh
python3 -m pip install --require-hashes -r deploy/viewer_gateway/requirements.lock
python3 -m uvicorn ops.zeus.app:from_env --factory --host 127.0.0.1 --port 8100 --no-access-log
```

- With the worker stopped, run Charon's `scripts/check_app.py <origin> --before-admission`.
  Propose Zeus as a private owner app at Hades `/admit`, follow the existing admission
  and evidence policy, then approve with the owner's passkey. Pin the assigned
  `ZEUS_AUTH_ISSUER`, `ZEUS_AUTH_PROJECT_ID`, `ZEUS_AUTH_CLIENT_ID`,
  `ZEUS_OWNER_SUBJECT` and comma-separated `GATEWAY_CLIENTS` on the API.
  Use the Zeus registration and only the trusted Connect gateway clients.
- Restart, run the check again without the flag and verify the signed registration.
  Add `REQUIRE owner APPROVAL TO zeus.release WHEN effect = write` through
  Hades `/approval-policy`. Verify the active policy and grant only the two required
  verbs to the owner. Refresh Connect consent. No service grant is needed.
- Exercise a disposable staging setup before enabling automatic processing.
  Verify denial without the owner, wrong role, wrong audience and missing
  passkey approval. Check a duplicate submission and an interrupted response.
  The app does **not** independently verify the passkey. Charon enforces it.
  If gateway policy or spool integrity cannot be established, leave watch off.
  Neither mode is started by installation or CI.

### Operator

The runner needs a full trusted clone with the normal GitHub `origin`, Git push
authority for `release`, GitHub CLI check reads, Railway CLI deployment reads
and Railway SSH to the existing Symphony service. Supply its own trusted
`ZEUS_DB`, `ZEUS_AUTH_ISSUER` and `ZEUS_OWNER_SUBJECT` matching the API.
Use one of these modes from the repository root.

```sh
# Process one independently reviewed, already queued SHA.
python3 -m ops.zeus release symphony "$SHA"

# Or, once authorized, run a persistent worker for the owner's fresh requests.
python3 -m ops.zeus watch symphony --accept-owner-requests
```

The worker serializes releases, only starts queued work less than 15 minutes old,
and calls [the existing release guard](../../deploy/README.md#releasing) with
`--sha` and a 20-minute busy wait. A new release requires the exact main SHA.
The worker never supplies the emergency override. A previously promoted SHA
can still be verified after main advances. During the first rollout from a
controller older than the drain helper, keep the queue of ready Sesh tickets empty.
That controller can only perform the original read-only SSH lock check.
Subsequent releases use its atomic hold. Inspect any rollout that outlasts
the 15-minute verification window before the 30-minute hold expires.

## Recovery

- **blocked** means no push was attempted. Fix the cause, confirm the requested SHA
  is still wanted, then use the one-shot command with `--retry-blocked`.
- **running** after a crash or **unconfirmed** means the outcome is unknown.
  Stop the watcher and any surviving release process before recovery. Rerunning
  the one-shot command reads the release ref, deployment and health only.
  An unresolved attempt blocks later releases. Do not automatically restart a
  watcher that stops for verification.
- If verification is impossible, investigate the operator process, branch,
  controller hold and Railway activity. Only after confirming no child process or
  rollout is active, close the incident locally with
  `python3 -m ops.zeus abandon symphony "$SHA" "$REQUEST_ID" --verified-no-active-rollout`.
  This records `abandoned`, never clears a controller lock and cannot requeue that SHA.

## Test

In a test environment with the pinned API dependencies and pytest installed,
run `python3 -m pytest -q ops/zeus scripts/test_release.py`. The suite uses
temporary SQLite, local test identities and simulated provider calls. It needs
no production credentials.
