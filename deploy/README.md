# Railway bootstrap

Domain: https://symphony.montymi.com. Railway routes port 8080 (PORT defaults to 8080). GET /healthz returns only a static bootstrap status. All other requests are 404. The public listener does not run the Symphony scheduler, expose its Phoenix dashboard or accept credentials. Docker build compiles and runs the focused Sesh adapter tests before publishing the image.

Configure Railway with root directory /, Dockerfile /Dockerfile, healthcheck /healthz, one replica. No secrets are needed at this stage. The temporary token-based adapter is not exercised by the health listener. Do not attach a human token.

Next: owner admits the symphony machine principal via Hades using a public key; private key remains a sealed service secret. Grant only sesh.tickets and required Ariadne reads, and share the Sesh session as viewer initially. Use the Charon service-principals contract and JWT-profile renewal; then verify live read access. Do not grant writes or launch workers before atomic revision-bound claim and isolation are validated. The public health endpoint is not a Styx capability surface; app-facing endpoints must be guarded and registered separately before use.

Build verification: Railway build runs the focused adapter tests; full upstream tests and authenticated live integration remain separate gates.

## Admission statement intake (private, optional)

Hades (a separate Railway service, no shared volume) delivers Charon-signed `symphony.admission/1` statements here over the Railway private network when both services share a project, otherwise over HTTPS (below). Contract, HMAC form and test vector: `docs/contracts/admission-delivery.md`. It does not enable dispatch.

Variables on the Symphony service (set values in Railway; never commit them):

- `SYMPHONY_ADMISSION_INTAKE_SECRET`: 64 lowercase hex, generated for this purpose and shared only with Hades (`CHARON_ADMISSION_DELIVER_SECRET`). Unset: no intake listener. Do not set `SYMPHONY_ADMISSION_STATEMENT_DIR` together with it.
- `SYMPHONY_ADMISSION_KEYS` (or `_KEYS_FILE`) and `SYMPHONY_ADMISSION_OWNER_SUBJECT`: the pinned Hades admission public key (logged by Hades at start as `hades_admission_key`) and the owner's subject. Required.
- Optional `SYMPHONY_ADMISSION_INTAKE_PORT` (default 8084) and `SYMPHONY_ADMISSION_INTAKE_HOST` (default `::`).

Same Railway project: Hades sets `CHARON_ADMISSION_DELIVER_URL=http://<symphony service name>.railway.internal:8084/internal/v1/admission-statements`. Different project (Hades is in `charon`, Symphony in `symphony`, and a private network does not cross projects): Hades sets `CHARON_ADMISSION_DELIVER_URL=https://symphony.montymi.com/internal/v1/admission-statements`. The public listener on 8080 then forwards exactly that one path (POST only, `application/json`, at most 64 KiB, the timestamp and signature headers) to the intake on 127.0.0.1:8084, and answers what the intake answers. It authenticates nothing itself: the intake checks the HMAC and then the statement's own Ed25519 signature against the pinned keys. Add no TCP proxy for port 8084; the rest of the public domain stays `/healthz`, the identity document and the broker routes. Startup prints `SESH_ADMISSION_INTAKE disabled|enabled|refused <code>`.

## Why a dispatch failed

The worker's stderr is discarded on purpose, so a failed run says why by a fixed, secret-free code in the service log: `SESH_DISPATCH failed <code> lock_retained`.

| Code | Meaning |
|---|---|
| `worker_config_invalid` | the launch configuration was not one the worker accepts |
| `worker_envelope_invalid` | the launch envelope was oversized or not JSON |
| `worker_import_failed` | a Python package the worker needs did not load (the snapshot) |
| `worker_broker_refused` | the broker answered with a 4xx (credential, budget, scope or a rejected request) |
| `worker_broker_error` | the broker or the model provider answered with a 5xx |
| `worker_broker_unreachable` | the worker could not reach the broker, or it timed out |
| `worker_tool_refused` | the agent asked for a file outside its scope, or one it had not read |
| `worker_patch_budget` | the proposed replacements outgrew the 64 KiB result limit |
| `worker_agent_failed` | the agent stopped without a result (for example its step limit) |
| `worker_result_too_large` | the result outgrew the size limit |
| `worker_failed` | any other non-zero exit; `dispatch_failed` means the failure was before or after the worker |

The lock stays held after a failure (`lock_retained`) and the claim keeps its lease; the owner recovers it with `recover ticket #<id> revision <n>` once it expires.
